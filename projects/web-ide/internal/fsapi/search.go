package fsapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	searchMaxMatches = 120
	searchMaxVisited = 20_000
	searchMaxDepth   = 32
	searchTimeout    = 500 * time.Millisecond
)

type searchResponse struct {
	Entries []entry `json:"entries"`
	Limited bool    `json:"limited"`
}

func (a *API) search(w http.ResponseWriter, r *http.Request) {
	params, err := url.ParseQuery(r.URL.RawQuery)
	q, hidden := strings.TrimSpace(params.Get("q")), params["hidden"]
	n := utf8.RuneCountInString(q)
	if err != nil || len(params["q"]) != 1 || len(params) != 1+len(hidden) ||
		len(hidden) > 1 || (len(hidden) == 1 && hidden[0] != "1") ||
		!utf8.ValidString(q) || n < 2 || n > 128 {
		writeError(w, http.StatusBadRequest, "invalid search query")
		return
	}
	if err := r.Context().Err(); err != nil {
		filesystemError(w, err, false)
		return
	}
	select {
	case a.searches <- struct{}{}:
		defer func() { <-a.searches }()
	default:
		writeError(w, http.StatusServiceUnavailable, "workspace search is busy")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), searchTimeout)
	defer cancel()
	result, err := a.searchFiles(ctx, q, len(hidden) == 1)
	if canceled := r.Context().Err(); canceled != nil {
		err = canceled
	}
	if err != nil {
		filesystemError(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

// Fold each rune to the lowest rune in its Unicode simple case-fold orbit.
// This handles cases like the two lowercase forms of Greek sigma.
func foldSearchName(s string) string {
	return strings.Map(func(r rune) rune {
		lowest := r
		for c := unicode.SimpleFold(r); c != r; c = unicode.SimpleFold(c) {
			lowest = min(lowest, c)
		}
		return lowest
	}, s)
}

type fileSearch struct {
	ctx     context.Context
	query   string
	hidden  bool
	visited int
	halted  bool
	result  searchResponse
}

func (a *API) searchFiles(ctx context.Context, q string, hidden bool) (searchResponse, error) {
	s := fileSearch{
		ctx: ctx, query: foldSearchName(q), hidden: hidden,
		result: searchResponse{Entries: make([]entry, 0)},
	}
	if !s.stopped() {
		dir, err := a.openDir("")
		if err != nil {
			return s.result, err
		}
		defer dir.Close()
		if err := s.walk(dir, "", 0); err != nil {
			return s.result, err
		}
	}
	slices.SortFunc(s.result.Entries, func(a, b entry) int { return strings.Compare(a.Path, b.Path) })
	return s.result, nil
}

func (s *fileSearch) stopped() bool {
	if s.ctx.Err() != nil {
		s.result.Limited = true
		s.halted = true
	}
	return s.halted
}

// Keep one small batch per active directory. Check cancellation between
// filesystem calls; the calls themselves cannot be interrupted by a context.
func (s *fileSearch) walk(dir *os.Root, prefix string, depth int) error {
	if s.stopped() {
		return nil
	}
	f, err := dir.Open(".")
	if err != nil {
		return err
	}
	defer f.Close()
	for !s.stopped() {
		// Unlike ReadDir, Readdirnames doesn't silently drop entries that
		// disappear during enumeration. Classify them with rooted Lstat.
		batch, err := f.Readdirnames(min(128, searchMaxVisited-s.visited+1))
		for _, name := range batch {
			if s.stopped() {
				return nil
			}
			if s.visited == searchMaxVisited {
				s.result.Limited, s.halted = true, true
				return nil
			}
			s.visited++
			if strings.HasPrefix(name, saveTempPrefix) || (!s.hidden && strings.HasPrefix(name, ".")) {
				continue
			}
			p := path.Join(prefix, name)
			if !validPath(p) {
				continue
			}
			info, err := dir.Lstat(name)
			if err != nil {
				s.result.Limited = true
				continue
			}
			if info.IsDir() {
				if depth == searchMaxDepth {
					s.result.Limited = true
					continue
				}
				child, err := childDir(dir, name)
				if err != nil {
					s.result.Limited = true
					continue
				}
				start := len(s.result.Entries)
				opened, statErr := child.Stat(".")
				if statErr == nil && os.SameFile(info, opened) {
					err = s.walk(child, p, depth+1)
					// A pinned directory can be moved by an external process.
					// Discard its results if it is no longer at this path.
					current, statErr := dir.Lstat(name)
					if statErr != nil || !os.SameFile(info, current) {
						s.result.Entries = s.result.Entries[:start]
						s.result.Limited = true
					}
				} else {
					s.result.Limited = true
				}
				_ = child.Close()
				if err != nil {
					s.result.Limited = true
				}
			} else if info.Mode().IsRegular() && strings.Contains(foldSearchName(name), s.query) {
				if len(s.result.Entries) == searchMaxMatches {
					s.result.Limited, s.halted = true, true
					return nil
				}
				s.result.Entries = append(s.result.Entries, entry{name, p, "file"})
			}
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
	}
	return nil
}
