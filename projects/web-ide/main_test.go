package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"web-ide/internal/access"
)

func TestHandlerRouting(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	origin := &url.URL{Scheme: "http", Host: "127.0.0.1:8080"}
	gate := access.New(t.Context(), origin, "test password that's long")
	assets := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	terminal := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("unauthenticated terminal reached") })
	handler := newHandler(gate, root, assets, terminal)
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{http.MethodGet, "/", 204},
		{http.MethodPost, "/", 405},
		{http.MethodGet, "/api/fs/list", 401},
		{http.MethodGet, "/api/fs/search?q=sample", 401},
		{http.MethodPut, "/api/fs/write", 401},
		{http.MethodGet, "/api/fs/media?path=sample.png", 401},
		{http.MethodHead, "/api/fs/media?path=sample.png", 401},
		{http.MethodPost, "/api/fs/upload?path=sample.png", 401},
		{http.MethodPost, "/api/fs/move", 401},
		{http.MethodGet, "/api/term", 401},
	} {
		r := httptest.NewRequest(tc.method, origin.String()+tc.path, nil)
		r.Header.Set("Origin", origin.String())
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Errorf("%s %s: status = %d, want %d", tc.method, tc.path, w.Code, tc.status)
		}
		if !strings.Contains(w.Header().Get("Content-Security-Policy"), "media-src 'self'") {
			t.Errorf("%s %s: expected same-origin media in CSP", tc.method, tc.path)
		}
	}
	for _, path := range []string{"/api/fs/upload?path=sample.png", "/api/fs/move"} {
		r := httptest.NewRequest(http.MethodPost, origin.String()+path, nil)
		r.Header.Set("Origin", "https://elsewhere.test")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Errorf("cross-origin write to %s: got %d, want 403", path, w.Code)
		}
	}
}

func TestAuthenticatedFileTransfers(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := root.Mkdir("sub", 0o700); err != nil {
		t.Fatal(err)
	}
	origin := &url.URL{Scheme: "http", Host: "127.0.0.1:8080"}
	gate := access.New(t.Context(), origin, "test password that's long")
	assets := http.NotFoundHandler()
	handler := newHandler(gate, root, assets, assets)
	var cookie *http.Cookie
	request := func(method, path, body, contentType, byteRange string, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, origin.String()+path, strings.NewReader(body))
		r.Header.Set("Origin", origin.String())
		if contentType != "" {
			r.Header.Set("Content-Type", contentType)
		}
		if byteRange != "" {
			r.Header.Set("Range", byteRange)
		}
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: got %d, want %d (%s)", method, path, w.Code, want, w.Body)
		}
		return w
	}
	login := request("POST", "/api/login", `{"password":"test password that's long"}`, "application/json", "", 204)
	cookie = login.Result().Cookies()[0]
	request("POST", "/api/fs/upload?path=test.png", "\x00\x80\xff", "application/octet-stream", "", 201)
	request("POST", "/api/fs/move", `{"path":"test.png","directory":"sub"}`, "application/json", "", 204)
	matched := request("GET", "/api/fs/search?q=TEST", "", "", "", 200)
	if !strings.Contains(matched.Body.String(), `"path":"sub/test.png"`) {
		t.Fatalf("search did not find a nested regular file: %s", matched.Body)
	}
	media := request("GET", "/api/fs/media?path=sub%2Ftest.png", "", "", "bytes=1-2", 206)
	if media.Header().Get("Content-Type") != "image/png" || media.Body.String() != "\x80\xff" {
		t.Fatal("media handler did not return the expected type and raw byte range")
	}
}

func TestValidateListen(t *testing.T) {
	for _, tc := range []struct {
		name string
		cfg  config
		ok   bool
	}{
		{"loopback", config{listen: "127.0.0.1:8080"}, true},
		{"private requires opt-in", config{listen: "192.168.1.20:8080"}, false},
		{"private LAN", config{listen: "192.168.1.20:8080", lan: true, passwordFile: "pw"}, true},
		{"no LAN wildcard", config{listen: "0.0.0.0:8080", lan: true, passwordFile: "pw"}, false},
		{"no LAN public IP", config{listen: "203.0.113.20:8080", lan: true, passwordFile: "pw"}, false},
		{"LAN requires password file", config{listen: "192.168.1.20:8080", lan: true}, false},
		{"LAN excludes HTTPS origin", config{listen: "192.168.1.20:8080", lan: true, passwordFile: "pw", origin: "https://ide.example.test"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.cfg.validateListen(); (err == nil) != tc.ok {
				t.Fatalf("validateListen() = %v, want success %v", err, tc.ok)
			}
		})
	}
}

func TestPublicOrigin(t *testing.T) {
	for input, want := range map[string]string{
		"https://IDE.example.test:443/": "https://ide.example.test",
		"https://ide.example.test:444":  "https://ide.example.test:444",
		"https://[::1]":                 "https://[::1]",
		"https://[::1]:8443":            "https://[::1]:8443",
	} {
		u, err := publicOrigin(input)
		if err != nil || u.String() != want {
			t.Errorf("publicOrigin(%q) = %v, %v; want %q", input, u, err, want)
		}
	}
	for _, input := range []string{"http://ide.test", "https://ide.test/other", "https://ide.test/?", "https://ide.test/#", "https://u@ide.test", "https://ide.test:0443", "https://ide.test:99999", "https://"} {
		if _, err := publicOrigin(input); err == nil {
			t.Errorf("publicOrigin(%q) unexpectedly succeeded", input)
		}
	}
}

func TestLoadPassword(t *testing.T) {
	tmp := t.TempDir()
	root := filepath.Join(tmp, "workspace")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	const password = "a long example password with spaces"
	path := filepath.Join(tmp, "password")
	if err := os.WriteFile(path, []byte(password+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := loadPassword(path, root, false); err != nil || got != password {
		t.Fatalf("loading private password: %v", err)
	}
	const shortPassword = "short"
	if err := os.WriteFile(path, []byte(shortPassword+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadPassword(path, root, false); err == nil {
		t.Fatal("accepted a short password outside LAN mode")
	}
	if got, err := loadPassword(path, root, true); err != nil || got != shortPassword {
		t.Fatalf("loading short LAN password: %v", err)
	}
	link := filepath.Join(root, "password")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, err := loadPassword(link, root, true); err == nil {
		t.Fatal("accepted workspace password path in LAN mode")
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadPassword(path, root, true); err == nil {
		t.Fatal("accepted group/other-readable password file in LAN mode")
	}
}
