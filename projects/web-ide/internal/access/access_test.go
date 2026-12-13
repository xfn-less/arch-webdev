package access

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

const testOrigin = "https://ide.example.test"
const testPassword = "long test password for the workspace"

func testGate(t *testing.T) (*Gate, *http.ServeMux) {
	t.Helper()
	u, err := url.Parse(testOrigin)
	if err != nil {
		t.Fatal(err)
	}
	g := New(t.Context(), u, testPassword)
	mux := http.NewServeMux()
	g.Register(mux)
	return g, mux
}

func request(handler http.Handler, method, path, origin, body string, cookie *http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, testOrigin+path, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if cookie != nil {
		r.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	return w
}

func TestSessionAndOrigin(t *testing.T) {
	g, mux := testGate(t)
	mux.Handle("GET /api/fs/list", g.Require(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})))
	mux.Handle("GET /api/term", g.RequireOrigin(g.Require(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))))
	h := g.CheckRequest(mux)
	if got := request(h, "GET", "/api/fs/list", "", "", nil).Code; got != http.StatusUnauthorized {
		t.Fatalf("unauthenticated file status = %d", got)
	}
	credentials := `{"password":"` + testPassword + `"}`
	for _, origin := range []string{"", "null", "https://different.example.test", "http://ide.example.test"} {
		if got := request(h, "POST", "/api/login", origin, credentials, nil).Code; got != http.StatusForbidden {
			t.Fatalf("incorrect origin %q status = %d", origin, got)
		}
	}
	r := httptest.NewRequest("GET", "https://different.example.test/", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("unexpected Host status = %d", w.Code)
	}

	w = request(h, "POST", "/api/login", testOrigin, credentials, nil)
	cookies := w.Result().Cookies()
	if w.Code != http.StatusNoContent || len(cookies) != 1 {
		t.Fatalf("login status = %d; cookie count = %d", w.Code, len(cookies))
	}
	c := cookies[0]
	if !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Path != "/" || !strings.HasPrefix(c.Name, "__Host-") {
		t.Fatalf("incorrect cookie attributes: %+v", c)
	}
	w = request(h, "GET", "/api/session", "", "", c)
	if !strings.Contains(w.Body.String(), `"authenticated":true`) {
		t.Fatalf("session status = %q", w.Body.String())
	}
	ws := httptest.NewRequest("GET", testOrigin+"/api/term", nil)
	ws.Header.Set("Upgrade", "websocket")
	ws.AddCookie(c)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, ws)
	if w.Code != http.StatusForbidden {
		t.Fatalf("missing WebSocket origin status = %d", w.Code)
	}
	if got := request(h, "GET", "/api/fs/list", "", "", c).Code; got != http.StatusNoContent {
		t.Fatalf("authenticated file status = %d", got)
	}
}

func TestLogoutCancelsActiveRequests(t *testing.T) {
	g, mux := testGate(t)
	started := make(chan struct{})
	finished := make(chan bool, 1)
	mux.Handle("GET /api/held", g.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-r.Context().Done():
			finished <- true
		case <-time.After(2 * time.Second):
			finished <- false
		}
	})))
	h := g.CheckRequest(mux)
	w := request(h, "POST", "/api/login", testOrigin, `{"password":"`+testPassword+`"}`, nil)
	cookie := w.Result().Cookies()[0]
	go request(h, "GET", "/api/held", "", "", cookie)
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("authenticated request did not start")
	}
	if got := request(h, "POST", "/api/logout", testOrigin, "", cookie).Code; got != http.StatusNoContent {
		t.Fatalf("logout status = %d", got)
	}
	if !<-finished {
		t.Fatal("logout did not cancel active request")
	}
	if got := request(h, "GET", "/api/held", "", "", cookie).Code; got != http.StatusUnauthorized {
		t.Fatalf("logged-out status = %d", got)
	}
}

func TestExpiredSessionAndLoginLimit(t *testing.T) {
	g, mux := testGate(t)
	h := g.CheckRequest(mux)
	for i := range maxFailures + 1 {
		want := http.StatusUnauthorized
		if i == maxFailures {
			want = http.StatusTooManyRequests
		}
		if got := request(h, "POST", "/api/login", testOrigin, `{"password":"wrong"}`, nil).Code; got != want {
			t.Fatalf("attempt %d: status = %d, want %d", i, got, want)
		}
	}
	token := strings.Repeat("0", 64)
	ctx, cancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer cancel()
	g.sessions[token] = session{ctx, cancel}
	w := request(h, "GET", "/api/session", "", "", g.cookie(token, 10))
	if !strings.Contains(w.Body.String(), `"authenticated":false`) {
		t.Fatalf("expired session status = %q", w.Body.String())
	}
}
