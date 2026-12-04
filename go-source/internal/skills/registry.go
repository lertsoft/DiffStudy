package skills

import (
	"fmt"
	"strings"
)

// SkillEntry is the user-facing description of a built-in skill.
type SkillEntry struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Icon    string `json:"icon"`
	Summary string `json:"summary"`
	// Name is the word people type: the CLI command and, with `/`, the slash command.
	Name    string `json:"name"`
	Command string `json:"command"`
	// ArtifactKind is the library file kind; nil for chat-only skills.
	ArtifactKind *string `json:"artifactKind"`
	Goal         string  `json:"goal"`
	Output       string  `json:"output"`
	Cost         string  `json:"cost"`
	// Background is auto, suggest, on-request or explicit.
	Background string `json:"background"`
}

func kind(value string) *string { return &value }

// SkillRegistry mirrors src/skills/registry.ts.
var SkillRegistry = []SkillEntry{
	{ID: ExplainDiff, Label: "Study guide", Icon: "📖", Summary: "Guided walkthrough with examples, diagrams, and a short quiz", Name: "study", Command: "/study", ArtifactKind: kind("study-guide"), Goal: "understand", Output: "html", Cost: "high", Background: "suggest"},
	{ID: VisualizeDiff, Label: "Visual diagram", Icon: "⚙️", Summary: "Interactive diagram of what changed and how it plays out, scenario by scenario", Name: "diagram", Command: "/diagram", ArtifactKind: kind("diagram"), Goal: "understand", Output: "html", Cost: "high", Background: "on-request"},
	{ID: SocraticTutor, Label: "Quiz me", Icon: "🎓", Summary: "Tutoring session that asks one question at a time until you master the change", Name: "quiz", Command: "/quiz", ArtifactKind: nil, Goal: "understand", Output: "markdown", Cost: "medium", Background: "explicit"},
	{ID: SecurityAudit, Label: "Security check", Icon: "🛡️", Summary: "Read-only security review with evidence, fixes, and regression tests", Name: "security-check", Command: "/security-check", ArtifactKind: kind("security-check"), Goal: "check", Output: "markdown", Cost: "medium", Background: "auto"},
	{ID: AuditStateMachines, Label: "State & workflow check", Icon: "🔄", Summary: "Finds invalid states, missing transitions, and race conditions", Name: "state-check", Command: "/state-check", ArtifactKind: kind("state-check"), Goal: "check", Output: "markdown", Cost: "medium", Background: "auto"},
}

// legacySkillIDs are ids from older releases, still accepted from saved
// results, scripts and agents.
var legacySkillIDs = map[string]string{
	"anatomy": VisualizeDiff,
}

func currentSkillID(id string) string {
	if current, ok := legacySkillIDs[id]; ok {
		return current
	}
	return id
}

// GetSkillEntry finds a skill by id.
func GetSkillEntry(id string) *SkillEntry {
	id = currentSkillID(id)
	for i := range SkillRegistry {
		if SkillRegistry[i].ID == id {
			return &SkillRegistry[i]
		}
	}
	return nil
}

// ResolveSkill accepts an id, a command with or without `/`, a label, or an
// id from an older release (`anatomy`).
func ResolveSkill(input string) *SkillEntry {
	normalized := currentSkillID(strings.TrimPrefix(strings.ToLower(strings.TrimSpace(input)), "/"))
	if normalized == "" {
		return nil
	}
	for i := range SkillRegistry {
		e := &SkillRegistry[i]
		if e.ID == normalized || e.Name == normalized || strings.ToLower(e.Label) == normalized {
			return e
		}
	}
	return nil
}

// DescribeSkillNames is "study, diagram, quiz, security-check, state-check".
func DescribeSkillNames() string {
	names := make([]string, len(SkillRegistry))
	for i, e := range SkillRegistry {
		names[i] = e.Name
	}
	return strings.Join(names, ", ")
}

// UnknownSkillError lists the accepted names.
func UnknownSkillError(input string) error {
	return fmt.Errorf("Unknown skill '%s'. Use one of: %s.", input, DescribeSkillNames())
}

// RequireSkill resolves a skill or returns an error listing the accepted names.
func RequireSkill(input string) (*SkillEntry, error) {
	if e := ResolveSkill(input); e != nil {
		return e, nil
	}
	return nil, UnknownSkillError(input)
}

// FollowUpSkills are the "go deeper" skills offered after an explanation.
func FollowUpSkills(excludeID string) []SkillEntry {
	out := []SkillEntry{}
	for _, e := range SkillRegistry {
		if e.Goal == "understand" && e.ID != excludeID {
			out = append(out, e)
		}
	}
	return out
}
