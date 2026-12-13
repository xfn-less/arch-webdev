package fsapi

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"time"
)

const (
	maxUploadBytes = 100 << 20
	// Reserved and hidden across the file API: a staged file is incomplete
	// while upload is streaming without the workspace lock.
	uploadTempPrefix = ".web-ide-upload-"
)

func (a *API) upload(w http.ResponseWriter, r *http.Request) {
	name, err := queryPath(r, false)
	if err != nil {
		filesystemError(w, err, false)
		return
	}
	if r.ContentLength > maxUploadBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "upload exceeds the 100 MiB limit")
		return
	}
	select {
	case a.uploads <- struct{}{}:
		defer func() { <-a.uploads }()
	default:
		w.Header().Set("Retry-After", "3")
		writeError(w, http.StatusTooManyRequests, "too many uploads in progress, retry shortly")
		return
	}
	// Leave the server's shorter deadlines in place for all other routes.
	now := time.Now()
	controller := http.NewResponseController(w)
	_ = controller.SetReadDeadline(now.Add(2 * time.Minute))
	_ = controller.SetWriteDeadline(now.Add(2*time.Minute + 5*time.Second))
	parent, base := split(name)
	body := http.MaxBytesReader(w, r.Body, maxUploadBytes)
	err = a.uploadFile(r.Context(), parent, base, body)
	var limit *http.MaxBytesError
	switch {
	case err == nil:
		w.WriteHeader(http.StatusCreated)
	case errors.As(err, &limit):
		writeError(w, http.StatusRequestEntityTooLarge, "upload exceeds the 100 MiB limit")
	case errors.Is(err, io.ErrUnexpectedEOF):
		writeError(w, http.StatusBadRequest, "incomplete upload body")
	default:
		filesystemError(w, err, false)
	}
}

func (a *API) uploadFile(ctx context.Context, parent, base string, body io.Reader) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	dir, err := a.openDir(parent)
	if err != nil {
		return err
	}
	defer dir.Close()
	// Fail early for an occupied destination. Link enforces this again at commit.
	if _, err := dir.Lstat(base); err == nil {
		return errDestinationExists
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	f, tmp, err := createTemp(dir, uploadTempPrefix)
	if err != nil {
		return err
	}
	defer f.Close()
	defer func() {
		if checkTemp(dir, tmp, f) == nil {
			_ = dir.Remove(tmp)
		}
	}()
	if _, err := io.Copy(f, contextReader{ctx, body}); err != nil {
		if canceled := ctx.Err(); canceled != nil {
			return canceled
		}
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	return a.publishUpload(ctx, parent, dir, tmp, base, f)
}

func (a *API) publishUpload(ctx context.Context, parent string, dir *os.Root, tmp, base string, f *os.File) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if err := a.checkParent(parent, dir); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return errConflict
		}
		return err
	}
	if err := checkTemp(dir, tmp, f); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := dir.Link(tmp, base); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return errDestinationExists
		}
		return err
	}
	return nil
}
