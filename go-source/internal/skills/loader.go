package skills

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Built-in skill ids.
const (
	ExplainDiff        = "explain-diff"
	VisualizeDiff      = "visualize-diff"
	SocraticTutor      = "socratic-tutor"
	SecurityAudit      = "security-audit"
	AuditStateMachines = "audit-state-machines"
)

// BuiltinSkillIDs lists the skills every surface offers, in menu order.
var BuiltinSkillIDs = []string{ExplainDiff, VisualizeDiff, SocraticTutor, SecurityAudit, AuditStateMachines}

// SkillMetadata describes one skill directory.
type SkillMetadata struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Description   string   `json:"description"`
	License       string   `json:"license,omitempty"`
	Compatibility string   `json:"compatibility,omitempty"`
	Dir           string   `json:"dir"`
	SkillFile     string   `json:"skillFile"`
	References    []string `json:"references"`
	KitDir        string   `json:"kitDir,omitempty"`
	ScriptsDir    string   `json:"scriptsDir,omitempty"`
	ExamplesDir   string   `json:"examplesDir,omitempty"`
}

// SkillDefinition is a skill with its SKILL.md text.
type SkillDefinition struct {
	SkillMetadata
	Body string `json:"body"`
	Raw  string `json:"raw"`
}

func isDirectory(dir string) bool {
	info, err := os.Stat(dir)
	return err == nil && info.IsDir()
}

// FindSkillsDir resolves the skills directory: an explicit override,
// $DIFFSTUDY_SKILLS_DIR, then the copy embedded in this binary.
func FindSkillsDir(customDir string) string {
	overrides := []string{}
	for _, dir := range []string{customDir, os.Getenv("DIFFSTUDY_SKILLS_DIR")} {
		if strings.TrimSpace(dir) != "" {
			overrides = append(overrides, dir)
		}
	}
	for _, candidate := range overrides {
		if abs, err := filepath.Abs(candidate); err == nil && isDirectory(abs) {
			return abs
		}
	}
	if len(overrides) == 0 {
		if dir := embeddedSkillsDir(); dir != "" {
			return dir
		}
	}
	cwd, _ := os.Getwd()
	fromCwd := filepath.Join(cwd, "skills")
	if isDirectory(fromCwd) || len(overrides) == 0 {
		return fromCwd
	}
	abs, _ := filepath.Abs(overrides[0])
	return abs
}

var frontmatterPattern = regexp.MustCompile(`(?s)^---\n(.*?)\n---\n?(.*)$`)

// ParseSkillFrontmatter reads the `---` delimited header of a SKILL.md file.
func ParseSkillFrontmatter(raw string) (map[string]string, string) {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	match := frontmatterPattern.FindStringSubmatch(normalized)
	metadata := map[string]string{}
	if match == nil {
		return metadata, strings.TrimSpace(normalized)
	}
	for _, line := range strings.Split(match[1], "\n") {
		if line == "" || line[0] == ' ' || line[0] == '\t' || strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		colon := strings.Index(line, ":")
		if colon == -1 {
			continue
		}
		key := strings.TrimSpace(line[:colon])
		value := strings.TrimSpace(line[colon+1:])
		if len(value) >= 2 && ((value[0] == '"' && value[len(value)-1] == '"') || (value[0] == '\'' && value[len(value)-1] == '\'')) {
			value = value[1 : len(value)-1]
		}
		if key != "" && value != "" {
			metadata[key] = value
		}
	}
	return metadata, strings.TrimSpace(match[2])
}

func isSafeSegment(value string) bool {
	if value == "" || strings.ContainsRune(value, 0) || value == "." || value == ".." {
		return false
	}
	return !strings.ContainsAny(value, `/\`)
}

func optionalDir(dir string) string {
	if isDirectory(dir) {
		return dir
	}
	return ""
}

func inspectSkillDir(id, skillDir string) *SkillDefinition {
	skillFile := filepath.Join(skillDir, "SKILL.md")
	info, err := os.Stat(skillFile)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	data, err := os.ReadFile(skillFile)
	if err != nil {
		return nil
	}
	raw := string(data)
	metadata, body := ParseSkillFrontmatter(raw)

	references := []string{}
	if entries, err := os.ReadDir(filepath.Join(skillDir, "references")); err == nil {
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".md") {
				references = append(references, e.Name())
			}
		}
		sort.Strings(references)
	}
	name := metadata["name"]
	if name == "" {
		name = id
	}
	return &SkillDefinition{
		SkillMetadata: SkillMetadata{
			ID:            id,
			Name:          name,
			Description:   metadata["description"],
			License:       metadata["license"],
			Compatibility: metadata["compatibility"],
			Dir:           skillDir,
			SkillFile:     skillFile,
			References:    references,
			KitDir:        optionalDir(filepath.Join(skillDir, "kit")),
			ScriptsDir:    optionalDir(filepath.Join(skillDir, "scripts")),
			ExamplesDir:   optionalDir(filepath.Join(skillDir, "examples")),
		},
		Body: body,
		Raw:  raw,
	}
}

// ListSkills lists every skill in the skills directory, sorted by id.
func ListSkills(skillsDir string) []SkillMetadata {
	root := FindSkillsDir(skillsDir)
	entries, err := os.ReadDir(root)
	if err != nil {
		return []SkillMetadata{}
	}
	out := []SkillMetadata{}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if skill := inspectSkillDir(e.Name(), filepath.Join(root, e.Name())); skill != nil {
			out = append(out, skill.SkillMetadata)
		}
	}
	sort.Slice(out, func(a, b int) bool { return out[a].ID < out[b].ID })
	return out
}

// LoadSkill loads one skill by id (e.g. `explain-diff`).
func LoadSkill(id, skillsDir string) (*SkillDefinition, error) {
	normalized := strings.TrimSpace(id)
	if !isSafeSegment(normalized) {
		return nil, fmt.Errorf("Invalid skill name: '%s'", id)
	}
	root := FindSkillsDir(skillsDir)
	skill := inspectSkillDir(normalized, filepath.Join(root, normalized))
	if skill == nil {
		available := []string{}
		for _, s := range ListSkills(root) {
			available = append(available, s.ID)
		}
		suffix := ""
		if len(available) > 0 {
			suffix = " Available skills: " + strings.Join(available, ", ") + "."
		}
		return nil, fmt.Errorf("Unknown skill: '%s'.%s", id, suffix)
	}
	return skill, nil
}

// LoadSkillReference reads a file from a skill's references/ folder.
func LoadSkillReference(id, referenceName, skillsDir string) (string, error) {
	skill, err := LoadSkill(id, skillsDir)
	if err != nil {
		return "", err
	}
	ref := strings.TrimSpace(referenceName)
	if !strings.HasSuffix(ref, ".md") {
		ref += ".md"
	}
	if !isSafeSegment(ref) {
		return "", fmt.Errorf("Invalid reference name: '%s'", referenceName)
	}
	data, err := os.ReadFile(filepath.Join(skill.Dir, "references", ref))
	if err != nil {
		return "", fmt.Errorf("Reference '%s' not found for skill '%s'.", referenceName, skill.ID)
	}
	return string(data), nil
}
