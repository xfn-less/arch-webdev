package static

import (
	"embed"
	"fmt"
	"io/fs"
	"net/http"
	"strings"
)

// An absent dist directory does not prevent running Go unit tests on a fresh checkout.
// New serves only dist, and reports a missing build instead of serving a partial UI.
//
//go:embed *
var files embed.FS

func New() (http.Handler, error) {
	dist, err := fs.Sub(files, "dist")
	if err != nil {
		return nil, err
	}
	for _, name := range []string{"index.html", "assets/app.js", "assets/app.css"} {
		if _, err := fs.Stat(dist, name); err != nil {
			return nil, fmt.Errorf("missing frontend bundle (%s): run npm ci --prefix web && npm run build --prefix web, then rebuild Go", name)
		}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		if name == "" {
			name = "index.html"
		} else if !strings.HasPrefix(name, "assets/") {
			http.NotFound(w, r)
			return
		}
		if info, err := fs.Stat(dist, name); err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
		http.ServeFileFS(w, r, dist, name)
	}), nil
}
