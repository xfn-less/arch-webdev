package fsapi

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
)

func workspace(t *testing.T) (string, *http.ServeMux) {
	t.Helper()
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	must(t, err)
	t.Cleanup(func() { must(t, root.Close()) })
	mux := http.NewServeMux()
	New(root).Register(mux)
	return dir, mux
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func request(mux http.Handler, method, target, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	return w
}

func get(mux http.Handler, endpoint, name string) *httptest.ResponseRecorder {
	return request(mux, http.MethodGet, "/api/fs/"+endpoint+"?path="+url.QueryEscape(name), "")
}

func put(mux http.Handler, name, text, rev string) *httptest.ResponseRecorder {
	body, err := json.Marshal(map[string]string{"path": name, "text": text, "revision": rev})
	if err != nil {
		panic(err)
	}
	return request(mux, http.MethodPut, "/api/fs/write", string(body))
}

func decode[T any](t *testing.T, w *httptest.ResponseRecorder) T {
	t.Helper()
	if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("response = %d, %s", w.Code, w.Body)
	}
	var value T
	must(t, json.Unmarshal(w.Body.Bytes(), &value))
	return value
}

func wantError(t *testing.T, w *httptest.ResponseRecorder, status int) {
	t.Helper()
	if w.Code != status || w.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("want JSON status %d, got %d: %.300s", status, w.Code, w.Body.String())
	}
	var body map[string]string
	must(t, json.Unmarshal(w.Body.Bytes(), &body))
	if len(body) != 1 || body["error"] == "" {
		t.Fatalf("invalid error response: %s", w.Body)
	}
}

func TestCanceledWriteDoesNotChangeFile(t *testing.T) {
	dir, mux := workspace(t)
	file := filepath.Join(dir, "file")
	must(t, os.WriteFile(file, []byte("old"), 0o600))
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	body := fmt.Sprintf(`{"path":"file","text":"new","revision":%q}`, revision([]byte("old")))
	r := httptest.NewRequestWithContext(ctx, http.MethodPut, "/api/fs/write", strings.NewReader(body))
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	wantError(t, w, http.StatusRequestTimeout)
	data, err := os.ReadFile(file)
	must(t, err)
	if string(data) != "old" {
		t.Fatalf("canceled save changed the file: %q", data)
	}
}

func TestListReadSave(t *testing.T) {
	dir, mux := workspace(t)
	must(t, os.Mkdir(filepath.Join(dir, "zzz"), 0o700))
	must(t, os.Mkdir(filepath.Join(dir, "empty"), 0o700))
	must(t, os.WriteFile(filepath.Join(dir, "a.txt"), nil, 0o600))
	file := filepath.Join(dir, "zzz", "脚本.sh")
	initial := "#!/bin/sh\necho 初始\n"
	must(t, os.WriteFile(file, []byte(initial), 0o600))
	must(t, os.Chmod(file, 0o751))

	list := decode[listResponse](t, get(mux, "list", ""))
	if want := []entry{{"empty", "empty", "dir"}, {"zzz", "zzz", "dir"}, {"a.txt", "a.txt", "file"}}; !reflect.DeepEqual(list.Entries, want) {
		t.Fatalf("root entries = %+v, want %+v", list.Entries, want)
	}
	list = decode[listResponse](t, get(mux, "list", "empty"))
	if list.Entries == nil || len(list.Entries) != 0 {
		t.Fatalf("empty entries = %#v", list.Entries)
	}
	list = decode[listResponse](t, get(mux, "list", "zzz"))
	if want := []entry{{"脚本.sh", "zzz/脚本.sh", "file"}}; !reflect.DeepEqual(list.Entries, want) {
		t.Fatalf("nested entries = %+v, want %+v", list.Entries, want)
	}

	got := decode[readResponse](t, get(mux, "read", "zzz/脚本.sh"))
	if got.Text != initial || got.Revision != fmt.Sprintf("%x", sha256.Sum256([]byte(initial))) {
		t.Fatalf("read = %+v", got)
	}
	updated := "#!/bin/sh\necho 保存\n"
	saved := decode[writeResponse](t, put(mux, "zzz/脚本.sh", updated, got.Revision))
	info, err := os.Stat(file)
	must(t, err)
	if info.Mode().Perm() != 0o751 {
		t.Fatalf("mode = %o, want 751", info.Mode().Perm())
	}
	onDisk, err := os.ReadFile(file)
	must(t, err)
	if string(onDisk) != updated || saved.Revision != fmt.Sprintf("%x", sha256.Sum256(onDisk)) {
		t.Fatalf("saved = %+v, disk = %q", saved, onDisk)
	}
	wantError(t, put(mux, "zzz/脚本.sh", "stale", got.Revision), http.StatusConflict)
	got = decode[readResponse](t, get(mux, "read", "zzz/脚本.sh"))
	if got.Text != updated || got.Revision != saved.Revision {
		t.Fatalf("re-read = %+v", got)
	}
	children, err := os.ReadDir(filepath.Dir(file))
	must(t, err)
	if len(children) != 1 || children[0].Name() != filepath.Base(file) {
		t.Fatalf("save left unexpected directory entries: %v", children)
	}
	must(t, os.Remove(file))
	wantError(t, get(mux, "read", "zzz/脚本.sh"), http.StatusNotFound)
	wantError(t, put(mux, "zzz/脚本.sh", "deleted", saved.Revision), http.StatusConflict)
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatalf("save recreated deleted file; stat error: %v", err)
	}
}

func TestRejectMalformedRequests(t *testing.T) {
	_, mux := workspace(t)
	rev := strings.Repeat("0", 64)
	for _, name := range []string{"../outside.txt", "/outside.txt", "dir/../file", "a/./b", "a//b", "a/", `.\file`, "\x00", "."} {
		t.Run(fmt.Sprintf("path=%q", name), func(t *testing.T) {
			wantError(t, get(mux, "list", name), http.StatusBadRequest)
			wantError(t, get(mux, "read", name), http.StatusBadRequest)
			wantError(t, put(mux, name, "x", rev), http.StatusBadRequest)
		})
	}
	wantError(t, get(mux, "read", ""), http.StatusBadRequest)
	wantError(t, request(mux, http.MethodGet, "/api/fs/read?path=%zz", ""), http.StatusBadRequest)
	wantError(t, request(mux, http.MethodGet, "/api/fs/list?path=a&path=b", ""), http.StatusBadRequest)
	wantError(t, request(mux, http.MethodPost, "/api/fs/list", ""), http.StatusMethodNotAllowed)
	for _, payload := range []string{
		``, `null`, `[]`, `{`, `{}`,
		`{"path":"file","revision":"` + rev + `","text":null}`,
		`{"path":"file","revision":"` + rev + `","text":42}`,
		`{"path":"file","revision":"` + rev + `","text":"x","text":"y"}`,
		`{"path":"file","revision":"` + rev + `","text":"x","extra":true}`,
		`{"path":"file","revision":"` + rev + `","text":"\ud800"}`,
		"{\"path\":\"file\",\"revision\":\"" + rev + "\",\"text\":\"\xff\"}",
		`{"path":"file","revision":"` + rev + `","text":"x"} {}`,
	} {
		wantError(t, request(mux, http.MethodPut, "/api/fs/write", payload), http.StatusBadRequest)
	}
	wantError(t, put(mux, "file", "x", "not a hash"), http.StatusBadRequest)
	wantError(t, put(mux, "file", "x\x00y", rev), http.StatusUnsupportedMediaType)
}

func TestRejectLinksAndSpecialFiles(t *testing.T) {
	dir, mux := workspace(t)
	target := filepath.Join(dir, "target")
	must(t, os.Mkdir(target, 0o700))
	must(t, os.WriteFile(filepath.Join(target, "file"), []byte("keep"), 0o600))
	must(t, os.Symlink("target", filepath.Join(dir, "link-dir")))
	must(t, os.Symlink("target/file", filepath.Join(dir, "link-file")))
	must(t, syscall.Mkfifo(filepath.Join(dir, "pipe"), 0o600))
	must(t, os.WriteFile(filepath.Join(dir, "binary"), []byte{0}, 0o600))
	must(t, os.WriteFile(filepath.Join(dir, "invalid-utf8"), []byte{0xff}, 0o600))

	kinds := map[string]string{}
	for _, e := range decode[listResponse](t, get(mux, "list", "")).Entries {
		kinds[e.Name] = e.Kind
	}
	for _, name := range []string{"link-dir", "link-file", "pipe"} {
		if kinds[name] != "unsupported" {
			t.Errorf("kind for %s = %q", name, kinds[name])
		}
	}
	wantError(t, get(mux, "list", "link-dir"), http.StatusUnsupportedMediaType)
	for _, name := range []string{"link-dir/file", "link-file", "pipe", "target", "binary", "invalid-utf8"} {
		wantError(t, get(mux, "read", name), http.StatusUnsupportedMediaType)
	}
	rev := decode[readResponse](t, get(mux, "read", "target/file")).Revision
	for _, name := range []string{"link-dir/file", "link-file", "pipe", "target"} {
		wantError(t, put(mux, name, "replace", rev), http.StatusConflict)
	}
	if got := decode[readResponse](t, get(mux, "read", "target/file")); got.Text != "keep" {
		t.Fatalf("link target changed: %+v", got)
	}
	if info, err := os.Lstat(filepath.Join(dir, "link-file")); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("link was not preserved: %v, %v", info, err)
	}
}

func TestUnaddressableListEntryDoesNotAlias(t *testing.T) {
	dir, mux := workspace(t)
	must(t, os.WriteFile(filepath.Join(dir, "name\xff"), nil, 0o600))
	must(t, os.WriteFile(filepath.Join(dir, "name�"), nil, 0o600))
	list := decode[listResponse](t, get(mux, "list", ""))
	paths := map[string]string{}
	for _, e := range list.Entries {
		paths[e.Kind] = e.Path
	}
	if got, ok := paths["unsupported"]; len(list.Entries) != 2 || !ok || got != "" || paths["file"] != "name�" {
		t.Fatalf("unexpected entries: %+v", list.Entries)
	}
}

func TestLimits(t *testing.T) {
	dir, mux := workspace(t)
	file := filepath.Join(dir, "file")
	must(t, os.WriteFile(file, nil, 0o600))
	rev := decode[readResponse](t, get(mux, "read", "file")).Revision
	wantError(t, put(mux, "file", strings.Repeat("x", maxTextBytes+1), rev), http.StatusRequestEntityTooLarge)
	// Each byte consumes six request bytes, but the resulting text fits exactly.
	body := `{"path":"file","revision":"` + rev + `","text":"` + strings.Repeat(`\u0001`, maxTextBytes) + `"}`
	saved := decode[writeResponse](t, request(mux, http.MethodPut, "/api/fs/write", body))
	got := decode[readResponse](t, get(mux, "read", "file"))
	if len(got.Text) != maxTextBytes || got.Revision != saved.Revision {
		t.Fatalf("limit-size read = %d bytes, revision %q", len(got.Text), got.Revision)
	}
	wantError(t, request(mux, http.MethodPut, "/api/fs/write", body+strings.Repeat(" ", maxBodyBytes-len(body)+1)), http.StatusRequestEntityTooLarge)
	must(t, os.Truncate(file, maxTextBytes+1))
	wantError(t, get(mux, "read", "file"), http.StatusRequestEntityTooLarge)
	wantError(t, put(mux, "file", "x", saved.Revision), http.StatusConflict)
}

func TestDirectoryLimit(t *testing.T) {
	dir, mux := workspace(t)
	for i := range maxEntries + 1 {
		must(t, os.WriteFile(filepath.Join(dir, fmt.Sprintf("%04d", i)), nil, 0o600))
	}
	wantError(t, get(mux, "list", ""), http.StatusRequestEntityTooLarge)
}

func TestConcurrentSaves(t *testing.T) {
	dir, mux := workspace(t)
	must(t, os.WriteFile(filepath.Join(dir, "file"), []byte("base"), 0o600))
	base := decode[readResponse](t, get(mux, "read", "file"))
	texts := []string{"one", "two"}
	var results [2]*httptest.ResponseRecorder
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, text := range texts {
		wg.Go(func() {
			<-start
			results[i] = put(mux, "file", text, base.Revision)
		})
	}
	close(start)
	wg.Wait()
	var winner string
	var saved writeResponse
	for i, result := range results {
		if result.Code == http.StatusOK {
			if winner != "" {
				t.Fatal("both saves succeeded with the same base revision")
			}
			winner, saved = texts[i], decode[writeResponse](t, result)
		} else {
			wantError(t, result, http.StatusConflict)
		}
	}
	if got := decode[readResponse](t, get(mux, "read", "file")); winner == "" || got.Text != winner || got.Revision != saved.Revision {
		t.Fatalf("winner = %q, saved = %+v, read = %+v", winner, saved, got)
	}
}
