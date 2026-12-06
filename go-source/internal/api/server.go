// Package api serves the Web UI and the REST API, with the same contract as
// src/api/server.ts (see docs/specs/api.md): every JSON response is
// `{ success, data }`, and failures carry `error`, `hint` and `code`.
package api

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/git"
	"diffstudy-go/internal/harness"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/llm"
	"diffstudy-go/internal/netguard"
	"diffstudy-go/internal/skills"
	"diffstudy-go/internal/update"
	webassets "diffstudy-go/web"
)

// Options configures NewHandler.
type Options struct {
	// RepoPath is the default repository; callers may pick another one under
	// it or under AllowedRepoRoots with `repo`.
	RepoPath string
	// AllowedOrigins are browser origins permitted on top of loopback ones.
	// Defaults to $DIFFSTUDY_ALLOWED_ORIGINS; ["*"] disables the check.
	AllowedOrigins []string
	// AllowedRepoRoots: nil reads $DIFFSTUDY_ALLOWED_REPO_ROOTS.
	AllowedRepoRoots []string
	// Harnesses supplies /harnesses snapshots. Defaults to the cached harness registry.
	Harnesses func(refresh bool) []harness.Snapshot
	// Config is the configuration source. Defaults to config.LoadConfig.
	Config func() config.Config
	// LLM is the model client for a configuration. Defaults to llm.NewClient.
	LLM func(cfg config.Config) skills.ChatCapable
	// Web is the Web UI file tree. Defaults to the embedded copy of src/web,
	// or $DIFFSTUDY_WEB_DIR when set.
	Web fs.FS
	// Version is reported by /status.
	Version string
	// Hostname is the address served on. Defaults to $DIFFSTUDY_HOST, then
	// loopback. Only a loopback server can change settings.
	Hostname string
	// Models supplies /models. Defaults to asking the provider's CLI.
	Models func(provider config.LLMProvider) harness.ModelList
}

func defaultHarnessSource(refresh bool) []harness.Snapshot {
	if refresh {
		return harness.GetSnapshots(harness.GetOptions{Refresh: true})
	}
	return harness.GetSnapshots(harness.GetOptions{StaleWhileRevalidate: true})
}

// DefaultPort is the web UI and REST API port. It stays clear of 3000 and its
// neighbours, which dev servers claim, because a taken port makes the server
// step up through the next ones.
const DefaultPort = 3433

// StartAPIServer serves the web UI and REST API, on loopback unless
// $DIFFSTUDY_HOST says otherwise.
func StartAPIServer(port int, repoPath string) error {
	return StartAPIServerWith(port, repoPath, nil)
}

// StartAPIServerWith is StartAPIServer with a callback for the URL it serves on.
func StartAPIServerWith(port int, repoPath string, onReady func(url string)) error {
	if port == 0 {
		port = DefaultPort
	}
	host := netguard.ResolveBindHost("")
	cfg := config.LoadConfig()
	// On loopback the AI settings dialog can replace an unknown or removed provider.
	if cfg.Err != nil && !netguard.IsLoopbackHostname(host) {
		return cfg.Err
	}
	if err := netguard.AssertHarnessNotExposed(host, string(cfg.Provider), cfg.UseCLI); err != nil {
		return err
	}
	handler := NewHandler(Options{RepoPath: repoPath, Hostname: host})
	// Warm the harness cache so the web UI's provider panel opens instantly.
	go defaultHarnessSource(false)

	var listener net.Listener
	current := port
	for attempt := 0; attempt < 10; attempt++ {
		l, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(current)))
		if err == nil {
			listener = l
			break
		}
		if !strings.Contains(err.Error(), "address already in use") {
			return err
		}
		fmt.Printf("Port %d is in use, trying %d...\n", current, current+1)
		current++
	}
	if listener == nil {
		return fmt.Errorf("Could not find an open port after 10 attempts.")
	}

	display := browserHost(host)
	base := "http://" + net.JoinHostPort(display, strconv.Itoa(current))
	fmt.Printf("\n🔍 DiffStudy Web UI running at %s\n", base)
	fmt.Printf("   API available at %s/status\n\n", base)
	if onReady != nil {
		onReady(base)
	}
	return http.Serve(listener, handler)
}

// browserHost is the name a browser on this machine can open for a bind host:
// loopback and wildcard addresses become localhost.
func browserHost(host string) string {
	switch host {
	case netguard.DefaultBindHost, "0.0.0.0", "::", "":
		return "localhost"
	}
	return host
}

// httpError is a failure with an HTTP status, shown to the user as is.
type httpError struct {
	status  int
	message string
	hint    string
	code    string
}

func (e *httpError) Error() string { return e.message }

type body = map[string]any

type targetContext struct {
	git     *git.GitExtractor
	repoDir string
	// repoArg is set when the caller chose the repository, so printed commands carry `-C`.
	repoArg string
	target  git.DiffTarget
}

type briefRequest struct {
	// skill is a skill id, command or label, or `check`.
	skill   string
	focus   string
	format  string
	theme   string
	include []string
}

type routePayload struct {
	Kind    string  `json:"kind"`
	SkillID string  `json:"skillId,omitempty"`
	Label   string  `json:"label"`
	Matched *string `json:"matched"`
}

type modelRequest struct {
	context   targetContext
	config    config.Config
	available bool
	diffs     []git.ParsedDiff
}

type artifactRef struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	URL   string `json:"url"`
	Label string `json:"label"`
}

const maxRememberedArtifacts = 200

// savedArtifacts remembers the library path per distinct result, so a cache
// hit does not save a duplicate. Oldest entries are dropped first.
type savedArtifacts struct {
	mu    sync.Mutex
	order []string
	paths map[string]string
}

func (s *savedArtifacts) get(key string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.paths[key]
	return p, ok
}

func (s *savedArtifacts) set(key, value string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.paths[key]; !ok {
		s.order = append(s.order, key)
	}
	s.paths[key] = value
	for len(s.order) > maxRememberedArtifacts {
		delete(s.paths, s.order[0])
		s.order = s.order[1:]
	}
}

func (s *savedArtifacts) find(match func(key, path string) bool) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, key := range s.order {
		if match(key, s.paths[key]) {
			return s.paths[key], true
		}
	}
	return "", false
}

type scopedModelClient struct {
	skills.ChatCapable
	config config.Config
}

func (c scopedModelClient) CacheIdentity() string { return config.ModelCacheIdentity(c.config) }

type server struct {
	repoPath         string
	allowedRepoRoots []string
	harnesses        func(refresh bool) []harness.Snapshot
	config           func() config.Config
	llm              func(cfg config.Config) skills.ChatCapable
	web              fs.FS
	version          string
	formatter        *git.DiffFormatter
	plainCache       *skills.ResultCache[skills.SkillRunResult]
	saved            *savedArtifacts
	models           func(provider config.LLMProvider) harness.ModelList
	modelLists       *modelListCache
	// settingsEditable: a server others can reach must not switch itself to a
	// personal subscription CLI (see netguard.AssertHarnessNotExposed).
	settingsEditable bool
}

func defaultWebFS() fs.FS {
	if dir := strings.TrimSpace(os.Getenv("DIFFSTUDY_WEB_DIR")); dir != "" {
		if _, err := os.Stat(filepath.Join(dir, "index.html")); err == nil {
			return os.DirFS(dir)
		}
	}
	return webassets.Assets
}

// loadConfig is the current configuration, or the error for a removed or unknown provider.
func (s *server) loadConfig() (config.Config, error) {
	cfg := s.config()
	return cfg, cfg.Err
}

// NewHandler builds the web UI and REST API routes.
func NewHandler(opts Options) http.Handler {
	repoPath := opts.RepoPath
	if repoPath == "" {
		repoPath = "."
	}
	allowedOrigins := opts.AllowedOrigins
	if allowedOrigins == nil {
		allowedOrigins = netguard.DefaultAllowedOrigins()
	}
	s := &server{
		repoPath:         repoPath,
		allowedRepoRoots: opts.AllowedRepoRoots,
		harnesses:        opts.Harnesses,
		config:           opts.Config,
		llm:              opts.LLM,
		web:              opts.Web,
		version:          opts.Version,
		formatter:        git.NewDiffFormatter(),
		plainCache:       skills.NewResultCache[skills.SkillRunResult](50),
		saved:            &savedArtifacts{paths: map[string]string{}},
		models:           opts.Models,
		modelLists:       &modelListCache{entries: map[config.LLMProvider]*modelListEntry{}},
		settingsEditable: netguard.IsLoopbackHostname(netguard.ResolveBindHost(opts.Hostname)),
	}
	if s.models == nil {
		s.models = func(provider config.LLMProvider) harness.ModelList {
			// API keys saved only in the config file reach the environment through LoadConfig.
			config.LoadConfig()
			return harness.ListModels(provider, harness.ProbeDeps{})
		}
	}
	if s.harnesses == nil {
		s.harnesses = defaultHarnessSource
	}
	if s.config == nil {
		s.config = config.LoadConfig
	}
	createLLM := s.llm
	if createLLM == nil {
		createLLM = func(cfg config.Config) skills.ChatCapable { return llm.NewClient(cfg) }
	}
	s.llm = func(cfg config.Config) skills.ChatCapable {
		return scopedModelClient{ChatCapable: createLLM(cfg), config: cfg}
	}
	if s.web == nil {
		s.web = defaultWebFS()
	}
	if s.version == "" {
		s.version = update.GetCurrentVersion()
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.serveIndex)
	mux.HandleFunc("GET /guide", s.serveIndex)
	mux.HandleFunc("GET /guide/", s.serveGuide)
	mux.HandleFunc("GET /docs", func(w http.ResponseWriter, r *http.Request) {
		s.serveEmbeddedAsset(w, "docs/guide.html", "text/html; charset=utf-8")
	})
	mux.HandleFunc("GET /docs/", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/docs", http.StatusMovedPermanently)
	})
	mux.HandleFunc("GET /assets/guide.css", func(w http.ResponseWriter, r *http.Request) {
		s.serveEmbeddedAsset(w, "docs/guide.css", "text/css; charset=utf-8")
	})
	mux.HandleFunc("GET /assets/guide.js", func(w http.ResponseWriter, r *http.Request) {
		s.serveEmbeddedAsset(w, "docs/guide.js", "text/javascript; charset=utf-8")
	})
	mux.HandleFunc("GET /status", s.status)
	mux.HandleFunc("GET /folders", s.folders)
	mux.HandleFunc("GET /settings", s.getSettings)
	mux.HandleFunc("POST /settings", s.saveSettings)
	mux.HandleFunc("GET /models", s.listModels)
	mux.HandleFunc("GET /harnesses", func(w http.ResponseWriter, r *http.Request) { s.harnessResponse(w, false) })
	mux.HandleFunc("POST /harnesses/refresh", func(w http.ResponseWriter, r *http.Request) { s.harnessResponse(w, true) })
	mux.HandleFunc("GET /diff", s.diff)
	mux.HandleFunc("GET /history", s.history)
	mux.HandleFunc("GET /branches", s.branches)
	mux.HandleFunc("POST /branches/switch", s.switchBranch)
	mux.HandleFunc("GET /skills", s.listSkills)
	mux.HandleFunc("GET /skills/suggest", s.suggest)
	mux.HandleFunc("GET /skills/cached", s.cached)
	mux.HandleFunc("GET /skills/{id}", s.skill)
	mux.HandleFunc("POST /brief", s.brief)
	mux.HandleFunc("POST /explain", s.explain)
	mux.HandleFunc("POST /run", s.run)
	mux.HandleFunc("POST /check", s.check)
	mux.HandleFunc("POST /review", s.review)
	mux.HandleFunc("POST /summary", s.summary)
	mux.HandleFunc("POST /ask", s.ask)
	mux.HandleFunc("GET /artifacts", s.artifacts)
	mux.HandleFunc("GET /artifacts/{name}/meta", s.artifactMeta)
	mux.HandleFunc("GET /artifacts/{name}", s.artifact)
	// Web UI assets (`/app.js`, `/styles.css`, `/js/...`).
	mux.HandleFunc("GET /", s.serveAsset)

	// This server reads local repositories, can switch branches, and can spend the
	// operator's LLM plan, so a page the user merely visits must not drive it.
	// Browsers always send Origin cross-origin, so rejecting non-loopback origins
	// blocks both plain CSRF and DNS rebinding while leaving CLI clients unaffected.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if !netguard.IsOriginAllowed(origin, allowedOrigins) {
			writeJSON(w, http.StatusForbidden, map[string]any{"success": false, "error": fmt.Sprintf("Forbidden: origin '%s' is not allowed", origin)})
			return
		}
		if origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Add("Vary", "Origin")
		}
		if r.Method == http.MethodOptions {
			// Reflect what the preflight asks for, as the TypeScript server's cors() does.
			allowHeaders := r.Header.Get("Access-Control-Request-Headers")
			if allowHeaders == "" {
				allowHeaders = "Content-Type"
			}
			w.Header().Add("Vary", "Access-Control-Request-Headers")
			w.Header().Set("Access-Control-Allow-Headers", allowHeaders)
			w.Header().Set("Access-Control-Allow-Methods", "GET,HEAD,PUT,POST,DELETE,PATCH")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// ---------------------------------------------------------------------------
// Helpers

func writeJSON(w http.ResponseWriter, status int, payload any) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(payload); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
}

func ok(w http.ResponseWriter, data any) {
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "data": data})
}

func fail(w http.ResponseWriter, status int, message, hint, code string) {
	payload := map[string]any{"success": false, "error": message}
	if hint != "" {
		payload["hint"] = hint
	}
	if code != "" {
		payload["code"] = code
	}
	writeJSON(w, status, payload)
}

func str(value any) string {
	s, _ := value.(string)
	return strings.TrimSpace(s)
}

func firstLine(message string) string {
	for _, line := range strings.Split(message, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			return line
		}
	}
	return "Unknown error"
}

func (s *server) failure(w http.ResponseWriter, err error, target *git.DiffTarget, repo string) {
	var he *httpError
	if errors.As(err, &he) {
		fail(w, he.status, he.message, he.hint, he.code)
		return
	}
	message := err.Error()
	var de *git.DiffStudyError
	if errors.As(err, &de) && de.Code == "repo-not-allowed" || strings.HasPrefix(message, "Repository path is not allowed") {
		fail(w, http.StatusForbidden, firstLine(message), "", "repo-not-allowed")
		return
	}
	if strings.HasPrefix(message, "Unknown skill") {
		fail(w, http.StatusBadRequest, firstLine(message), "", "unknown-skill")
		return
	}
	userErr := git.ToUserError(err, git.ErrorContext{Target: target, Repo: repo, Surface: git.SurfaceWeb})
	if errors.As(userErr, &de) {
		status := http.StatusBadRequest
		if de.Code == "ref-not-found" {
			status = http.StatusNotFound
		}
		fail(w, status, de.Message, de.Hint, de.Code)
		return
	}
	fail(w, http.StatusInternalServerError, firstLine(userErr.Error()), "", "")
}

func readBody(r *http.Request) body {
	data, err := io.ReadAll(io.LimitReader(r.Body, 8<<20))
	if err != nil {
		return body{}
	}
	var parsed any
	if json.Unmarshal(data, &parsed) != nil {
		return body{}
	}
	if object, ok := parsed.(map[string]any); ok {
		return object
	}
	return body{}
}

func queryBody(r *http.Request) body {
	out := body{}
	for key, values := range r.URL.Query() {
		if len(values) > 0 {
			out[key] = values[0]
		}
	}
	return out
}

func (s *server) resolveRepo(input string) (string, error) {
	return git.ResolveAllowedRepoDir(input, s.repoPath, s.allowedRepoRoots)
}

func (s *server) resolveTargetContext(input body) (targetContext, error) {
	repoParam := str(input["repo"])
	repoDir, err := s.resolveRepo(repoParam)
	if err != nil {
		return targetContext{}, err
	}
	target, err := git.ParseTarget(git.TargetInputFrom(input), git.SurfaceWeb)
	if err != nil {
		return targetContext{}, err
	}
	ctx := targetContext{git: git.NewGitExtractor(repoDir), repoDir: repoDir, target: target}
	if repoParam != "" {
		ctx.repoArg = repoDir
	}
	return ctx, nil
}

func parseFormat(value any) string {
	if v := str(value); v == "html" || v == "markdown" {
		return v
	}
	return ""
}

func parseTheme(value any) string {
	if v := str(value); v == "light" || v == "dark" {
		return v
	}
	return ""
}

// parseInclude reads Check's forced audits from ids, commands or labels.
func parseInclude(value any) []string {
	list, _ := value.([]any)
	out := []string{}
	for _, item := range list {
		text, isString := item.(string)
		if !isString {
			continue
		}
		if entry := skills.ResolveSkill(text); entry != nil {
			text = entry.ID
		}
		out = append(out, text)
	}
	return out
}

func sanitizeHistory(raw any) []llm.ChatMessage {
	list, _ := raw.([]any)
	out := []llm.ChatMessage{}
	for _, item := range list {
		entry, isObject := item.(map[string]any)
		if !isObject {
			continue
		}
		role, _ := entry["role"].(string)
		content, isString := entry["content"].(string)
		if (role == "user" || role == "assistant") && isString {
			out = append(out, llm.ChatMessage{Role: role, Content: content})
		}
	}
	if len(out) > 40 {
		out = out[len(out)-40:]
	}
	return out
}

func diffStats(diffs []git.ParsedDiff) map[string]int {
	additions, deletions := 0, 0
	for _, d := range diffs {
		additions += d.Additions
		deletions += d.Deletions
	}
	return map[string]int{"files": len(diffs), "additions": additions, "deletions": deletions}
}

func nonNilDiffs(diffs []git.ParsedDiff) []git.ParsedDiff {
	if diffs == nil {
		return []git.ParsedDiff{}
	}
	for i := range diffs {
		if diffs[i].Hunks == nil {
			diffs[i].Hunks = []git.ParsedHunk{}
		}
	}
	return diffs
}

func commitSubjectFor(ctx targetContext) string {
	if ctx.target.Kind != git.TargetCommit || ctx.target.Compare != "" {
		return ""
	}
	return ctx.git.GetCommitSubject(ctx.target.Commit)
}

func followUpOf(entry skills.SkillEntry) map[string]any {
	return map[string]any{"id": entry.ID, "label": entry.Label, "icon": entry.Icon, "name": entry.Name, "summary": entry.Summary}
}

func artifactURL(name string) string {
	return "/artifacts/" + strings.ReplaceAll(urlPathEscape(name), "+", "%2B")
}

func urlPathEscape(name string) string {
	var b strings.Builder
	for _, c := range []byte(name) {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

type serializedArtifact struct {
	skills.ArtifactEntry
	ModifiedAt string `json:"modifiedAt"`
	URL        string `json:"url"`
}

func serializeArtifact(entry skills.ArtifactEntry) serializedArtifact {
	return serializedArtifact{ArtifactEntry: entry, ModifiedAt: skills.ISOTime(entry.ModifiedAt), URL: artifactURL(entry.Name)}
}

func artifactInfo(p, skillID string) *artifactRef {
	name := filepath.Base(p)
	label := "Saved result"
	if skillID == skills.CheckBriefID {
		label = "Check"
	} else if entry := skills.GetSkillEntry(skillID); entry != nil {
		label = entry.Label
	}
	return &artifactRef{Name: name, Path: p, URL: artifactURL(name), Label: label}
}

func sha16(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])[:16]
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// ---------------------------------------------------------------------------
// Library

// The Content-Security-Policy for saved results: they run their own scripts,
// but must not act as this origin: no same-origin API access, no network, no forms.
const artifactCSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"

// resolveLibraryFile is a library file by name (or `latest`); nothing outside the library directory.
func resolveLibraryFile(rawName string) (string, error) {
	name := strings.TrimSpace(rawName)
	dir := skills.DefaultArtifactDir()
	if name == "latest" {
		latest := skills.ListArtifacts(skills.ListOptions{Limit: 1})
		if len(latest) == 0 {
			return "", &httpError{http.StatusNotFound, "The library is empty.", "Run a study guide or diagram and it is saved here automatically.", "artifact-not-found"}
		}
		if !skills.IsLibraryFile(latest[0].Path, dir) {
			return "", &httpError{http.StatusForbidden, "Forbidden", "", "artifact-outside-library"}
		}
		return latest[0].Path, nil
	}
	ext := strings.ToLower(filepath.Ext(name))
	if name == "" || strings.ContainsAny(name, "/\\\x00") || strings.HasPrefix(name, ".") || (ext != ".html" && ext != ".md") {
		return "", &httpError{http.StatusBadRequest, "Invalid saved result name.", "Use a name from GET /artifacts.", "invalid-artifact-name"}
	}
	absDir, _ := filepath.Abs(dir)
	filePath := filepath.Join(absDir, name)
	info, err := os.Stat(filePath)
	if filepath.Dir(filePath) != absDir || err != nil || !info.Mode().IsRegular() {
		return "", &httpError{http.StatusNotFound, fmt.Sprintf("No saved result named '%s'.", name), "Use a name from GET /artifacts.", "artifact-not-found"}
	}
	if !skills.IsLibraryFile(filePath, absDir) {
		return "", &httpError{http.StatusForbidden, "Forbidden", "", "artifact-outside-library"}
	}
	return filePath, nil
}

func (s *server) artifacts(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 {
			limit = parsed
		}
	}
	entries := skills.ListArtifacts(skills.ListOptions{Limit: limit, Skill: str(r.URL.Query().Get("skill")), Project: str(r.URL.Query().Get("project"))})
	out := make([]serializedArtifact, 0, len(entries))
	for _, entry := range entries {
		out = append(out, serializeArtifact(entry))
	}
	ok(w, out)
}

func (s *server) artifactMeta(w http.ResponseWriter, r *http.Request) {
	filePath, err := resolveLibraryFile(r.PathValue("name"))
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	for _, entry := range skills.ListArtifacts(skills.ListOptions{Limit: 0}) {
		if entry.Path == filePath {
			var metadata any
			if m := skills.ReadArtifactMetadata(filePath); m != nil {
				metadata = m
			}
			ok(w, struct {
				serializedArtifact
				Metadata any `json:"metadata"`
			}{serializeArtifact(entry), metadata})
			return
		}
	}
	s.failure(w, &httpError{http.StatusNotFound, fmt.Sprintf("No saved result named '%s'.", filepath.Base(filePath)), "", "artifact-not-found"}, nil, "")
}

func (s *server) artifact(w http.ResponseWriter, r *http.Request) {
	filePath, err := resolveLibraryFile(r.PathValue("name"))
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	// Serve the canonical file that was just checked, not whatever the name points to later.
	real, err := filepath.EvalSymlinks(filePath)
	if err != nil {
		s.failure(w, &httpError{http.StatusNotFound, fmt.Sprintf("No saved result named '%s'.", filepath.Base(filePath)), "", "artifact-not-found"}, nil, "")
		return
	}
	data, err := os.ReadFile(real)
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	isHTML := strings.ToLower(filepath.Ext(filePath)) == ".html"
	if isHTML {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", artifactCSP)
	} else {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

func artifactScope(repo string, cfg config.Config) string {
	return sha16(repo) + "|" + config.ModelCacheIdentity(cfg)
}

// saveToLibrary saves a result once per distinct result: a cached answer
// returns the artifact saved the first time instead of a copy.
func (s *server) saveToLibrary(req modelRequest, skillID, text string, isHTML bool, diffHash, focus, extra string) *artifactRef {
	key := strings.Join([]string{artifactScope(req.context.repoDir, req.config), skillID, diffHash, focus, extra, sha16(text)}, "|")
	if known, found := s.saved.get(key); found && fileExists(known) {
		return artifactInfo(known, skillID)
	}
	ctx := req.context
	description := git.DescribeTarget(git.ResolveTargetRefs(ctx.git, ctx.target))
	project := filepath.Base(ctx.repoDir)
	extension := "html"
	if !isHTML {
		extension = "md"
	}
	p, err := skills.SaveSkillArtifact(skills.SaveOptions{
		SkillID:   skillID,
		Content:   text,
		Extension: extension,
		Label:     skills.BuildArtifactLabel(project, description.Slug, focus),
		Metadata: &skills.ArtifactMetadata{
			Source:  "diffstudy",
			Model:   config.ModelLabel(req.config),
			Repo:    ctx.repoDir,
			Project: project,
			Scope:   description.Scope,
			Focus:   focus,
		},
	})
	if err != nil {
		return nil
	}
	s.saved.set(key, p)
	return artifactInfo(p, skillID)
}

// saveSkillResult saves HTML pages and Markdown reports (security and state
// checks) to the library. Quiz turns are a conversation, and an HTML skill
// that returned no page is not saved.
func (s *server) saveSkillResult(req modelRequest, result skills.SkillRunResult, theme string) *artifactRef {
	extra := result.Format + "|" + theme
	if result.HTML != "" {
		return s.saveToLibrary(req, result.SkillID, result.HTML, true, result.DiffHash, result.Focus, extra)
	}
	if result.Format == "html" || result.SkillID == skills.SocraticTutor || strings.TrimSpace(result.Content) == "" {
		return nil
	}
	return s.saveToLibrary(req, result.SkillID, result.Content, false, result.DiffHash, result.Focus, extra)
}

// ---------------------------------------------------------------------------
// Model plumbing

func (s *server) provenance(cfg config.Config, cached bool, usage *llm.TokenUsage, durationMs int64) llm.Provenance {
	p := llm.ProvenanceFrom(cfg, cached, usage, durationMs)
	p.Text = llm.FormatProvenance(p)
	return p
}

func (s *server) buildNotice(cfg config.Config) llm.UnavailableNotice {
	return llm.NoticeFromSnapshots(s.harnesses(false), cfg)
}

type briefPayload struct {
	SkillID      string            `json:"skillId"`
	Title        string            `json:"title"`
	Text         string            `json:"text"`
	Command      string            `json:"command"`
	OutputPath   string            `json:"outputPath,omitempty"`
	OmittedFiles []git.OmittedFile `json:"omittedFiles"`
}

func (s *server) buildBrief(ctx targetContext, diffs []git.ParsedDiff, req briefRequest) (briefPayload, error) {
	isCheck := strings.ToLower(strings.TrimSpace(req.skill)) == skills.CheckBriefID
	skillID := skills.CheckBriefID
	if !isCheck {
		entry, err := skills.RequireSkill(req.skill)
		if err != nil {
			return briefPayload{}, err
		}
		skillID = entry.ID
	}
	project := ctx.target.Kind == git.TargetProject
	if isCheck && project {
		return briefPayload{}, &httpError{http.StatusBadRequest, "Check needs a diff, not the whole project.", "Pick local changes, Staged, a commit, or a branch.", "project-needs-diff"}
	}
	options := skills.BriefOptions{
		SkillID:       skillID,
		RepoDir:       ctx.repoDir,
		Target:        git.ResolveTargetRefs(ctx.git, ctx.target),
		Project:       project,
		Focus:         req.focus,
		Format:        req.format,
		Theme:         req.theme,
		CommitSubject: commitSubjectFor(ctx),
		Delivery:      "cli",
		Reserve:       false,
		Include:       req.include,
	}
	if !project {
		options.Diffs = diffs
	}
	brief, err := skills.BuildSkillBrief(options)
	if err != nil {
		return briefPayload{}, err
	}
	command := skills.FormatBriefCommand(skillID, ctx.target, skills.BriefCommandOptions{
		RepoArg: ctx.repoArg,
		Focus:   req.focus,
		Format:  req.format,
		Theme:   req.theme,
		Include: brief.Include,
	})
	return briefPayload{brief.SkillID, brief.Title, brief.Text, command, brief.OutputPath, brief.OmittedFiles}, nil
}

// unavailable is the no-provider answer: the notice, and a brief the user's
// AI app can run instead. withRoute adds `route` (null included).
func (s *server) unavailable(req modelRequest, brief *briefRequest, route *routePayload, withRoute bool) (map[string]any, error) {
	notice := s.buildNotice(req.config)
	var payload *briefPayload
	if brief != nil {
		built, err := s.buildBrief(req.context, req.diffs, *brief)
		if err != nil {
			return nil, err
		}
		payload = &built
	}
	matched := ""
	if route != nil && route.Matched != nil {
		matched = "Matched " + route.Label + ", not run"
	}
	notice.Matched = matched
	if payload != nil {
		notice.BriefCommand = payload.Command
	}
	out := map[string]any{"llmAvailable": false, "notice": notice}
	if withRoute {
		out["route"] = route
	}
	if matched != "" {
		out["matched"] = matched
	}
	if payload != nil {
		out["brief"] = map[string]any{"skillId": payload.SkillID, "title": payload.Title, "text": payload.Text, "command": payload.Command}
	}
	return out, nil
}

// prepareModelRequest resolves target, diff and config; empty diffs are errors.
func (s *server) prepareModelRequest(input body) (modelRequest, error) {
	ctx, err := s.resolveTargetContext(input)
	if err != nil {
		return modelRequest{}, err
	}
	cfg, err := s.loadConfig()
	if err != nil {
		return modelRequest{context: ctx}, err
	}
	diffs, err := git.GetTargetDiffs(ctx.git, ctx.target, git.SurfaceWeb)
	if err != nil {
		return modelRequest{context: ctx}, err
	}
	if ctx.target.Kind != git.TargetProject && len(diffs) == 0 {
		return modelRequest{context: ctx}, git.EmptyDiffError(ctx.target, git.SurfaceWeb)
	}
	return modelRequest{context: ctx, config: cfg, available: config.IsLLMAvailable(cfg), diffs: diffs}, nil
}

func assertRunnable(req modelRequest) error {
	if req.context.target.Kind == git.TargetProject {
		return &httpError{http.StatusBadRequest, "DiffStudy's model works on a diff; a whole-project explainer is built by your AI app.", "Copy the brief for your AI app (POST /brief with project: true).", "project-needs-agent"}
	}
	return nil
}

func (s *server) modelFailure(w http.ResponseWriter, req modelRequest, err error) {
	var target *git.DiffTarget
	if req.context.git != nil {
		target = &req.context.target
	}
	s.failure(w, err, target, req.context.repoDir)
}

func (s *server) skillPayload(req modelRequest, result skills.SkillRunResult, theme string) map[string]any {
	out := map[string]any{
		"llmAvailable": true,
		"skillId":      result.SkillID,
		"label":        result.Label,
		"content":      result.Content,
		"cached":       result.Cached,
		"provenance":   s.provenance(req.config, result.Cached, result.Usage, result.DurationMs),
	}
	if result.HTML != "" {
		out["html"] = result.HTML
	}
	if artifact := s.saveSkillResult(req, result, theme); artifact != nil {
		out["artifact"] = artifact
	}
	if result.SkillID == skills.SocraticTutor {
		out["quiz"] = true
	}
	return out
}

func nullable(value string) any {
	if value == "" {
		return nil
	}
	return value
}

type checkRun struct {
	result   skills.CheckResult
	plan     skills.CheckPlan
	artifact *artifactRef
	prov     llm.Provenance
}

func (c checkRun) payload() map[string]any {
	out := map[string]any{
		"llmAvailable": true,
		"plan":         c.plan,
		"verdict":      nullable(c.result.Verdict),
		"verdictLevel": nullable(c.result.Level),
		"sections":     c.sections(),
		"provenance":   c.prov,
	}
	if c.artifact != nil {
		out["artifact"] = c.artifact
	}
	return out
}

func (c checkRun) sections() []skills.CheckSection {
	if c.result.Sections == nil {
		return []skills.CheckSection{}
	}
	return c.result.Sections
}

func (s *server) runCheckFor(req modelRequest, include []string, refresh bool, onSectionDone func(section skills.CheckSection, done, total int)) checkRun {
	started := time.Now()
	result := skills.RunCheck(s.llm(req.config), req.diffs, skills.CheckOptions{
		Scope:         git.DescribeTarget(req.context.target).Scope,
		Include:       include,
		Refresh:       refresh,
		OnSectionDone: onSectionDone,
	})
	durationMs := time.Since(started).Milliseconds()
	allCached, allFailed := true, true
	for _, section := range result.Sections {
		allCached = allCached && section.Cached
		allFailed = allFailed && section.Error
	}
	run := checkRun{result: result, plan: skills.PlanCheck(req.diffs, include), prov: s.provenance(req.config, allCached, nil, durationMs)}
	// A check where every part failed has nothing worth keeping.
	if !allFailed {
		run.artifact = s.saveToLibrary(req, skills.CheckBriefID, skills.FormatCheckResult(result), false, result.DiffHash, "", "")
	}
	return run
}

const ndjson = "application/x-ndjson"

// wantsStream reports whether the client asked for a check as a stream of
// events (docs/specs/api.md).
func wantsStream(r *http.Request) bool {
	return strings.Contains(r.Header.Get("Accept"), ndjson)
}

// eventStream writes one JSON event per line, flushing each. A client that
// leaves stops getting events, but the run finishes (and is saved) anyway.
type eventStream struct {
	mu sync.Mutex
	w  http.ResponseWriter
}

func startEventStream(w http.ResponseWriter) *eventStream {
	w.Header().Set("Content-Type", ndjson+"; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	return &eventStream{w: w}
}

func (e *eventStream) send(event jsonx.Obj) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(event); err != nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if _, err := e.w.Write(buf.Bytes()); err == nil {
		_ = http.NewResponseController(e.w).Flush()
	}
}

// checkResponse answers with a check: one JSON reply, or, when the client asks
// for a stream, the parts first, then each part as it finishes, then the reply
// as a closing "done" event. start adds fields to the first event.
func (s *server) checkResponse(w http.ResponseWriter, r *http.Request, req modelRequest, include []string, refresh bool, shape func(run checkRun) map[string]any, start jsonx.Obj) {
	if !wantsStream(r) {
		ok(w, shape(s.runCheckFor(req, include, refresh, nil)))
		return
	}
	events := startEventStream(w)
	plan := skills.PlanCheck(req.diffs, include)
	events.send(jsonx.Obj{}.Set("event", "start").Merge(start).Set("plan", plan).Set("parts", skills.CheckParts(plan)))
	run := s.runCheckFor(req, include, refresh, func(section skills.CheckSection, done, total int) {
		events.send(jsonx.Obj{}.Set("event", "section").Set("section", section).Set("done", done).Set("total", total))
	})
	events.send(jsonx.Obj{}.Set("event", "done").Set("success", true).Set("data", shape(run)))
}

// ---------------------------------------------------------------------------
// Static files

var staticMIMETypes = map[string]string{
	".js":    "application/javascript; charset=utf-8",
	".mjs":   "application/javascript; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".svg":   "image/svg+xml",
	".json":  "application/json; charset=utf-8",
	".html":  "text/html; charset=utf-8",
	".webm":  "video/webm",
	".mp4":   "video/mp4",
	".webp":  "image/webp",
	".png":   "image/png",
	".ico":   "image/x-icon",
	".woff2": "font/woff2",
}

// resolveStatic is a file under root for a URL path, or a status when it is unsafe or missing.
func (s *server) resolveStatic(root, rawPath string) (string, int) {
	if rawPath == "" || strings.Contains(rawPath, "\x00") || strings.Contains(rawPath, "\\") {
		return "", http.StatusBadRequest
	}
	for _, segment := range strings.Split(rawPath, "/") {
		if segment == ".." {
			return "", http.StatusForbidden
		}
	}
	name := path.Join(root, path.Clean("/" + rawPath)[1:])
	if name == root || !fs.ValidPath(name) {
		return "", http.StatusForbidden
	}
	info, err := fs.Stat(s.web, name)
	if err != nil || info.IsDir() {
		return "", http.StatusNotFound
	}
	return name, 0
}

func (s *server) serveEmbeddedAsset(w http.ResponseWriter, name, contentType string) {
	data, err := fs.ReadFile(webassets.Assets, name)
	if err != nil {
		http.Error(w, "web asset not found: "+name, http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", contentType)
	_, _ = w.Write(data)
}

func (s *server) serveIndex(w http.ResponseWriter, r *http.Request) {
	data, err := fs.ReadFile(s.web, "index.html")
	if err != nil {
		http.Error(w, "Web UI not found.", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(data)
}

func (s *server) serveGuide(w http.ResponseWriter, r *http.Request) {
	name, status := s.resolveStatic("guide", strings.TrimPrefix(r.URL.Path, "/guide/"))
	switch status {
	case http.StatusBadRequest:
		http.Error(w, "Invalid asset path", status)
		return
	case http.StatusForbidden:
		http.Error(w, "Forbidden", status)
		return
	case http.StatusNotFound:
		http.Error(w, "Guide asset not found", status)
		return
	}
	data, err := fs.ReadFile(s.web, name)
	if err != nil {
		http.Error(w, "Guide asset not found", http.StatusNotFound)
		return
	}
	contentType := staticMIMETypes[strings.ToLower(path.Ext(name))]
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "public, max-age=300")
	// ServeContent answers Range requests, so browsers can seek the demo videos.
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(data))
}

func (s *server) serveAsset(w http.ResponseWriter, r *http.Request) {
	name, status := s.resolveStatic(".", strings.TrimLeft(r.URL.Path, "/"))
	if status != 0 {
		fail(w, status, "Not found", "", "")
		return
	}
	contentType := staticMIMETypes[strings.ToLower(path.Ext(name))]
	if contentType == "" {
		fail(w, http.StatusNotFound, "Not found", "", "")
		return
	}
	data, err := fs.ReadFile(s.web, name)
	if err != nil {
		fail(w, http.StatusNotFound, "Not found", "", "")
		return
	}
	w.Header().Set("Content-Type", contentType)
	_, _ = w.Write(data)
}
