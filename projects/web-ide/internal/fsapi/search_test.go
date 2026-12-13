package fsapi

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

const searchURL = "/api/fs/search"

func searchRequest(t *testing.T, mux http.Handler, q string, hidden bool) searchResponse {
	t.Helper()
	target := searchURL + "?q=" + url.QueryEscape(q)
	if hidden {
		target += "&hidden=1"
	}
	w := request(mux, http.MethodGet, target, "")
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q", w.Header().Get("Cache-Control"))
	}
	return decode[searchResponse](t, w)
}

func TestSearchFileNames(t *testing.T) {
	dir, mux := workspace(t)
	outside := t.TempDir()
	must(t, os.WriteFile(filepath.Join(outside, "σ猫-outside"), nil, 0o600))
	for _, name := range []string{
		"z/second/Σ猫.md", "Aς猫.txt", ".σ猫", ".hidden/σ猫.txt", "other/.deep/σ猫.txt",
		"σ猫-directory/not-a-match", uploadTempPrefix + "σ猫", uploadTempPrefix + "dir/σ猫", saveTempPrefix + "σ猫",
		"σ猫-back\\slash", "bad\xff/σ猫", "σ猫-bad\xff", "literal[*.txt", "literalAA.txt",
	} {
		file := filepath.Join(dir, name)
		must(t, os.MkdirAll(filepath.Dir(file), 0o700))
		// Content need not be readable or text to match the name.
		must(t, os.WriteFile(file, []byte("\x00\xff"), 0o000))
	}
	must(t, os.Symlink(outside, filepath.Join(dir, "outside")))
	must(t, os.Symlink(filepath.Join(outside, "σ猫-outside"), filepath.Join(dir, "σ猫-link")))
	must(t, os.Symlink("z", filepath.Join(dir, "inside")))
	must(t, syscall.Mkfifo(filepath.Join(dir, "σ猫-fifo"), 0o600))

	for _, tc := range []struct {
		q      string
		hidden bool
		want   []entry
	}{
		{"\u2003σ猫\t", false, []entry{{"Aς猫.txt", "Aς猫.txt", "file"}, {"Σ猫.md", "z/second/Σ猫.md", "file"}}},
		{"Σ猫", true, []entry{{"σ猫.txt", ".hidden/σ猫.txt", "file"}, {".σ猫", ".σ猫", "file"},
			{"Aς猫.txt", "Aς猫.txt", "file"}, {"σ猫.txt", "other/.deep/σ猫.txt", "file"}, {"Σ猫.md", "z/second/Σ猫.md", "file"}}},
		{"[*", false, []entry{{"literal[*.txt", "literal[*.txt", "file"}}},
		{"z/second", true, []entry{}},
	} {
		got := searchRequest(t, mux, tc.q, tc.hidden)
		if got.Limited || !reflect.DeepEqual(got.Entries, tc.want) {
			t.Errorf("q=%q hidden=%t: got %+v, want %+v (not limited)", tc.q, tc.hidden, got, tc.want)
		}
	}
}

func TestSearchQueryValidation(t *testing.T) {
	_, mux := workspace(t)
	for _, query := range []string{
		"", "q", "q=++", "q=%E7%8C%AB", "q=%ffz", "q=%E7%8C", "q=%zz", "q=ab;q=cd",
		"q=ab&q=cd", "q=ab&%71=cd", "q=ab&hidden", "q=ab&hidden=0", "q=ab&hidden=true",
		"q=ab&hidden=01", "q=ab&hidden=%ff", "q=ab&hidden=1&hidden=1", "q=ab&other=1",
		"q=" + url.QueryEscape(strings.Repeat("猫", 129)),
	} {
		t.Run(query, func(t *testing.T) {
			wantError(t, request(mux, http.MethodGet, searchURL+"?"+query, ""), http.StatusBadRequest)
		})
	}
	if got := searchRequest(t, mux, " "+strings.Repeat("猫", 128)+" ", false); got.Entries == nil || len(got.Entries) != 0 || got.Limited {
		t.Fatalf("valid 128-rune query: %+v", got)
	}
	wantError(t, request(mux, http.MethodPost, searchURL+"?q=ab", ""), http.StatusMethodNotAllowed)
}

func TestSearchMatchLimit(t *testing.T) {
	dir, mux := workspace(t)
	for i := searchMaxMatches; i > 0; i-- {
		must(t, os.WriteFile(filepath.Join(dir, fmt.Sprintf("match%03d", i)), nil, 0o600))
	}
	if got := searchRequest(t, mux, "match", false); got.Limited || len(got.Entries) != searchMaxMatches {
		t.Fatalf("exact match limit: limited=%t, count=%d", got.Limited, len(got.Entries))
	}
	must(t, os.WriteFile(filepath.Join(dir, "match000"), nil, 0o600))
	got := searchRequest(t, mux, "match", false)
	if !got.Limited || len(got.Entries) != searchMaxMatches || !slices.IsSortedFunc(got.Entries, func(a, b entry) int {
		return strings.Compare(a.Path, b.Path)
	}) {
		t.Fatalf("over match limit: limited=%t, count=%d, expected sorted partial results", got.Limited, len(got.Entries))
	}
}

func TestSearchVisitLimit(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	must(t, err)
	defer root.Close()
	// Hidden entries count against the visit limit even when skipped.
	for i := range searchMaxVisited + 1 {
		must(t, os.WriteFile(filepath.Join(dir, fmt.Sprintf(".skip%05d", i)), nil, 0o600))
	}
	s := fileSearch{ctx: t.Context(), query: "MISS"}
	must(t, s.walk(root, "", 0))
	if s.visited != searchMaxVisited || !s.result.Limited || len(s.result.Entries) != 0 {
		t.Fatalf("visit limit: visited=%d, result=%+v", s.visited, s.result)
	}
}

func TestSearchDepthLimit(t *testing.T) {
	dir, mux := workspace(t)
	deep := strings.Repeat("d/", searchMaxDepth)
	must(t, os.MkdirAll(filepath.Join(dir, deep, "too-deep"), 0o700))
	must(t, os.WriteFile(filepath.Join(dir, deep, "needle.txt"), nil, 0o600))
	must(t, os.WriteFile(filepath.Join(dir, deep, "too-deep", "needle.txt"), nil, 0o600))
	got := searchRequest(t, mux, "needle", false)
	if want := []entry{{"needle.txt", deep + "needle.txt", "file"}}; !got.Limited || !reflect.DeepEqual(got.Entries, want) {
		t.Fatalf("depth limit: got %+v, want %+v (limited)", got, want)
	}
}

func TestSearchUnreadableBranch(t *testing.T) {
	dir, mux := workspace(t)
	blocked := filepath.Join(dir, "blocked")
	must(t, os.Mkdir(blocked, 0o700))
	must(t, os.WriteFile(filepath.Join(blocked, "needle.txt"), nil, 0o600))
	must(t, os.WriteFile(filepath.Join(dir, "needle.txt"), nil, 0o600))
	must(t, os.Chmod(blocked, 0o100))
	t.Cleanup(func() { must(t, os.Chmod(blocked, 0o700)) })
	if f, err := os.Open(blocked); err == nil {
		_ = f.Close()
		t.Skip("process can read the directory despite its mode")
	} else if !os.IsPermission(err) {
		t.Fatal(err)
	}
	got := searchRequest(t, mux, "needle", false)
	if want := []entry{{"needle.txt", "needle.txt", "file"}}; !got.Limited || !reflect.DeepEqual(got.Entries, want) {
		t.Fatalf("unreadable branch: got %+v, want %+v (limited)", got, want)
	}
}

func TestSearchCancellationAndRootError(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	must(t, err)
	a := New(root)
	mux := http.NewServeMux()
	a.Register(mux)

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	r := httptest.NewRequestWithContext(ctx, http.MethodGet, searchURL+"?q=ab", nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	wantError(t, w, http.StatusRequestTimeout)

	deadline, cancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer cancel()
	got, err := a.searchFiles(deadline, "ab", false)
	must(t, err)
	if !got.Limited || got.Entries == nil || len(got.Entries) != 0 {
		t.Fatalf("expired scan deadline: %+v", got)
	}

	must(t, root.Close())
	wantError(t, request(mux, http.MethodGet, searchURL+"?q=ab", ""), http.StatusInternalServerError)
}
