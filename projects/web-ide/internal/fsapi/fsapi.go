// Package fsapi serves the IDE's workspace file operations.
package fsapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	json "encoding/json/v2"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"syscall"
	"unicode/utf8"
)

const (
	maxTextBytes = 5 << 20
	maxPathBytes = 4095
	// A single input byte can take six JSON bytes (e.g. \u0001).
	maxBodyBytes   = 6*(maxTextBytes+maxPathBytes) + 1024
	maxEntries     = 4096
	saveTempPrefix = ".web-ide-save-"
)

var (
	errPath              = errors.New("invalid workspace path")
	errType              = errors.New("only regular files and directories are supported")
	errText              = errors.New("file must be UTF-8 text without NUL bytes")
	errTooLarge          = errors.New("text exceeds the 5 MiB limit")
	errTooMany           = errors.New("directory has too many entries")
	errConflict          = errors.New("file changed or was removed")
	errDestinationExists = errors.New("destination already exists")
)

// API serves requests relative to root. It does not own or close root.
// Use one API per workspace to serialize changes through the IDE.
type API struct {
	root     *os.Root
	mu       sync.RWMutex
	uploads  chan struct{}
	searches chan struct{}
}

func New(root *os.Root) *API {
	return &API{root: root, uploads: make(chan struct{}, 3), searches: make(chan struct{}, 3)}
}

func (a *API) Register(mux *http.ServeMux) {
	route := func(pattern, method string, handler http.HandlerFunc) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			if r.Method != method && !(method == http.MethodGet && r.Method == http.MethodHead) {
				w.Header().Set("Allow", method)
				if method == http.MethodGet {
					w.Header().Set("Allow", "GET, HEAD")
				}
				writeError(w, http.StatusMethodNotAllowed, "method not allowed")
				return
			}
			handler(w, r)
		})
	}
	route("/api/fs/list", http.MethodGet, a.list)
	route("/api/fs/search", http.MethodGet, a.search)
	route("/api/fs/read", http.MethodGet, a.read)
	route("/api/fs/write", http.MethodPut, a.write)
	route("/api/fs/media", http.MethodGet, a.media)
	route("/api/fs/upload", http.MethodPost, a.upload)
	route("/api/fs/move", http.MethodPost, a.move)
}

type entry struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Kind string `json:"kind"`
}

type listResponse struct {
	Entries []entry `json:"entries"`
}

type readResponse struct {
	Text     string `json:"text"`
	Revision string `json:"revision"`
}

type writeRequest struct {
	Path     *string `json:"path"`
	Text     *string `json:"text"`
	Revision *string `json:"revision"`
}

type writeResponse struct {
	Revision string `json:"revision"`
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.MarshalWrite(w, value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, struct {
		Error string `json:"error"`
	}{message})
}

func filesystemError(w http.ResponseWriter, err error, saving bool) {
	switch {
	case errors.Is(err, errDestinationExists):
		writeError(w, http.StatusConflict, errDestinationExists.Error())
	case errors.Is(err, errConflict), saving && errors.Is(err, fs.ErrNotExist):
		writeError(w, http.StatusConflict, errConflict.Error())
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		writeError(w, http.StatusRequestTimeout, "workspace operation canceled")
	case errors.Is(err, fs.ErrNotExist):
		writeError(w, http.StatusNotFound, "workspace path not found")
	case errors.Is(err, errPath), errors.Is(err, syscall.ENAMETOOLONG):
		writeError(w, http.StatusBadRequest, errPath.Error())
	case errors.Is(err, errText), errors.Is(err, errType), errors.Is(err, syscall.ENOTDIR):
		message := errType.Error()
		if errors.Is(err, errText) {
			message = errText.Error()
		}
		writeError(w, http.StatusUnsupportedMediaType, message)
	case errors.Is(err, errTooLarge), errors.Is(err, errTooMany):
		writeError(w, http.StatusRequestEntityTooLarge, err.Error())
	case errors.Is(err, fs.ErrPermission):
		writeError(w, http.StatusForbidden, "workspace access denied")
	default:
		writeError(w, http.StatusInternalServerError, "workspace operation failed")
	}
}

func validPath(name string) bool {
	if len(name) > maxPathBytes || name == "." || !fs.ValidPath(name) || strings.ContainsAny(name, "\\\x00") {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if strings.HasPrefix(part, uploadTempPrefix) {
			return false
		}
	}
	return true
}

func queryPath(r *http.Request, allowRoot bool) (string, error) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(query["path"]) > 1 {
		return "", errPath
	}
	name := query.Get("path")
	if !(allowRoot && name == "") && !validPath(name) {
		return "", errPath
	}
	return name, nil
}

// openDir pins each directory as it walks, refusing links at every component.
// These checks and the rechecks before rename are best effort against external
// changes; os.Root, not the checks, provides path confinement.
func (a *API) openDir(name string) (*os.Root, error) {
	dir, err := a.root.OpenRoot(".")
	if err != nil || name == "" {
		return dir, err
	}
	for part := range strings.SplitSeq(name, "/") {
		next, err := childDir(dir, part)
		_ = dir.Close()
		if err != nil {
			return nil, err
		}
		dir = next
	}
	return dir, nil
}

func childDir(dir *os.Root, name string) (*os.Root, error) {
	before, err := dir.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, errType
	}
	next, err := dir.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	after, err := next.Stat(".")
	if err == nil && !os.SameFile(before, after) {
		err = errConflict
	}
	if err != nil {
		_ = next.Close()
		return nil, err
	}
	return next, nil
}

func (a *API) list(w http.ResponseWriter, r *http.Request) {
	name, err := queryPath(r, true)
	if err != nil {
		filesystemError(w, err, false)
		return
	}
	a.mu.RLock()
	entries, err := a.listDir(name)
	a.mu.RUnlock()
	if err != nil {
		filesystemError(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, listResponse{entries})
}

func (a *API) listDir(name string) ([]entry, error) {
	dir, err := a.openDir(name)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	f, err := dir.Open(".")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	entries := make([]entry, 0)
	for {
		dirs, err := f.ReadDir(128)
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
		for _, d := range dirs {
			if strings.HasPrefix(d.Name(), uploadTempPrefix) {
				continue
			}
			if len(entries) == maxEntries {
				return nil, errTooMany
			}
			entryPath := path.Join(name, d.Name())
			kind := "unsupported"
			if validPath(entryPath) {
				switch {
				case d.IsDir():
					kind = "dir"
				case d.Type().IsRegular():
					kind = "file"
				}
			} else {
				// Do not expose a lossy spelling as an addressable path.
				entryPath = ""
			}
			entries = append(entries, entry{strings.ToValidUTF8(d.Name(), "\uFFFD"), entryPath, kind})
		}
		if errors.Is(err, io.EOF) {
			break
		}
	}
	slices.SortFunc(entries, func(a, b entry) int {
		if (a.Kind == "dir") != (b.Kind == "dir") {
			if a.Kind == "dir" {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Name, b.Name)
	})
	return entries, nil
}

func (a *API) read(w http.ResponseWriter, r *http.Request) {
	name, err := queryPath(r, false)
	if err != nil {
		filesystemError(w, err, false)
		return
	}
	a.mu.RLock()
	data, err := a.readText(name)
	a.mu.RUnlock()
	if err != nil {
		filesystemError(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, readResponse{string(data), revision(data)})
}

func split(name string) (dir, base string) {
	if i := strings.LastIndexByte(name, '/'); i >= 0 {
		return name[:i], name[i+1:]
	}
	return "", name
}

func (a *API) readText(name string) ([]byte, error) {
	parent, base := split(name)
	dir, err := a.openDir(parent)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	data, _, err := readRegular(dir, base)
	if err == nil && (!utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0) {
		err = errText
	}
	return data, err
}

func openRegular(dir *os.Root, name string) (*os.File, fs.FileInfo, error) {
	before, err := dir.Lstat(name)
	if err != nil {
		return nil, nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, nil, errType
	}
	// Refuse a substituted symlink and avoid blocking if a FIFO replaces the file.
	f, err := dir.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, nil, err
	}
	info, err := f.Stat()
	if err == nil && (!info.Mode().IsRegular() || !os.SameFile(before, info)) {
		err = errConflict
	}
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return f, info, nil
}

func readRegular(dir *os.Root, name string) ([]byte, fs.FileInfo, error) {
	f, info, err := openRegular(dir, name)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	if info.Size() > maxTextBytes {
		return nil, nil, errTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(f, maxTextBytes+1))
	if err == nil && len(data) > maxTextBytes {
		err = errTooLarge
	}
	return data, info, err
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func revision(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (a *API) write(w http.ResponseWriter, r *http.Request) {
	var body writeRequest
	if err := json.UnmarshalRead(http.MaxBytesReader(w, r.Body, maxBodyBytes), &body, json.RejectUnknownMembers(true)); err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			writeError(w, http.StatusRequestEntityTooLarge, "JSON request is too large")
		} else {
			writeError(w, http.StatusBadRequest, "invalid JSON request")
		}
		return
	}
	if body.Path == nil || body.Text == nil || body.Revision == nil {
		writeError(w, http.StatusBadRequest, "path, text and revision are required")
		return
	}
	if !validPath(*body.Path) {
		filesystemError(w, errPath, true)
		return
	}
	if value := *body.Revision; len(value) != sha256.Size*2 || strings.ContainsFunc(value, func(c rune) bool {
		return !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f')
	}) {
		writeError(w, http.StatusBadRequest, "invalid revision")
		return
	}
	if len(*body.Text) > maxTextBytes {
		filesystemError(w, errTooLarge, true)
		return
	}
	if strings.ContainsRune(*body.Text, 0) {
		filesystemError(w, errText, true)
		return
	}
	data := []byte(*body.Text)
	a.mu.Lock()
	err := a.save(r.Context(), *body.Path, data, *body.Revision)
	a.mu.Unlock()
	if err != nil {
		filesystemError(w, err, true)
		return
	}
	writeJSON(w, http.StatusOK, writeResponse{revision(data)})
}

func (a *API) save(ctx context.Context, name string, data []byte, want string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	parent, base := split(name)
	dir, err := a.openDir(parent)
	if errors.Is(err, errType) || errors.Is(err, syscall.ENOTDIR) {
		return errConflict
	}
	if err != nil {
		return err
	}
	defer dir.Close()
	current, original, err := readRegular(dir, base)
	if errors.Is(err, errTooLarge) || errors.Is(err, errType) {
		return errConflict
	}
	if err != nil {
		return err
	}
	if revision(current) != want {
		return errConflict
	}
	f, tmp, err := createTemp(dir, saveTempPrefix)
	if err != nil {
		return err
	}
	defer f.Close()
	defer func() {
		if tmp != "" && checkTemp(dir, tmp, f) == nil {
			_ = dir.Remove(tmp)
		}
	}()
	if _, err := f.Write(data); err != nil {
		return err
	}
	// Copy ordinary permissions only, not ownership or special metadata.
	if err := f.Chmod(original.Mode().Perm()); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	// Check both pathnames and the destination content before replacing it.
	// Rename is atomic, but not conditional; external edits can race the checks.
	if err := a.checkDestination(parent, dir, base, original, want); err != nil {
		return err
	}
	if err := checkTemp(dir, tmp, f); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := dir.Rename(tmp, base); err != nil {
		return err
	}
	tmp = ""
	return nil
}

// checkParent verifies that the workspace path still names the pinned directory.
func (a *API) checkParent(parent string, dir *os.Root) error {
	pinned, err := dir.Stat(".")
	if err != nil {
		return err
	}
	currentDir, err := a.openDir(parent)
	if errors.Is(err, errType) {
		return errConflict
	}
	if err != nil {
		return err
	}
	defer currentDir.Close()
	atPath, err := currentDir.Stat(".")
	if err != nil {
		return err
	}
	if !os.SameFile(pinned, atPath) {
		return errConflict
	}
	return nil
}

func (a *API) checkDestination(parent string, dir *os.Root, base string, original fs.FileInfo, want string) error {
	if err := a.checkParent(parent, dir); err != nil {
		return err
	}
	data, opened, err := readRegular(dir, base)
	if errors.Is(err, errType) || errors.Is(err, errTooLarge) {
		return errConflict
	}
	if err != nil {
		return err
	}
	if !os.SameFile(original, opened) || original.Mode() != opened.Mode() || revision(data) != want {
		return errConflict
	}
	latest, err := dir.Lstat(base)
	if err != nil {
		return err
	}
	if !latest.Mode().IsRegular() || !os.SameFile(opened, latest) || latest.Mode() != opened.Mode() ||
		latest.Size() != opened.Size() || !latest.ModTime().Equal(opened.ModTime()) {
		return errConflict
	}
	return nil
}

func checkTemp(dir *os.Root, name string, f *os.File) error {
	opened, err := f.Stat()
	if err != nil {
		return err
	}
	atPath, err := dir.Lstat(name)
	if err != nil {
		return err
	}
	if !atPath.Mode().IsRegular() || !os.SameFile(opened, atPath) {
		return errConflict
	}
	return nil
}

func createTemp(dir *os.Root, prefix string) (*os.File, string, error) {
	for range 10 {
		name := prefix + rand.Text()
		f, err := dir.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if !errors.Is(err, fs.ErrExist) {
			return f, name, err
		}
	}
	return nil, "", fs.ErrExist
}
