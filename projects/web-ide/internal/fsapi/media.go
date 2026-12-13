package fsapi

import (
	"io"
	"net/http"
	"path"
	"strings"
)

// Do not use the OS MIME table or sniff workspace content for inline preview.
var mediaTypes = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
	".ico": "image/vnd.microsoft.icon", ".bmp": "image/bmp",
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
	".oga": "audio/ogg", ".m4a": "audio/mp4", ".flac": "audio/flac",
	".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
	".m4v": "video/mp4",
}

func (a *API) media(w http.ResponseWriter, r *http.Request) {
	name, err := queryPath(r, false)
	if err != nil {
		filesystemError(w, err, false)
		return
	}
	mediaType, ok := mediaTypes[strings.ToLower(path.Ext(name))]
	if !ok {
		writeError(w, http.StatusUnsupportedMediaType, "file type is not supported for media preview")
		return
	}
	parent, base := split(name)
	a.mu.RLock()
	dir, err := a.openDir(parent)
	if err != nil {
		a.mu.RUnlock()
		filesystemError(w, err, false)
		return
	}
	f, info, err := openRegular(dir, base)
	_ = dir.Close()
	a.mu.RUnlock()
	if err != nil {
		filesystemError(w, err, false)
		return
	}
	defer f.Close()
	if err := r.Context().Err(); err != nil {
		filesystemError(w, err, false)
		return
	}
	w.Header().Set("Content-Type", mediaType)
	http.ServeContent(w, r, base, info.ModTime(), struct {
		io.Reader
		io.Seeker
	}{contextReader{r.Context(), f}, f})
}
