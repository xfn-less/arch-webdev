package fsapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestMediaPreview(t *testing.T) {
	dir, mux := workspace(t)
	const name, data = "示例 #1.MP4", "0123456789"
	must(t, os.WriteFile(filepath.Join(dir, name), []byte(data), 0o600))
	target := "/api/fs/media?path=" + url.QueryEscape(name)
	for _, tc := range []struct {
		method, span string
		status       int
		length, body string
	}{
		{"GET", "", 200, "10", data},
		{"HEAD", "", 200, "10", ""},
		{"GET", "bytes=2-4", 206, "3", "234"},
		{"HEAD", "bytes=2-4", 206, "3", ""},
	} {
		r := httptest.NewRequest(tc.method, target, nil)
		if tc.span != "" {
			r.Header.Set("Range", tc.span)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		h := w.Header()
		if w.Code != tc.status || w.Body.String() != tc.body || h.Get("Content-Type") != "video/mp4" ||
			h.Get("Content-Length") != tc.length || h.Get("Accept-Ranges") != "bytes" ||
			(tc.span != "" && h.Get("Content-Range") != "bytes 2-4/10") {
			t.Fatalf("%s %q: status %d, headers %v, body %q", tc.method, tc.span, w.Code, h, w.Body)
		}
	}
	for _, name := range []string{"image.svg", "page.html", "document.pdf", "arbitrary.txt"} {
		must(t, os.WriteFile(filepath.Join(dir, name), []byte("not for preview"), 0o600))
		wantError(t, get(mux, "media", name), http.StatusUnsupportedMediaType)
	}
	must(t, os.Symlink(name, filepath.Join(dir, "link.mp4")))
	must(t, syscall.Mkfifo(filepath.Join(dir, "pipe.mp4"), 0o600))
	for _, name := range []string{"link.mp4", "pipe.mp4"} {
		wantError(t, get(mux, "media", name), http.StatusUnsupportedMediaType)
	}
	wantError(t, get(mux, "media", "../outside.png"), http.StatusBadRequest)
	wantError(t, get(mux, "media", "missing.png"), http.StatusNotFound)
}

func uploadTo(mux http.Handler, name, data string) *httptest.ResponseRecorder {
	return request(mux, http.MethodPost, "/api/fs/upload?path="+url.QueryEscape(name), data)
}

func moveTo(mux http.Handler, name, directory string) *httptest.ResponseRecorder {
	body, err := json.Marshal(map[string]string{"path": name, "directory": directory})
	if err != nil {
		panic(err)
	}
	return request(mux, http.MethodPost, "/api/fs/move", string(body))
}

func wantEmpty(t *testing.T, w *httptest.ResponseRecorder, status int) {
	t.Helper()
	if w.Code != status || w.Body.Len() != 0 {
		t.Fatalf("want empty status %d, got %d: %s", status, w.Code, w.Body)
	}
}

func wantFile(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	must(t, err)
	if string(got) != want {
		t.Fatalf("%s contents = %q, want %q", path, got, want)
	}
}

func wantNoFile(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("%s should not exist, lstat error = %v", path, err)
	}
}

func TestUploadCreatesOnly(t *testing.T) {
	dir, mux := workspace(t)
	const name, data = "files/图 #1.png", "\x00\xffraw\r\n"
	must(t, os.Mkdir(filepath.Join(dir, "files"), 0o700))
	wantEmpty(t, uploadTo(mux, name, data), http.StatusCreated)
	wantError(t, uploadTo(mux, name, "replacement"), http.StatusConflict)
	wantFile(t, filepath.Join(dir, name), data)
	must(t, os.Symlink("files", filepath.Join(dir, "linked")))
	must(t, os.Symlink("missing", filepath.Join(dir, "files", "link")))
	wantError(t, uploadTo(mux, "linked/no", "x"), http.StatusUnsupportedMediaType)
	wantError(t, uploadTo(mux, "files/link", "x"), http.StatusConflict)
	wantError(t, uploadTo(mux, "../outside", "x"), http.StatusBadRequest)
	wantError(t, uploadTo(mux, "missing/no", "x"), http.StatusNotFound)
	wantNoFile(t, filepath.Join(dir, "missing"))
	entries, err := os.ReadDir(filepath.Join(dir, "files"))
	must(t, err)
	if len(entries) != 2 {
		t.Fatalf("unexpected upload directory entries: %v", entries)
	}
}

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

func TestUploadConcurrencyLimit(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	must(t, err)
	defer root.Close()
	a := New(root)
	for i := 0; i < cap(a.uploads); i++ {
		a.uploads <- struct{}{}
	}
	mux := http.NewServeMux()
	a.Register(mux)
	w := uploadTo(mux, "later", "file contents")
	wantError(t, w, http.StatusTooManyRequests)
	if w.Header().Get("Retry-After") == "" {
		t.Fatal("upload congestion response needs a retry hint")
	}
	wantNoFile(t, filepath.Join(dir, "later"))
	<-a.uploads
	wantEmpty(t, uploadTo(mux, "later", "file contents"), http.StatusCreated)
}

func TestUploadStreamLimit(t *testing.T) {
	dir, mux := workspace(t)
	for _, size := range []int64{maxUploadBytes, maxUploadBytes + 1} {
		r := httptest.NewRequest(http.MethodPost, "/api/fs/upload?path=file", io.LimitReader(zeroReader{}, size))
		if r.ContentLength != -1 {
			t.Fatalf("expected unknown Content-Length, got %d", r.ContentLength)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		file := filepath.Join(dir, "file")
		if size == maxUploadBytes {
			wantEmpty(t, w, http.StatusCreated)
			info, err := os.Stat(file)
			must(t, err)
			if info.Size() != size {
				t.Fatalf("uploaded file size = %d, want %d", info.Size(), size)
			}
			must(t, os.Remove(file))
		} else {
			wantError(t, w, http.StatusRequestEntityTooLarge)
			entries, err := os.ReadDir(dir)
			must(t, err)
			if len(entries) != 0 {
				t.Fatalf("oversized upload left files: %v", entries)
			}
		}
	}
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

func TestUploadStagingAndConcurrentPublication(t *testing.T) {
	dir, mux := workspace(t)
	started, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	reader := strings.NewReader("staged contents")
	r := httptest.NewRequest(http.MethodPost, "/api/fs/upload?path=once", readerFunc(func(p []byte) (int, error) {
		if reader.Len() > 0 {
			close(started)
			<-release
		}
		return reader.Read(p)
	}))
	finished := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		finished <- w
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("upload did not begin streaming")
	}
	entries, err := os.ReadDir(dir)
	must(t, err)
	if len(entries) != 1 || !strings.HasPrefix(entries[0].Name(), uploadTempPrefix) {
		t.Fatalf("expected only a staging file: %v", entries)
	}
	tmp := entries[0].Name()
	checked := make(chan [3]*httptest.ResponseRecorder, 1)
	go func() {
		checked <- [3]*httptest.ResponseRecorder{get(mux, "list", ""), get(mux, "read", tmp), uploadTo(mux, "once", "published")}
	}()
	select {
	case results := <-checked:
		if list := decode[listResponse](t, results[0]); len(list.Entries) != 0 {
			t.Fatalf("list exposed a staged upload: %+v", list)
		}
		wantError(t, results[1], http.StatusBadRequest)
		wantEmpty(t, results[2], http.StatusCreated)
	case <-time.After(5 * time.Second):
		t.Fatal("upload stream blocked unrelated requests")
	}
	release <- struct{}{}
	wantError(t, <-finished, http.StatusConflict)
	wantFile(t, filepath.Join(dir, "once"), "published")
	wantNoFile(t, filepath.Join(dir, tmp))
}

func TestUploadRechecksParentAndCancellation(t *testing.T) {
	for _, cancelUpload := range []bool{false, true} {
		dir, mux := workspace(t)
		parent := filepath.Join(dir, "parent")
		must(t, os.Mkdir(parent, 0o700))
		ctx, cancel := context.WithCancel(t.Context())
		reader := strings.NewReader("unpublished")
		scan := parent
		r := httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/fs/upload?path=parent/file", readerFunc(func(p []byte) (int, error) {
			if reader.Len() > 0 {
				if cancelUpload {
					cancel()
				} else {
					scan = filepath.Join(dir, "old")
					must(t, os.Rename(parent, scan))
					must(t, os.Mkdir(parent, 0o700))
				}
			}
			return reader.Read(p)
		}))
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		cancel()
		status := http.StatusConflict
		if cancelUpload {
			status = http.StatusRequestTimeout
		}
		wantError(t, w, status)
		wantNoFile(t, filepath.Join(parent, "file"))
		entries, err := os.ReadDir(scan)
		must(t, err)
		if len(entries) != 0 {
			t.Fatalf("failed upload left entries: %v", entries)
		}
	}
}

func TestMoveRegularFile(t *testing.T) {
	dir, mux := workspace(t)
	must(t, os.Mkdir(filepath.Join(dir, "nested"), 0o700))
	must(t, os.Symlink("nested", filepath.Join(dir, "linked")))
	const name = "字 #1.txt"
	src, dst := filepath.Join(dir, name), filepath.Join(dir, "nested", name)
	must(t, os.WriteFile(src, []byte("original"), 0o640))
	original, err := os.Stat(src)
	must(t, err)
	wantEmpty(t, moveTo(mux, name, ""), http.StatusNoContent)
	must(t, os.WriteFile(dst, []byte("existing"), 0o600))
	wantError(t, moveTo(mux, name, "nested"), http.StatusConflict)
	wantFile(t, src, "original")
	wantFile(t, dst, "existing")
	must(t, os.Remove(dst))
	must(t, os.Symlink("../missing", dst))
	wantError(t, moveTo(mux, name, "nested"), http.StatusConflict)
	if target, err := os.Readlink(dst); err != nil || target != "../missing" {
		t.Fatalf("destination link changed: %q, %v", target, err)
	}
	must(t, os.Remove(dst))
	wantError(t, moveTo(mux, name, "linked"), http.StatusUnsupportedMediaType)
	wantError(t, moveTo(mux, "linked", ""), http.StatusUnsupportedMediaType)
	wantError(t, moveTo(mux, "nested", ""), http.StatusUnsupportedMediaType)
	wantError(t, moveTo(mux, "../outside", "nested"), http.StatusBadRequest)
	wantError(t, moveTo(mux, name, "nested/.."), http.StatusBadRequest)
	wantError(t, moveTo(mux, "absent", ""), http.StatusNotFound)
	wantError(t, moveTo(mux, name, "absent"), http.StatusNotFound)
	wantError(t, request(mux, http.MethodPost, "/api/fs/move", `{"path":"file"}`), http.StatusBadRequest)
	wantError(t, request(mux, http.MethodPost, "/api/fs/move", strings.Repeat(" ", maxMoveBodyBytes+1)), http.StatusRequestEntityTooLarge)
	wantEmpty(t, moveTo(mux, name, "nested"), http.StatusNoContent)
	wantNoFile(t, src)
	moved, err := os.Stat(dst)
	must(t, err)
	if !os.SameFile(original, moved) || moved.Mode() != original.Mode() {
		t.Fatalf("move did not preserve inode and mode")
	}
	wantEmpty(t, moveTo(mux, "nested/"+name, ""), http.StatusNoContent)
	wantNoFile(t, dst)
	wantFile(t, src, "original")
}
