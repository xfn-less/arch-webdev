package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"web-ide/internal/access"
	"web-ide/internal/fsapi"
	"web-ide/internal/static"
	"web-ide/internal/terminal"
)

type config struct {
	root, listen, origin, passwordFile, shell string
	lan                                       bool
}

func (cfg config) validateListen() error {
	host, _, err := net.SplitHostPort(cfg.listen)
	ip := net.ParseIP(host)
	if cfg.lan {
		if err != nil || ip.To4() == nil || !ip.IsPrivate() {
			return errors.New("-lan requires -listen on a specific private IPv4 address")
		}
		if cfg.origin != "" || cfg.passwordFile == "" {
			return errors.New("-lan requires -password-file and cannot be used with -origin")
		}
		return nil
	}
	if err != nil || !ip.IsLoopback() {
		return errors.New("-listen must be a numeric loopback address and port")
	}
	return nil
}

func main() {
	var cfg config
	flag.StringVar(&cfg.root, "root", "", "required workspace directory")
	flag.StringVar(&cfg.listen, "listen", "127.0.0.1:8080", "HTTP listen address (loopback by default)")
	flag.StringVar(&cfg.origin, "origin", "", "public HTTPS origin, e.g. https://ide.example.org")
	flag.StringVar(&cfg.passwordFile, "password-file", "", "file holding the login password, required with -origin or -lan")
	flag.BoolVar(&cfg.lan, "lan", false, "allow direct HTTP and a short password on a specific private IPv4 address")
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "/bin/bash"
	}
	flag.StringVar(&cfg.shell, "shell", shell, "absolute path to the interactive local shell")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, cfg); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context, cfg config) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	if cfg.root == "" {
		return errors.New("-root is required")
	}
	if os.Geteuid() == 0 {
		return errors.New("refusing to run as root: the terminal is not a sandbox")
	}
	if err := cfg.validateListen(); err != nil {
		return err
	}
	var origin *url.URL
	if cfg.origin != "" {
		var err error
		origin, err = publicOrigin(cfg.origin)
		if err != nil {
			return err
		}
		if cfg.passwordFile == "" {
			return errors.New("-password-file is required with -origin")
		}
	}
	if !filepath.IsAbs(cfg.shell) {
		return errors.New("-shell must be an absolute executable path")
	}
	if info, err := os.Stat(cfg.shell); err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
		return errors.New("-shell must point to an executable file")
	}
	rootPath, err := filepath.Abs(cfg.root)
	if err != nil {
		return err
	}
	rootPath, err = filepath.EvalSymlinks(rootPath)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		return err
	}
	defer root.Close()
	assets, err := static.New()
	if err != nil {
		return err
	}
	password, err := loadPassword(cfg.passwordFile, rootPath, cfg.lan)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", cfg.listen)
	if err != nil {
		return err
	}
	defer listener.Close()
	if origin == nil {
		origin = &url.URL{Scheme: "http", Host: listener.Addr().String()}
		// Browsers omit the default port from Host and Origin.
		if host, port, err := net.SplitHostPort(origin.Host); err == nil && port == "80" {
			origin.Host = bracketIPv6(host)
		}
	}
	gate := access.New(ctx, origin, password)
	var terminals terminalRequests
	handler := newHandler(gate, root, assets, terminals.track(terminal.New(rootPath, cfg.shell)))
	server := &http.Server{
		Handler: handler, ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 30 * time.Second, WriteTimeout: 30 * time.Second,
		IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 * 1024,
	}
	if cfg.passwordFile == "" {
		log.Printf("temporary local login password: %s", password)
	}
	log.Printf("web-ide: %s (workspace %s)", origin, rootPath)
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	var serveErr error
	select {
	case serveErr = <-served:
	case <-ctx.Done():
	}
	stop()
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	termDone := terminals.close()
	shutdownErr := server.Shutdown(shutdown)
	select {
	case <-termDone:
	case <-shutdown.Done():
		if shutdownErr == nil {
			shutdownErr = shutdown.Err()
		}
	}
	return errors.Join(serveErr, shutdownErr)
}

func newHandler(gate *access.Gate, root *os.Root, assets, terminal http.Handler) http.Handler {
	mux := http.NewServeMux()
	gate.Register(mux)
	files := http.NewServeMux()
	fsapi.New(root).Register(files)
	mux.Handle("/api/fs/", gate.Require(files))
	mux.Handle("GET /api/term", gate.RequireOrigin(gate.Require(terminal)))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		assets.ServeHTTP(w, r)
	})
	return gate.CheckRequest(mux)
}

// net/http does not wait for hijacked connections when shutting down.
type terminalRequests struct {
	mu     sync.Mutex
	active sync.WaitGroup
	closed bool
}

func (t *terminalRequests) track(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.mu.Lock()
		if t.closed {
			t.mu.Unlock()
			http.Error(w, "server shutting down", http.StatusServiceUnavailable)
			return
		}
		t.active.Add(1)
		t.mu.Unlock()
		defer t.active.Done()
		next.ServeHTTP(w, r)
	})
}

func (t *terminalRequests) close() <-chan struct{} {
	t.mu.Lock()
	t.closed = true
	t.mu.Unlock()
	done := make(chan struct{})
	go func() {
		t.active.Wait()
		close(done)
	}()
	return done
}

var dnsHost = regexp.MustCompile(`^[a-z0-9.-]+$`)

func publicOrigin(raw string) (*url.URL, error) {
	invalid := errors.New("-origin must be an HTTPS origin without credentials, a path, query or fragment")
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || (u.Path != "" && u.Path != "/") ||
		u.RawPath != "" || u.ForceQuery || u.RawQuery != "" || strings.Contains(raw, "#") {
		return nil, invalid
	}
	host := strings.ToLower(u.Hostname())
	if !dnsHost.MatchString(host) && net.ParseIP(host) == nil {
		return nil, invalid
	}
	port := u.Port()
	u.Host = bracketIPv6(host)
	if port != "" {
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 || strconv.Itoa(p) != port {
			return nil, invalid
		}
		if p != 443 {
			u.Host = net.JoinHostPort(host, port)
		}
	}
	u.Path = ""
	return u, nil
}

func bracketIPv6(host string) string {
	if strings.Contains(host, ":") {
		return "[" + host + "]"
	}
	return host
}

func loadPassword(path, root string, allowShort bool) (string, error) {
	if path == "" {
		var data [24]byte
		_, err := rand.Read(data[:])
		return hex.EncodeToString(data[:]), err
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	for _, candidate := range []string{abs, resolved} {
		if rel, err := filepath.Rel(root, candidate); err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return "", errors.New("-password-file must be outside the workspace")
		}
	}
	f, err := os.Open(resolved)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
		return "", errors.New("-password-file must be a regular file readable only by its owner")
	}
	data, err := io.ReadAll(io.LimitReader(f, 513))
	if err != nil {
		return "", err
	}
	password := strings.TrimSuffix(strings.TrimSuffix(string(data), "\n"), "\r")
	if len(data) > 512 || password == "" || strings.ContainsAny(password, "\r\n\x00") {
		return "", errors.New("-password-file must contain one nonempty password (up to 512 bytes)")
	}
	if !allowShort && len(password) < 16 {
		return "", errors.New("-password-file must contain a strong password (at least 16 bytes)")
	}
	return password, nil
}
