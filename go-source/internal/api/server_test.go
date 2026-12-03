package api

import (
	"encoding/json"
	"io"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"diffstudy-go/internal/git"
	"diffstudy-go/internal/harness"
)

func TestFindWebDirFromRepoRoot(t *testing.T) {
	dir, ok := findWebDir("../..")
	if !ok {
		t.Fatalf("expected to find web dir from repo root")
	}
	if !strings.HasSuffix(dir, "web") {
		t.Fatalf("unexpected web dir path: %s", dir)
	}
}

func TestServeEmbeddedAssetFallback(t *testing.T) {
	req := httptest.NewRequest("GET", "/styles.css", nil)
	w := httptest.NewRecorder()

	serveWebAsset(w, req, false, "", "styles.css", "text/css")
	resp := w.Result()
	defer resp.Body.Close()

	if resp.StatusCode != 200 {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "text/css") {
		t.Fatalf("expected text/css content type, got %s", ct)
	}
	body, _ := io.ReadAll(resp.Body)
	if len(body) == 0 {
		t.Fatalf("expected non-empty asset body")
	}
}

func TestNormalizeBranchMode(t *testing.T) {
	if got := normalizeBranchMode("double"); got != git.BranchModeDouble {
		t.Fatalf("expected double mode, got %s", got)
	}
	if got := normalizeBranchMode(""); got != git.BranchModeTriple {
		t.Fatalf("expected triple mode default, got %s", got)
	}
}

func TestResolveBranchComparisonLocalBranches(t *testing.T) {
	g := git.NewGitExtractor("../../..")
	current, err := g.GetCurrentBranch()
	if err != nil {
		t.Fatalf("GetCurrentBranch() error = %v", err)
	}

	diffs, comparison, err := resolveBranchComparison(g, current, current, git.BranchModeTriple)
	if err != nil {
		t.Fatalf("resolveBranchComparison() error = %v", err)
	}
	if diffs == nil {
		t.Fatalf("expected diff slice")
	}
	if comparison["baseResolved"] == nil || comparison["targetResolved"] == nil {
		t.Fatalf("expected comparison metadata, got %+v", comparison)
	}
}

func TestGetDiffForRequestBranchPrecedence(t *testing.T) {
	g := git.NewGitExtractor("../../..")
	current, err := g.GetCurrentBranch()
	if err != nil {
		t.Fatalf("GetCurrentBranch() error = %v", err)
	}

	diffs, err := getDiffForRequest(g, diffRequestBody{
		BranchBase:   current,
		BranchTarget: current,
		BranchMode:   "double",
		Commit:       "deadbeef",
		Staged:       true,
	})
	if err != nil {
		t.Fatalf("getDiffForRequest() error = %v", err)
	}
	if diffs == nil {
		t.Fatalf("expected diff slice")
	}
}

func TestServeEmbeddedGuideAssets(t *testing.T) {
	cases := []struct {
		urlPath     string
		contentType string
	}{
		{"/guide/guide-data.js", "application/javascript"},
		{"/guide/guide.css", "text/css"},
		{"/guide/demo-fixture.json", "application/json"},
		{"/guide/visuals/01-architecture-isometric.svg", "image/svg+xml"},
		{"/guide/samples/study-guide-sample.html", "text/html"},
		{"/guide/demos/demo-browse-compare.webm", "video/webm"},
	}

	for _, tc := range cases {
		req := httptest.NewRequest("GET", tc.urlPath, nil)
		w := httptest.NewRecorder()
		serveGuideAsset(w, req, false, "")
		resp := w.Result()
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		if resp.StatusCode != 200 {
			t.Fatalf("GET %s: expected 200, got %d", tc.urlPath, resp.StatusCode)
		}
		if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, tc.contentType) {
			t.Fatalf("GET %s: expected Content-Type containing %q, got %q", tc.urlPath, tc.contentType, ct)
		}
		if len(body) == 0 {
			t.Fatalf("GET %s: expected non-empty embedded asset", tc.urlPath)
		}
	}
}

func TestServeGuideAssetBlocksTraversal(t *testing.T) {
	req := httptest.NewRequest("GET", "/guide/../app.js", nil)
	w := httptest.NewRecorder()
	serveGuideAsset(w, req, false, "")
	if w.Result().StatusCode != 403 {
		t.Fatalf("expected 403 for traversal path, got %d", w.Result().StatusCode)
	}
}


func TestMain(m *testing.M) {
	// Tests must never read or write the developer's real ~/.diffstudy.
	home, err := os.MkdirTemp("", "diffstudy-test-home-")
	if err != nil {
		panic(err)
	}
	os.Setenv("DIFFSTUDY_HOME", home)
	code := m.Run()
	os.RemoveAll(home)
	os.Exit(code)
}

func TestRejectsCrossOriginRequests(t *testing.T) {
	handler := NewHandler(Options{RepoPath: "../..", AllowedOrigins: []string{}, Harnesses: func(bool) []harness.Snapshot { return nil }})

	for _, origin := range []string{"https://evil.example", "http://rebind.evil.example:3000"} {
		req := httptest.NewRequest("POST", "/explain", strings.NewReader(`{}`))
		req.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 403 {
			t.Errorf("origin %s: expected 403, got %d", origin, w.Code)
		}
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Errorf("origin %s: must not get CORS headers, got %q", origin, got)
		}
	}

	req := httptest.NewRequest("GET", "/harnesses", nil)
	req.Header.Set("Origin", "http://localhost:3000")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != 200 || w.Header().Get("Access-Control-Allow-Origin") != "http://localhost:3000" {
		t.Errorf("loopback origin: code %d, CORS %q", w.Code, w.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestHarnessesRoutes(t *testing.T) {
	var calls []bool
	handler := NewHandler(Options{RepoPath: "../..", Harnesses: func(refresh bool) []harness.Snapshot {
		calls = append(calls, refresh)
		version := "0.172.0"
		return []harness.Snapshot{{ID: harness.Codex, DisplayName: "Codex", Installed: true, Version: &version, Status: harness.StatusReady}}
	}})

	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest("GET", "/harnesses", nil))
	var listed struct {
		Success bool `json:"success"`
		Data    struct {
			Harnesses []harness.Snapshot `json:"harnesses"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &listed); err != nil || !listed.Success || len(listed.Data.Harnesses) != 1 || listed.Data.Harnesses[0].ID != harness.Codex {
		t.Fatalf("GET /harnesses: %s (%v)", w.Body.String(), err)
	}

	w = httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest("GET", "/harnesses/refresh", nil))
	if w.Code != 405 {
		t.Errorf("GET /harnesses/refresh: expected 405, got %d", w.Code)
	}

	w = httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest("POST", "/harnesses/refresh", nil))
	if w.Code != 200 || len(calls) != 2 || calls[0] || !calls[1] {
		t.Errorf("POST /harnesses/refresh: code %d, calls %v", w.Code, calls)
	}
}
