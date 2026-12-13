// Package access protects one shared workspace without allocating per-user roles.
package access

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	lifetime    = 12 * time.Hour
	maxSessions = 32
	maxFailures = 10
)

type session struct {
	ctx    context.Context
	cancel context.CancelFunc
}

type Gate struct {
	ctx      context.Context
	origin   string
	host     string
	secure   bool
	password [32]byte

	mu          sync.Mutex
	sessions    map[string]session
	failures    int
	windowUntil time.Time
}

func New(ctx context.Context, origin *url.URL, password string) *Gate {
	return &Gate{
		ctx: ctx, origin: origin.String(), host: origin.Host, secure: origin.Scheme == "https",
		password: sha256.Sum256([]byte(password)), sessions: make(map[string]session),
	}
}

func (g *Gate) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/session", g.status)
	mux.HandleFunc("POST /api/login", g.login)
	mux.HandleFunc("POST /api/logout", g.logout)
}

// CheckRequest wraps the entire application, including static files, to reject unexpected
// Host headers and reject unexpected browser origins. Writes must include Origin.
func (g *Gate) CheckRequest(next http.Handler) http.Handler {
	wsScheme := "ws"
	if g.secure {
		wsScheme = "wss"
	}
	csp := "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; " +
		"connect-src 'self' " + wsScheme + "://" + g.host + "; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", csp)
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		if !strings.EqualFold(r.Host, g.host) {
			fail(w, http.StatusForbidden, "访问地址不匹配")
			return
		}
		mustCheck := r.Method != http.MethodGet && r.Method != http.MethodHead
		if (mustCheck || len(r.Header.Values("Origin")) != 0) && !g.matchesOrigin(r) {
			fail(w, http.StatusForbidden, "请求来源不受信任")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (g *Gate) matchesOrigin(r *http.Request) bool {
	origins := r.Header.Values("Origin")
	return len(origins) == 1 && origins[0] == g.origin
}

// RequireOrigin explicitly guards the terminal regardless of the Upgrade header.
func (g *Gate) RequireOrigin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !g.matchesOrigin(r) {
			fail(w, http.StatusForbidden, "请求来源不受信任")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Require keeps connections tied to the cookie's lifetime as well as to the HTTP request.
func (g *Gate) Require(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s, ok := g.current(r)
		if !ok {
			fail(w, http.StatusUnauthorized, "请先登录")
			return
		}
		ctx, cancel := context.WithCancel(r.Context())
		stop := context.AfterFunc(s.ctx, cancel)
		defer stop()
		defer cancel()
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (g *Gate) cookieName() string {
	if g.secure {
		return "__Host-web_ide_session"
	}
	return "web_ide_session"
}

func (g *Gate) cookie(token string, maxAge int) *http.Cookie {
	return &http.Cookie{Name: g.cookieName(), Value: token, Path: "/", HttpOnly: true,
		Secure: g.secure, SameSite: http.SameSiteStrictMode, MaxAge: maxAge}
}

func (g *Gate) current(r *http.Request) (session, bool) {
	c, err := r.Cookie(g.cookieName())
	if err != nil || len(c.Value) != 64 {
		return session{}, false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	s, ok := g.sessions[c.Value]
	if !ok || s.ctx.Err() != nil {
		return session{}, false
	}
	return s, true
}

func (g *Gate) status(w http.ResponseWriter, r *http.Request) {
	_, ok := g.current(r)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		Authenticated bool `json:"authenticated"`
	}{ok})
}

func (g *Gate) login(w http.ResponseWriter, r *http.Request) {
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if media != "application/json" {
		fail(w, http.StatusUnsupportedMediaType, "需要 JSON 请求")
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	d.DisallowUnknownFields()
	if err := d.Decode(&req); err != nil || d.Decode(new(any)) != io.EOF {
		fail(w, http.StatusBadRequest, "登录请求格式无效")
		return
	}
	old, _ := r.Cookie(g.cookieName())
	candidate := sha256.Sum256([]byte(req.Password))
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	if !now.Before(g.windowUntil) {
		g.failures = 0
		g.windowUntil = now.Add(time.Minute)
	}
	if g.failures >= maxFailures {
		w.Header().Set("Retry-After", "60")
		fail(w, http.StatusTooManyRequests, "尝试次数过多，请稍后再试")
		return
	}
	if subtle.ConstantTimeCompare(candidate[:], g.password[:]) != 1 {
		g.failures++
		fail(w, http.StatusUnauthorized, "密码不正确")
		return
	}
	for key, s := range g.sessions {
		if s.ctx.Err() != nil {
			delete(g.sessions, key)
		}
	}
	if old != nil {
		g.invalidate(old.Value)
	}
	if len(g.sessions) >= maxSessions {
		fail(w, http.StatusTooManyRequests, "登录会话已达上限")
		return
	}
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		fail(w, http.StatusInternalServerError, "无法建立登录会话")
		return
	}
	value := hex.EncodeToString(token[:])
	ctx, cancel := context.WithTimeout(g.ctx, lifetime)
	g.sessions[value] = session{ctx, cancel}
	http.SetCookie(w, g.cookie(value, int(lifetime/time.Second)))
	w.WriteHeader(http.StatusNoContent)
}

func (g *Gate) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(g.cookieName()); err == nil {
		g.mu.Lock()
		g.invalidate(c.Value)
		g.mu.Unlock()
	}
	http.SetCookie(w, g.cookie("", -1))
	w.WriteHeader(http.StatusNoContent)
}

// invalidate requires g.mu.
func (g *Gate) invalidate(token string) {
	if s, ok := g.sessions[token]; ok {
		s.cancel()
		delete(g.sessions, token)
	}
}

func fail(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(struct {
		Error string `json:"error"`
	}{message})
}
