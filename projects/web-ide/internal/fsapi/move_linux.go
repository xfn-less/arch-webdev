package fsapi

import (
	"context"
	json "encoding/json/v2"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path"

	"golang.org/x/sys/unix"
)

// Two paths at six JSON bytes per input byte, plus field names and whitespace.
const maxMoveBodyBytes = 6*2*maxPathBytes + 1024

type moveRequest struct {
	Path      *string `json:"path"`
	Directory *string `json:"directory"`
}

func (a *API) move(w http.ResponseWriter, r *http.Request) {
	var body moveRequest
	if err := json.UnmarshalRead(http.MaxBytesReader(w, r.Body, maxMoveBodyBytes), &body, json.RejectUnknownMembers(true)); err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			writeError(w, http.StatusRequestEntityTooLarge, "JSON request is too large")
		} else {
			writeError(w, http.StatusBadRequest, "invalid JSON request")
		}
		return
	}
	if body.Path == nil || body.Directory == nil {
		writeError(w, http.StatusBadRequest, "path and directory are required")
		return
	}
	if !validPath(*body.Path) || (*body.Directory != "" && !validPath(*body.Directory)) {
		filesystemError(w, errPath, false)
		return
	}
	parent, base := split(*body.Path)
	if !validPath(path.Join(*body.Directory, base)) {
		filesystemError(w, errPath, false)
		return
	}

	a.mu.Lock()
	err := a.moveFile(r.Context(), parent, *body.Directory, base)
	a.mu.Unlock()
	switch {
	case err == nil:
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, unix.EXDEV):
		writeError(w, http.StatusConflict, "cannot move file across filesystems")
	case errors.Is(err, unix.ENOSYS), errors.Is(err, unix.EOPNOTSUPP), errors.Is(err, unix.EINVAL):
		writeError(w, http.StatusNotImplemented, "atomic no-overwrite move is not supported here")
	default:
		filesystemError(w, err, false)
	}
}

// moveFile is called under the workspace write lock. The directory FDs pin
// the rename endpoints. The source-name and parent rechecks detect changes on
// a best-effort basis: Linux cannot condition the rename on the source inode.
func (a *API) moveFile(ctx context.Context, parent, directory, base string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	src, err := a.openDir(parent)
	if err != nil {
		return err
	}
	defer src.Close()
	original, err := src.Lstat(base)
	if err != nil {
		return err
	}
	if !original.Mode().IsRegular() {
		return errType
	}
	if parent == directory {
		if err := a.checkParent(parent, src); err != nil {
			return err
		}
		if err := checkMoveSource(src, base, original); err != nil {
			return err
		}
		return ctx.Err()
	}
	dst, err := a.openDir(directory)
	if err != nil {
		return err
	}
	defer dst.Close()
	from, err := src.Open(".")
	if err != nil {
		return err
	}
	defer from.Close()
	to, err := dst.Open(".")
	if err != nil {
		return err
	}
	defer to.Close()
	if err := a.checkParent(parent, src); err != nil {
		return err
	}
	if err := a.checkParent(directory, dst); err != nil {
		return err
	}
	if err := checkMoveSource(src, base, original); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := unix.Renameat2(int(from.Fd()), base, int(to.Fd()), base, unix.RENAME_NOREPLACE); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return errDestinationExists
		}
		return err
	}
	return nil
}

func checkMoveSource(src *os.Root, base string, original fs.FileInfo) error {
	latest, err := src.Lstat(base)
	if err != nil {
		return err
	}
	if !latest.Mode().IsRegular() || !os.SameFile(original, latest) {
		return errConflict
	}
	return nil
}
