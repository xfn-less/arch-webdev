// Package terminal serves local PTY sessions for the authenticated Web IDE.
package terminal

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"github.com/creack/pty"
)

const (
	dataFrame   = 0x00
	resizeFrame = 0x01
	maxMessage  = 32 << 10
	maxSize     = 1000
	ioTimeout   = 5 * time.Second
	pingEvery   = 30 * time.Second
	exitDrain   = time.Second
	closeGrace  = 2 * time.Second
	killGrace   = 250 * time.Millisecond
)

var slots = make(chan struct{}, 8)

// API handles terminal upgrades. The caller must authenticate requests, verify
// the public origin, and cancel the request context on logout and shutdown.
type API struct {
	root  string
	shell string
}

// New configures a local shell whose initial working directory is root.
// The working directory is not a filesystem sandbox.
func New(root string, shell string) *API {
	return &API{root: root, shell: shell}
}

func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	size, err := initialSize(r.URL.RawQuery)
	if err != nil {
		http.Error(w, "invalid terminal dimensions", http.StatusBadRequest)
		return
	}
	ctx := r.Context()
	if ctx.Err() != nil {
		http.Error(w, "terminal unavailable", http.StatusServiceUnavailable)
		return
	}
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	default:
		http.Error(w, "terminal limit reached", http.StatusServiceUnavailable)
		return
	}

	transport := &upgradeWriter{ResponseWriter: w}
	ws, err := websocket.Accept(transport, r, nil)
	if err != nil {
		return // Accept writes the HTTP error itself.
	}
	defer ws.CloseNow()
	defer transport.conn.Close()
	stop := context.AfterFunc(ctx, func() { transport.conn.Close() })
	defer stop()
	closeSocket := func(code websocket.StatusCode, reason string) {
		// Bound the whole handshake, including discarding any frames the peer
		// sends while closing. Application cancellation cuts it short.
		if code != 0 && ctx.Err() == nil {
			transport.conn.SetDeadline(time.Now().Add(closeGrace))
			ws.Close(code, reason)
		} else {
			transport.conn.Close()
			ws.CloseNow()
		}
	}
	ws.SetReadLimit(maxMessage)
	if ctx.Err() != nil {
		return
	}

	cmd := exec.Command(a.shell)
	cmd.Dir = a.root
	cmd.Env = append(cmd.Environ(), "TERM=xterm-256color")
	master, err := pty.StartWithSize(cmd, &size)
	if err != nil {
		closeSocket(websocket.StatusInternalError, "could not start terminal")
		return
	}
	exited := childExited(cmd.Process.Pid)
	file, err := pollableMaster(master)
	if err != nil {
		stopChild(cmd, master.Close, exited)
		closeSocket(websocket.StatusInternalError, "could not configure terminal")
		return
	}
	master.Close()
	runSession(ctx, ws, cmd, &terminalPTY{File: file}, exited, closeSocket)
}

type upgradeWriter struct {
	http.ResponseWriter
	conn net.Conn
}

func (w *upgradeWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	w.conn = conn
	return conn, rw, err
}

func initialSize(query string) (pty.Winsize, error) {
	q, err := url.ParseQuery(query)
	if err != nil {
		return pty.Winsize{}, err
	}
	cols, err := dimension(q["cols"], 80)
	if err != nil {
		return pty.Winsize{}, err
	}
	rows, err := dimension(q["rows"], 24)
	return pty.Winsize{Cols: cols, Rows: rows}, err
}

func dimension(values []string, fallback uint16) (uint16, error) {
	if len(values) == 0 {
		return fallback, nil
	}
	if len(values) == 1 {
		n, err := strconv.ParseUint(values[0], 10, 16)
		if err == nil && n > 0 && n <= maxSize {
			return uint16(n), nil
		}
	}
	return 0, errors.New("invalid dimension")
}

// StartWithSize may have called Fd for its ioctl, putting the master in
// blocking mode. Register an explicitly nonblocking descriptor with Go's
// poller. NewFile preserves that mode even when Setsize later calls Fd.
func pollableMaster(master *os.File) (*os.File, error) {
	fd, _, errno := syscall.Syscall(syscall.SYS_FCNTL, master.Fd(), syscall.F_DUPFD_CLOEXEC, 0)
	if errno != 0 {
		return nil, errno
	}
	if err := syscall.SetNonblock(int(fd), true); err != nil {
		syscall.Close(int(fd))
		return nil, err
	}
	file := os.NewFile(fd, master.Name())
	if err := file.SetDeadline(time.Time{}); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

// Observe exit without reaping the child, reserving its PID until after we have
// signaled its process group. Linux waitid permits a nil siginfo pointer.
func childExited(pid int) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			const pPID = 1
			_, _, errno := syscall.Syscall6(syscall.SYS_WAITID, pPID, uintptr(pid), 0, syscall.WEXITED|syscall.WNOWAIT, 0, 0)
			if errno != syscall.EINTR {
				return
			}
		}
	}()
	return done
}

func stopChild(cmd *exec.Cmd, closeMaster func() error, exited <-chan struct{}) {
	// StartWithSize creates a session and process group led by the shell.
	// Closing the master also hangs up the controlling terminal.
	group := -cmd.Process.Pid
	err := syscall.Kill(group, syscall.SIGHUP)
	closeMaster()
	if err == nil {
		time.Sleep(killGrace)
	}
	syscall.Kill(group, syscall.SIGKILL)
	cmd.Process.Kill()
	<-exited
	cmd.Wait() // The sole reap, after the last operation using the group ID.
}

type outcome struct {
	code   websocket.StatusCode // zero means the transport is already unusable
	reason string
}

type input struct {
	data []byte
	size *pty.Winsize
}

// Setsize uses the raw FD, so serialize the ioctl with Close. Reads and
// writes use os.File directly and must remain interruptible by Close.
type terminalPTY struct {
	*os.File
	mu sync.Mutex
}

func (p *terminalPTY) resize(size *pty.Winsize) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return pty.Setsize(p.File, size)
}

func (p *terminalPTY) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.File.Close()
}

func runSession(ctx context.Context, ws *websocket.Conn, cmd *exec.Cmd, master *terminalPTY, exited <-chan struct{}, closeSocket func(websocket.StatusCode, string)) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	inputs := make(chan input, 8)
	ended := make(chan outcome, 4)
	var workers sync.WaitGroup
	start := func(work func() outcome) {
		workers.Go(func() { ended <- work() })
	}
	start(func() outcome { return readSocket(ctx, ws, inputs) })
	start(func() outcome { return writePTY(ctx, master, inputs) })
	start(func() outcome { return writeSocket(ctx, ws, master.File) })
	start(func() outcome { return heartbeat(ctx, ws) })

	var result outcome
	select {
	case <-ctx.Done():
	case result = <-ended:
	case <-exited:
		// Give the output pump a bounded chance to forward the final bytes.
		timer := time.NewTimer(exitDrain)
		select {
		case <-ctx.Done():
		case result = <-ended:
		case <-timer.C:
			result = outcome{websocket.StatusNormalClosure, "terminal exited"}
		}
		timer.Stop()
	}

	// Reap the shell before a potentially slow WebSocket close handshake.
	stopChild(cmd, master.Close, exited)
	closeSocket(result.code, result.reason)
	cancel()
	workers.Wait()
}

func readSocket(ctx context.Context, ws *websocket.Conn, inputs chan<- input) outcome {
	for {
		kind, message, err := ws.Read(ctx)
		if err != nil {
			return outcome{}
		}
		if kind != websocket.MessageBinary {
			return outcome{websocket.StatusUnsupportedData, "expected binary terminal message"}
		}
		if len(message) == 0 {
			return outcome{websocket.StatusPolicyViolation, "empty terminal message"}
		}
		var in input
		switch message[0] {
		case dataFrame:
			in.data = message[1:]
		case resizeFrame:
			size, ok := resizeSize(message[1:])
			if !ok {
				return outcome{websocket.StatusPolicyViolation, "invalid terminal resize"}
			}
			in.size = &size
		default:
			return outcome{websocket.StatusPolicyViolation, "unknown terminal message"}
		}
		// Never let a blocked PTY write stop us from reading close or pong.
		select {
		case inputs <- in:
		default:
			return outcome{websocket.StatusPolicyViolation, "terminal input backlog"}
		}
	}
}

func resizeSize(payload []byte) (pty.Winsize, bool) {
	var size struct {
		Cols uint16 `json:"cols"`
		Rows uint16 `json:"rows"`
	}
	if len(payload) > 256 || !json.Valid(payload) {
		return pty.Winsize{}, false
	}
	dec := json.NewDecoder(bytes.NewReader(payload))
	dec.DisallowUnknownFields()
	err := dec.Decode(&size)
	return pty.Winsize{Cols: size.Cols, Rows: size.Rows}, err == nil &&
		size.Cols > 0 && size.Cols <= maxSize && size.Rows > 0 && size.Rows <= maxSize
}

func writePTY(ctx context.Context, master *terminalPTY, inputs <-chan input) outcome {
	for {
		select {
		case <-ctx.Done():
			return outcome{}
		case in := <-inputs:
			var err error
			if in.size != nil {
				err = master.resize(in.size)
			} else if len(in.data) != 0 {
				master.SetWriteDeadline(time.Now().Add(ioTimeout))
				_, err = master.Write(in.data)
			}
			if err != nil {
				return outcome{websocket.StatusInternalError, "terminal input failed"}
			}
		}
	}
}

func writeSocket(ctx context.Context, ws *websocket.Conn, master *os.File) outcome {
	buf := make([]byte, 16<<10)
	buf[0] = dataFrame
	for {
		n, err := master.Read(buf[1:])
		if n > 0 {
			writeCtx, cancel := context.WithTimeout(ctx, ioTimeout)
			writeErr := ws.Write(writeCtx, websocket.MessageBinary, buf[:n+1])
			cancel()
			if writeErr != nil {
				return outcome{}
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, syscall.EIO) {
				return outcome{websocket.StatusNormalClosure, "terminal exited"}
			}
			return outcome{websocket.StatusInternalError, "terminal output failed"}
		}
	}
}

func heartbeat(ctx context.Context, ws *websocket.Conn) outcome {
	ticker := time.NewTicker(pingEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return outcome{}
		case <-ticker.C:
			pingCtx, cancel := context.WithTimeout(ctx, ioTimeout)
			err := ws.Ping(pingCtx)
			cancel()
			if err != nil {
				return outcome{}
			}
		}
	}
}
