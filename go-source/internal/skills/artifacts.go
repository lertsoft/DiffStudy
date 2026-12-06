package skills

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"diffstudy-go/internal/config"
)

var (
	fencedHTML  = regexp.MustCompile("(?is)```html?\\s*\\n(.*?)```")
	htmlStart   = regexp.MustCompile(`(?i)<(!doctype\s+html|html)\b`)
	doctypeHTML = regexp.MustCompile(`(?i)<!doctype\s+html\b`)
	openHTML    = regexp.MustCompile(`(?i)<html\b`)
	untilClose  = regexp.MustCompile(`(?is)^.*</html\s*>`)
)

func documentFrom(content string, start *regexp.Regexp) (string, bool) {
	loc := start.FindStringIndex(content)
	if loc == nil {
		return "", false
	}
	rest := content[loc[0]:]
	if end := untilClose.FindString(rest); end != "" {
		return strings.TrimSpace(end), true
	}
	return strings.TrimSpace(rest), true
}

// ExtractHTMLDocument pulls a standalone HTML document out of model output,
// fenced or bare. "" when there is none.
func ExtractHTMLDocument(content string) string {
	if content == "" {
		return ""
	}
	if m := fencedHTML.FindStringSubmatch(content); m != nil {
		candidate := strings.TrimSpace(m[1])
		if htmlStart.MatchString(candidate) {
			return candidate
		}
	}
	if doc, ok := documentFrom(content, doctypeHTML); ok {
		return doc
	}
	if doc, ok := documentFrom(content, openHTML); ok {
		return doc
	}
	return ""
}

var (
	nonSlug      = regexp.MustCompile(`[^a-z0-9]+`)
	edgeDashes   = regexp.MustCompile(`^-+|-+$`)
	trailingDash = regexp.MustCompile(`-+$`)
	datedName    = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}-(.+)$`)
)

func truncate(value string, n int) string {
	if len(value) > n {
		return value[:n]
	}
	return value
}

// Slugify turns a label into a safe file-name slug (48 characters at most).
func Slugify(input, fallback string) string {
	cleaned := nonSlug.ReplaceAllString(strings.ToLower(input), "-")
	cleaned = edgeDashes.ReplaceAllString(cleaned, "")
	cleaned = trailingDash.ReplaceAllString(truncate(cleaned, 48), "")
	if cleaned == "" {
		return fallback
	}
	return cleaned
}

// FormatLocalDate is `YYYY-MM-DD` in local time.
func FormatLocalDate(t time.Time) string { return t.Local().Format("2006-01-02") }

// ISOTime formats like JavaScript's toISOString.
func ISOTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// ArtifactKindFor is the library kind for a skill id, `check` or `review`.
func ArtifactKindFor(skillID string) string {
	if e := ResolveSkill(skillID); e != nil {
		if e.ArtifactKind != nil {
			return *e.ArtifactKind
		}
		return e.Name
	}
	return Slugify(skillID, "result")
}

// BuildArtifactFilename is `YYYY-MM-DD-<kind>-<label>.<ext>`.
func BuildArtifactFilename(skillID, label string, date time.Time, extension string) string {
	if label == "" {
		label = "changes"
	}
	slug := truncate(Slugify(label, "changes"), 80)
	ext := extension
	if ext == "" {
		ext = "md"
		if e := ResolveSkill(skillID); e != nil && e.Output == "html" {
			ext = "html"
		}
	}
	return fmt.Sprintf("%s-%s-%s.%s", FormatLocalDate(date), ArtifactKindFor(skillID), slug, strings.TrimPrefix(ext, "."))
}

// BuildArtifactLabel is `<project>-<subject>[-<focus>]`.
func BuildArtifactLabel(project, subject, focus string) string {
	parts := []string{Slugify(project, "project"), Slugify(subject, "changes")}
	if focus != "" {
		parts = append(parts, truncate(Slugify(focus, "focus"), 24))
	}
	return strings.Join(parts, "-")
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// A sidecar without its file is a name a brief reserved for its agent.
func isTaken(candidate string) bool { return exists(candidate) || exists(candidate+".json") }

func splitExt(p string) (string, string) {
	ext := filepath.Ext(p)
	return p[:len(p)-len(ext)], ext
}

// UniqueArtifactPath is path itself, or path with -2, -3… before the
// extension, whichever is not taken.
func UniqueArtifactPath(target string) string {
	if !isTaken(target) {
		return target
	}
	stem, ext := splitExt(target)
	for n := 2; n < 1000; n++ {
		candidate := fmt.Sprintf("%s-%d%s", stem, n, ext)
		if !isTaken(candidate) {
			return candidate
		}
	}
	return fmt.Sprintf("%s-%d%s", stem, time.Now().UnixMilli(), ext)
}

// ArtifactMetadata is the `<file>.json` sidecar next to each saved result.
type ArtifactMetadata struct {
	Skill     string `json:"skill"`
	Label     string `json:"label,omitempty"`
	Repo      string `json:"repo,omitempty"`
	Project   string `json:"project,omitempty"`
	Scope     string `json:"scope,omitempty"`
	Focus     string `json:"focus,omitempty"`
	Source    string `json:"source,omitempty"`
	Model     string `json:"model,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
}

func metadataJSON(m ArtifactMetadata) []byte {
	data, _ := json.MarshalIndent(m, "", "  ")
	return append(data, '\n')
}

// ReserveArtifactPath claims a free name for a result someone else writes
// later, by creating its sidecar exclusively.
func ReserveArtifactPath(target string, m ArtifactMetadata) string {
	_ = os.MkdirAll(filepath.Dir(target), 0o755)
	stem, ext := splitExt(target)
	for n := 1; n < 1000; n++ {
		candidate := target
		if n > 1 {
			candidate = fmt.Sprintf("%s-%d%s", stem, n, ext)
		}
		if exists(candidate) {
			continue
		}
		f, err := os.OpenFile(candidate+".json", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				continue
			}
			return UniqueArtifactPath(target)
		}
		_, _ = f.Write(metadataJSON(m))
		_ = f.Close()
		return candidate
	}
	return fmt.Sprintf("%s-%d%s", stem, time.Now().UnixMilli(), ext)
}

// ReadArtifactMetadata reads a sidecar, or nil.
func ReadArtifactMetadata(artifactPath string) *ArtifactMetadata {
	data, err := os.ReadFile(artifactPath + ".json")
	if err != nil {
		return nil
	}
	var m ArtifactMetadata
	var raw map[string]any
	if json.Unmarshal(data, &raw) != nil {
		return nil
	}
	if _, ok := raw["skill"].(string); !ok {
		return nil
	}
	_ = json.Unmarshal(data, &m)
	return &m
}

// WriteArtifactMetadata writes or replaces a sidecar; failures are ignored.
func WriteArtifactMetadata(artifactPath string, m ArtifactMetadata) {
	_ = os.WriteFile(artifactPath+".json", metadataJSON(m), 0o644)
}

// DefaultArtifactDir is $DIFFSTUDY_ARTIFACTS_DIR or ~/.diffstudy/artifacts.
func DefaultArtifactDir() string {
	if dir := os.Getenv("DIFFSTUDY_ARTIFACTS_DIR"); dir != "" {
		if abs, err := filepath.Abs(dir); err == nil {
			return abs
		}
		return dir
	}
	return filepath.Join(config.DiffStudyHome(), "artifacts")
}

// SaveOptions describes a result to save.
type SaveOptions struct {
	SkillID   string
	Content   string
	Extension string
	Label     string
	// OutPath is an explicit destination, written as given.
	OutPath  string
	Dir      string
	Date     time.Time
	Metadata *ArtifactMetadata
}

// SaveSkillArtifact saves a result and returns its path. Library saves never
// overwrite, and get a metadata sidecar.
func SaveSkillArtifact(o SaveOptions) (string, error) {
	date := o.Date
	if date.IsZero() {
		date = time.Now()
	}
	target := o.OutPath
	if target != "" {
		target, _ = filepath.Abs(target)
	} else {
		dir := o.Dir
		if dir == "" {
			dir = DefaultArtifactDir()
		}
		target = UniqueArtifactPath(filepath.Join(dir, BuildArtifactFilename(o.SkillID, o.Label, date, o.Extension)))
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(target, []byte(o.Content), 0o644); err != nil {
		return "", err
	}
	if o.OutPath == "" || o.Metadata != nil {
		m := ArtifactMetadata{Skill: o.SkillID, Label: o.Label, CreatedAt: ISOTime(date)}
		if o.Metadata != nil {
			mergeMetadata(&m, *o.Metadata)
		}
		WriteArtifactMetadata(target, m)
	}
	return target, nil
}

func mergeMetadata(into *ArtifactMetadata, from ArtifactMetadata) {
	set := func(dst *string, v string) {
		if v != "" {
			*dst = v
		}
	}
	set(&into.Skill, from.Skill)
	set(&into.Label, from.Label)
	set(&into.Repo, from.Repo)
	set(&into.Project, from.Project)
	set(&into.Scope, from.Scope)
	set(&into.Focus, from.Focus)
	set(&into.Source, from.Source)
	set(&into.Model, from.Model)
	set(&into.CreatedAt, from.CreatedAt)
}

// ArtifactEntry is one saved result.
type ArtifactEntry struct {
	Path       string    `json:"path"`
	Name       string    `json:"name"`
	Format     string    `json:"format"`
	Size       int64     `json:"size"`
	ModifiedAt time.Time `json:"modifiedAt"`
	// Kind is the library kind from the file name: study-guide, diagram...
	Kind    string `json:"kind"`
	SkillID string `json:"skillId,omitempty"`
	Label   string `json:"label"`
	Project string `json:"project,omitempty"`
	Repo    string `json:"repo,omitempty"`
	Scope   string `json:"scope,omitempty"`
	Focus   string `json:"focus,omitempty"`
	Source  string `json:"source,omitempty"`
	// InLibrary: resolves (symlinks followed) to a file directly in the library.
	InLibrary bool `json:"inLibrary"`
}

// IsLibraryFile is true when filePath, every symlink resolved, is a regular
// file directly inside dir.
func IsLibraryFile(filePath, dir string) bool {
	real, err := filepath.EvalSymlinks(filePath)
	if err != nil {
		return false
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return false
	}
	info, err := os.Stat(real)
	return err == nil && filepath.Dir(real) == realDir && info.Mode().IsRegular()
}

var legacyKinds = map[string]string{
	"explanation":          "study-guide",
	"anatomy":              "diagram",
	"security-audit":       "security-check",
	"audit-state-machines": "state-check",
}

var kindLabels = map[string]string{"check": "Check", "review": "Code review"}

func kindFromName(name string) string {
	m := datedName.FindStringSubmatch(name)
	if m == nil {
		return "result"
	}
	known := []string{}
	for _, e := range SkillRegistry {
		if e.ArtifactKind != nil {
			known = append(known, *e.ArtifactKind)
		}
	}
	for k := range legacyKinds {
		known = append(known, k)
	}
	for k := range kindLabels {
		known = append(known, k)
	}
	sort.SliceStable(known, func(a, b int) bool {
		if len(known[a]) != len(known[b]) {
			return len(known[a]) > len(known[b])
		}
		return known[a] < known[b]
	})
	for _, k := range known {
		if strings.HasPrefix(m[1], k+"-") || strings.HasPrefix(m[1], k+".") {
			if legacy, ok := legacyKinds[k]; ok {
				return legacy
			}
			return k
		}
	}
	return "result"
}

func describeArtifact(filePath, name string, info os.FileInfo, inLibrary bool) ArtifactEntry {
	metadata := ReadArtifactMetadata(filePath)
	kind := kindFromName(name)
	var entry *SkillEntry
	if metadata != nil {
		kind = ArtifactKindFor(metadata.Skill)
		entry = ResolveSkill(metadata.Skill)
	}
	if entry == nil {
		for i := range SkillRegistry {
			if SkillRegistry[i].ArtifactKind != nil && *SkillRegistry[i].ArtifactKind == kind {
				entry = &SkillRegistry[i]
				break
			}
		}
	}
	format := "markdown"
	if strings.ToLower(filepath.Ext(name)) == ".html" {
		format = "html"
	}
	a := ArtifactEntry{Path: filePath, Name: name, Format: format, Size: info.Size(), ModifiedAt: info.ModTime(), Kind: kind, InLibrary: inLibrary}
	switch {
	case entry != nil:
		a.SkillID, a.Label = entry.ID, entry.Label
	case kindLabels[kind] != "":
		a.Label = kindLabels[kind]
	default:
		a.Label = "Saved result"
	}
	if metadata != nil {
		a.Project, a.Repo, a.Scope, a.Focus, a.Source = metadata.Project, metadata.Repo, metadata.Scope, metadata.Focus, metadata.Source
	}
	return a
}

// ListOptions filters ListArtifacts.
type ListOptions struct {
	// Limit is the newest N; 0 means all.
	Limit   int
	Skill   string
	Project string
	Dir     string
}

// ListArtifacts lists saved results in the library, newest first.
func ListArtifacts(o ListOptions) []ArtifactEntry {
	dir := o.Dir
	if dir == "" {
		dir = DefaultArtifactDir()
	}
	names, err := os.ReadDir(dir)
	if err != nil {
		return []ArtifactEntry{}
	}
	wantedKind := ""
	if o.Skill != "" {
		wantedKind = ArtifactKindFor(o.Skill)
	}
	wantedProject := ""
	if o.Project != "" {
		wantedProject = Slugify(o.Project, "diff")
	}
	entries := []ArtifactEntry{}
	for _, d := range names {
		name := d.Name()
		ext := strings.ToLower(filepath.Ext(name))
		if ext != ".html" && ext != ".md" {
			continue
		}
		filePath := filepath.Join(dir, name)
		// Symlinks that leave the library are never listed.
		if !IsLibraryFile(filePath, dir) {
			continue
		}
		info, err := os.Stat(filePath)
		if err != nil {
			continue
		}
		entry := describeArtifact(filePath, name, info, true)
		if wantedKind != "" && entry.Kind != wantedKind {
			continue
		}
		if wantedProject != "" {
			matches := strings.Contains(name, "-"+wantedProject+"-")
			if entry.Project != "" {
				matches = Slugify(entry.Project, "diff") == wantedProject
			}
			if !matches {
				continue
			}
		}
		entries = append(entries, entry)
	}
	sort.SliceStable(entries, func(a, b int) bool { return entries[a].ModifiedAt.After(entries[b].ModifiedAt) })
	if o.Limit > 0 && len(entries) > o.Limit {
		entries = entries[:o.Limit]
	}
	return entries
}

// ResolveArtifact finds a result by `latest`, file name, `artifact://` link
// or path. List positions are not accepted. Paths outside the library are
// accepted only when they exist.
func ResolveArtifact(ref, dir string) *ArtifactEntry {
	if dir == "" {
		dir = DefaultArtifactDir()
	}
	trimmed := strings.TrimSpace(ref)
	if strings.HasPrefix(trimmed, "artifact://") {
		decoded, err := url.PathUnescape(strings.TrimPrefix(trimmed, "artifact://"))
		if err != nil || decoded == "" || strings.ContainsAny(decoded, `/\`) {
			return nil
		}
		trimmed = decoded
	}
	if trimmed == "" {
		return nil
	}
	all := ListArtifacts(ListOptions{Dir: dir})
	if trimmed == "latest" {
		if len(all) == 0 {
			return nil
		}
		return &all[0]
	}
	base := filepath.Base(trimmed)
	for i := range all {
		if all[i].Name == trimmed || all[i].Name == base {
			abs, _ := filepath.Abs(trimmed)
			if !filepath.IsAbs(trimmed) || abs == all[i].Path {
				return &all[i]
			}
		}
	}
	candidate, _ := filepath.Abs(trimmed)
	if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
		entry := describeArtifact(candidate, filepath.Base(candidate), info, IsLibraryFile(candidate, dir))
		return &entry
	}
	return nil
}

// ReadArtifact reads a result, re-checking the library boundary first.
func ReadArtifact(entry ArtifactEntry, dir string) (string, error) {
	if dir == "" {
		dir = DefaultArtifactDir()
	}
	if entry.InLibrary && !IsLibraryFile(entry.Path, dir) {
		return "", fmt.Errorf("%s is no longer a file in the DiffStudy library.", entry.Name)
	}
	data, err := os.ReadFile(entry.Path)
	return string(data), err
}

// FormatLocalDateTime is `YYYY-MM-DD HH:MM` in local time.
func FormatLocalDateTime(t time.Time) string { return t.Local().Format("2006-01-02 15:04") }
