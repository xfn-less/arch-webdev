package terminal

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func serve(t *testing.T, handler http.Handler) (string, <-chan struct{}) {
	t.Helper()
	done := make(chan struct{}, 16)
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { done <- struct{}{} }()
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(s.Close)
	return "ws" + strings.TrimPrefix(s.URL, "http") + "/api/term", done
}

func connect(t *testing.T, url string) (*websocket.Conn, context.Context) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	t.Cleanup(cancel)
	ws, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	return ws, ctx
}

func send(t *testing.T, ctx context.Context, ws *websocket.Conn, kind byte, payload []byte) {
	t.Helper()
	if err := ws.Write(ctx, websocket.MessageBinary, append([]byte{kind}, payload...)); err != nil {
		t.Fatal(err)
	}
}

func readUntil(t *testing.T, ctx context.Context, ws *websocket.Conn, pattern string) []string {
	t.Helper()
	re := regexp.MustCompile(pattern)
	var output []byte
	for len(output) < 64<<10 {
		kind, frame, err := ws.Read(ctx)
		if err != nil {
			t.Fatalf("reading %q: %v (output %q)", pattern, err, output)
		}
		if kind != websocket.MessageBinary || len(frame) == 0 || frame[0] != dataFrame {
			t.Fatalf("unexpected terminal output: %v %q", kind, frame)
		}
		output = append(output, frame[1:]...)
		if match := re.FindStringSubmatch(string(output)); match != nil {
			return match
		}
	}
	t.Fatalf("too much output waiting for %q", pattern)
	return nil
}

func expectClose(t *testing.T, ctx context.Context, ws *websocket.Conn, expected websocket.StatusCode) {
	t.Helper()
	for {
		_, _, err := ws.Read(ctx)
		if err != nil {
			if websocket.CloseStatus(err) != expected {
				t.Fatalf("want WebSocket close %v, got %v", expected, err)
			}
			return
		}
	}
}

func expectDone(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("terminal handler did not finish promptly")
	}
}

func testShell(t *testing.T) *API {
	t.Helper()
	t.Setenv("ENV", "")
	t.Setenv("TERM", "wrong")
	return New(t.TempDir(), "/bin/sh")
}

func requireStty(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("stty"); err != nil {
		t.Skip("stty is required for this test")
	}
}

func TestTerminalRoundTrip(t *testing.T) {
	requireStty(t)
	a := testShell(t)
	url, done := serve(t, a)
	ws, ctx := connect(t, url+"?cols=92&rows=31")
	send(t, ctx, ws, dataFrame, []byte("printf 'TERMINAL:%s:%s\\n' \"$TERM\" \"$PWD\"; stty size\n"))
	readUntil(t, ctx, ws, "TERMINAL:xterm-256color:"+regexp.QuoteMeta(a.root)+"\r\n31 92\r\n")
	send(t, ctx, ws, resizeFrame, []byte(`{"cols":117,"rows":42}`))
	send(t, ctx, ws, dataFrame, []byte("stty size\n"))
	readUntil(t, ctx, ws, "42 117\r\n")
	send(t, ctx, ws, dataFrame, []byte("printf 'came-%s\\n' from-pty; exit\n"))
	readUntil(t, ctx, ws, "came-from-pty\r\n")
	expectClose(t, ctx, ws, websocket.StatusNormalClosure)
	expectDone(t, done)
}

func TestCleanup(t *testing.T) {
	requireStty(t)
	for _, how := range []string{"close frame", "transport closed", "request cancellation"} {
		t.Run(how, func(t *testing.T) {
			a := testShell(t)
			appCtx, cancel := context.WithCancel(t.Context())
			defer cancel()
			url, done := serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				ctx, stop := context.WithCancel(r.Context())
				defer stop()
				unregister := context.AfterFunc(appCtx, stop)
				defer unregister()
				a.ServeHTTP(w, r.WithContext(ctx))
			}))
			ws, ctx := connect(t, url)
			// Fill PTY input while the HUP-ignoring shell is not reading it.
			send(t, ctx, ws, dataFrame, []byte("stty -echo -icanon; trap '' HUP; printf 'ARMED:%d\\n' \"$$\"; while :; do :; done\n"))
			pid, err := strconv.Atoi(readUntil(t, ctx, ws, "ARMED:([0-9]+)\r\n")[1])
			if err != nil {
				t.Fatal(err)
			}
			send(t, ctx, ws, dataFrame, bytes.Repeat([]byte{'x'}, maxMessage/2))
			send(t, ctx, ws, dataFrame, bytes.Repeat([]byte{'x'}, maxMessage/2))
			switch how {
			case "close frame":
				if err := ws.Close(websocket.StatusNormalClosure, ""); err != nil {
					t.Fatal(err)
				}
			case "transport closed":
				ws.CloseNow()
			case "request cancellation":
				cancel()
			}
			expectDone(t, done)
			if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
				t.Fatalf("shell PID %d was not reaped: %v", pid, err)
			}
		})
	}
}

func TestRejectFrames(t *testing.T) {
	for _, tc := range []struct {
		name string
		kind websocket.MessageType
		data []byte
		code websocket.StatusCode
	}{
		{"text", websocket.MessageText, []byte("text"), websocket.StatusUnsupportedData},
		{"empty", websocket.MessageBinary, nil, websocket.StatusPolicyViolation},
		{"unknown", websocket.MessageBinary, []byte{2}, websocket.StatusPolicyViolation},
		{"incomplete resize", websocket.MessageBinary, []byte("\x01{\"cols\":80}"), websocket.StatusPolicyViolation},
		{"out of range", websocket.MessageBinary, []byte("\x01{\"cols\":1001,\"rows\":24}"), websocket.StatusPolicyViolation},
		{"trailing JSON", websocket.MessageBinary, []byte("\x01{\"cols\":80,\"rows\":24}{}"), websocket.StatusPolicyViolation},
		{"oversize", websocket.MessageBinary, make([]byte, maxMessage+1), websocket.StatusMessageTooBig},
	} {
		t.Run(tc.name, func(t *testing.T) {
			url, done := serve(t, testShell(t))
			ws, ctx := connect(t, url)
			if err := ws.Write(ctx, tc.kind, tc.data); err != nil {
				t.Fatal(err)
			}
			expectClose(t, ctx, ws, tc.code)
			expectDone(t, done)
		})
	}
}

func TestHTTPRejections(t *testing.T) {
	a := testShell(t)
	for _, tc := range []struct {
		method string
		query  string
		code   int
	}{
		{http.MethodPost, "", http.StatusMethodNotAllowed},
		{http.MethodGet, "?cols=0", http.StatusBadRequest},
		{http.MethodGet, "?rows=30&rows=40", http.StatusBadRequest},
		{http.MethodGet, "?cols=", http.StatusBadRequest},
		{http.MethodGet, "?rows=%zz", http.StatusBadRequest},
	} {
		r := httptest.NewRequest(tc.method, "/api/term"+tc.query, nil)
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("%s %q: got %d, want %d", tc.method, tc.query, w.Code, tc.code)
		}
	}
	url, _ := serve(t, a)
	rejectDial(t, url, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"https://elsewhere.invalid"}}}, http.StatusForbidden)
}

func rejectDial(t *testing.T, url string, options *websocket.DialOptions, code int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	ws, resp, err := websocket.Dial(ctx, url, options)
	if ws != nil {
		ws.CloseNow()
	}
	if err == nil || resp == nil || resp.StatusCode != code {
		t.Fatalf("want HTTP %d, got response %v, error %v", code, resp, err)
	}
}

func TestStartFailure(t *testing.T) {
	a := testShell(t)
	a.shell = filepath.Join(a.root, "missing-shell")
	url, done := serve(t, a)
	ws, ctx := connect(t, url)
	expectClose(t, ctx, ws, websocket.StatusInternalError)
	expectDone(t, done)
}

func TestCloseWithoutPeerReply(t *testing.T) {
	a := testShell(t)
	a.shell = filepath.Join(a.root, "missing-shell")
	url, done := serve(t, a)
	connect(t, url) // Without a client reader, no close reply is sent.
	expectDone(t, done)
}

func TestGlobalLimit(t *testing.T) {
	url, done := serve(t, testShell(t))
	otherURL, otherDone := serve(t, testShell(t))
	var clients []*websocket.Conn
	for range cap(slots) {
		ws, _ := connect(t, url)
		clients = append(clients, ws)
	}
	rejectDial(t, otherURL, nil, http.StatusServiceUnavailable)
	clients[0].CloseNow()
	expectDone(t, done)
	ws, _ := connect(t, otherURL)
	ws.CloseNow()
	expectDone(t, otherDone)
	for _, client := range clients[1:] {
		client.CloseNow()
	}
	for range clients[1:] {
		expectDone(t, done)
	}
}

func TestDefaultSize(t *testing.T) {
	size, err := initialSize("")
	if err != nil || size.Cols != 80 || size.Rows != 24 {
		t.Fatalf("initialSize = %+v, %v", size, err)
	}
}
