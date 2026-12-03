package skills

import (
	"strings"

	"diffstudy-go/internal/git"
	"diffstudy-go/internal/llm"
)

// PromptOptions mirrors SkillPromptOptions in src/llm/prompts.ts.
type PromptOptions struct {
	// Format is html, markdown or notion; each skill picks its default.
	Format string
	// Theme is light or dark (anatomy only).
	Theme string
	Scope string
	Focus string
	// SkillsDir overrides the skills directory (tests).
	SkillsDir string
	// Audience is "model" (default: DiffStudy's model answers, with its
	// persona) or "agent" (a calling agent reads it inside a brief).
	Audience string
	// OmittedNote is appended after the diff ("Files left out").
	OmittedNote string
}

// SkillPrompt is a system + user prompt pair for one skill.
type SkillPrompt struct {
	Skill        *SkillDefinition
	SystemPrompt string
	UserPrompt   string
	Format       string
}

var formatter = git.NewDiffFormatter()

// q turns ´ into a backtick, so prompts can be Go raw strings.
func q(s string) string { return strings.ReplaceAll(s, "´", "`") }

func persona(o PromptOptions) string {
	if o.Audience == "agent" {
		return ""
	}
	return llm.SystemPrompt + "\n\n"
}

func diffSection(diffs []git.ParsedDiff, o PromptOptions) string {
	markdown := formatter.ToMarkdown(diffs)
	if o.OmittedNote != "" {
		return markdown + "\n\n" + o.OmittedNote
	}
	return markdown
}

func line(prefix, value string) string {
	if value == "" {
		return ""
	}
	return prefix + value + "\n"
}

func nonEmptyLines(lines ...string) string {
	out := []string{}
	for _, l := range lines {
		if l != "" {
			out = append(out, l)
		}
	}
	return strings.Join(out, "\n")
}

func explainDiffPrompt(diffs []git.ParsedDiff, o PromptOptions) (*SkillPrompt, error) {
	skill, err := LoadSkill(ExplainDiff, o.SkillsDir)
	if err != nil {
		return nil, err
	}
	format := o.Format
	if format == "" {
		format = "html"
	}
	system := persona(o) + `You are executing the DiffStudy skill "` + skill.Name + "\". Follow its instructions faithfully.\n\n---\n" + skill.Body + "\n---"

	var delivery string
	switch format {
	case "html":
		delivery = q("Output a complete, self-contained HTML document starting with ´<!DOCTYPE html>´ and ending with ´</html>´ (inline CSS and JavaScript, linked table of contents, simple HTML/CSS diagrams without ASCII art, and keyboard-accessible 5-question quiz with per-option feedback).")
		if o.Audience != "agent" {
			delivery += " Return only the HTML document."
		}
	case "notion":
		delivery = "Deliver the explanation formatted for Notion (native headings, callouts, code blocks, labeled flow layouts, and toggle-formatted quiz options with per-option feedback)."
	default:
		delivery = "Deliver the explanation as clean Markdown for terminal/chat display while keeping the exact four sections (Background with skippable primer, Intuition with concrete before-and-after toy example, Code Walkthrough, and 5-question multiple-choice Quiz with per-option feedback)."
	}
	user := q("Use the ´explain-diff´ skill to explain the following code changes.\n\n") +
		line("Scope being compared: ", o.Scope) + line("Specific focus / question: ", o.Focus) +
		"Requested format: " + format + "\n" + delivery + "\n\n" + diffSection(diffs, o)
	return &SkillPrompt{Skill: skill, SystemPrompt: system, UserPrompt: user, Format: format}, nil
}

func anatomyPrompt(diffs []git.ParsedDiff, o PromptOptions) (*SkillPrompt, error) {
	skill, err := LoadSkill(Anatomy, o.SkillsDir)
	if err != nil {
		return nil, err
	}
	format := "html"
	if o.Format == "markdown" {
		format = "markdown"
	}
	theme := o.Theme
	if theme == "" {
		theme = "light"
	}
	resources := nonEmptyLines(
		q("- Skill root: ´"+skill.Dir+"´"),
		cond(skill.KitDir != "", q("- Drawing kit (iso-kit.mjs, iso.css, lathe.mjs, tube.mjs, audit.mjs, gl.mjs): ´"+skill.KitDir+"´")),
		cond(len(skill.References) > 0, q("- References ("+strings.Join(skill.References, ", ")+"): ´"+skill.Dir+"/references´")),
		cond(skill.ScriptsDir != "", q("- Verification & print scripts (capture.mjs, drive.mjs, lines.mjs, print.mjs): ´"+skill.ScriptsDir+"´")),
		cond(skill.ExamplesDir != "", q("- Reference examples: ´"+skill.ExamplesDir+"´")),
	)
	system := persona(o) + `You are executing the DiffStudy skill "` + skill.Name + "\". Follow its craft rules, physical-object metaphor, and workflow faithfully.\n\nBundled Anatomy toolkit paths (available on disk for agentic CLI / MCP workflows):\n" + resources + "\n\n---\n" + skill.Body + "\n---"

	var delivery string
	if format == "markdown" {
		delivery = "Provide the Figure sizing, core physical-object metaphor (one sentence: what moves and what that motion means), structured parts list (base, structure, mechanism, indicators), key model equations/values drawn from the diff, and a concise embedded isometric SVG preview."
	} else {
		kit := skill.KitDir
		if kit == "" {
			kit = skill.Dir
		}
		delivery = q("Output a complete, self-contained HTML document starting with ´<!DOCTYPE html>´ and ending with ´</html>´ containing an interactive isometric SVG figure in the **" + theme + "** theme (framed card with title, hint, live readout driven by a real model of the diff's mechanism, four-tone shaded solid parts in painter's order, and smooth pointer/keyboard interaction). If you are running as an agent with filesystem access, you may also build using the bundled kit at ´" + kit + "´.")
		if o.Audience != "agent" {
			delivery += " Return only the complete HTML document."
		}
	}
	user := q("Use the ´anatomy´ skill to explain the core technical mechanism in these code changes as a physical machine or instrument.\n\n") +
		line("Scope being analyzed: ", o.Scope) + line("Specific mechanism or focus: ", o.Focus) +
		"Theme: " + theme + "\nRequested format: " + format + "\n" + delivery + "\n\n" + diffSection(diffs, o)
	return &SkillPrompt{Skill: skill, SystemPrompt: system, UserPrompt: user, Format: format}, nil
}

func socraticTutorPrompt(diffs []git.ParsedDiff, o PromptOptions) (*SkillPrompt, error) {
	skill, err := LoadSkill(SocraticTutor, o.SkillsDir)
	if err != nil {
		return nil, err
	}
	system := persona(o) + `You are executing the DiffStudy skill "` + skill.Name + "\". Follow its Socratic tutoring rules strictly:\n" +
		"- The user explicitly chose Socratic tutoring on this diff, so begin the session directly (do not lecture).\n" +
		"- Ask ONE question at a time and end your message immediately after the question so the user can answer.\n" +
		"- Ground every subskill, diagnostic check, skill map, and exercise in the actual code changes below.\n\n---\n" + skill.Body + "\n---"
	user := q("Tutor me on these code changes using the ´socratic-tutor´ skill.\n\n") +
		line("Scope being studied: ", o.Scope) + line("User goal / message: ", o.Focus) +
		"Break the key concepts and mechanisms in this diff into concrete subskills and start with the first diagnostic question (one question only, then wait for my answer).\n\n" + diffSection(diffs, o)
	return &SkillPrompt{Skill: skill, SystemPrompt: system, UserPrompt: user, Format: "markdown"}, nil
}

func securityAuditPrompt(diffs []git.ParsedDiff, o PromptOptions) (*SkillPrompt, error) {
	skill, err := LoadSkill(SecurityAudit, o.SkillsDir)
	if err != nil {
		return nil, err
	}
	system := persona(o) + `You are executing the DiffStudy skill "` + skill.Name + "\". Follow its read-only, coverage-led, evidence-backed security review methodology strictly.\n\n---\n" + skill.Body + "\n---"
	user := q("Perform a defensive, read-only security audit of the following code changes using the ´security-audit´ skill.\n\n") +
		line("Scope under review: ", o.Scope) + line("Specific security focus / question: ", o.Focus) +
		q("Deliver a structured Markdown report covering:\n"+
			"1. System & trust-boundary map for the changed paths\n"+
			"2. Coverage table (in-scope boundaries/controls, status, source evidence, and skipped areas)\n"+
			"3. Prioritized source-confirmed findings (violated invariant, affected principal/resource, impact & prerequisites, ´path:line´ evidence, smallest effective fix, and regression test property)\n"+
			"4. Findings needing validation (with the exact missing fact) and rejected candidates\n\n") + diffSection(diffs, o)
	return &SkillPrompt{Skill: skill, SystemPrompt: system, UserPrompt: user, Format: "markdown"}, nil
}

func auditStateMachinesPrompt(diffs []git.ParsedDiff, o PromptOptions) (*SkillPrompt, error) {
	skill, err := LoadSkill(AuditStateMachines, o.SkillsDir)
	if err != nil {
		return nil, err
	}
	resources := nonEmptyLines(
		q("- Skill root: ´"+skill.Dir+"´"),
		cond(len(skill.References) > 0, q("- References ("+strings.Join(skill.References, ", ")+"): ´"+skill.Dir+"/references´")),
		cond(skill.ScriptsDir != "", q("- State model verifier (´verify_state_model.py´ — TLC + Python BFS): ´"+skill.ScriptsDir+"´")),
	)
	system := persona(o) + `You are executing the DiffStudy skill "` + skill.Name + "\". Follow its read-only state-machine discovery, transition-matrix, formal/bounded modeling, and mechanical guardrail workflow strictly.\n\nBundled State-Machine Audit toolkit paths (available on disk for agentic CLI / MCP workflows):\n" + resources + "\n\n---\n" + skill.Body + "\n---"
	user := q("Audit stateful behavior and architecture in the following code changes using the ´audit-state-machines´ skill.\n\n") +
		line("Scope under review: ", o.Scope) + line("Specific workflow or state focus: ", o.Focus) +
		q("Deliver a structured Markdown report covering:\n"+
			"1. Scope & summary (counts of explicit, implicit, and mixed state machines discovered)\n"+
			"2. Machine inventory, transition tables (´From | Event / actor | Guard | To | Effects and commit boundary | Code | Tests´), ´State × Event´ gaps, and ´stateDiagram-v2´ diagrams\n"+
			"3. Prioritized findings with concrete interleaving/event sequences, ´path:line´ evidence, and targeted fixes + tests\n"+
			"4. TLA+ / Python BFS model-check results (or concrete bounded model candidate + commands using ´verify_state_model.py´ when running without execution tools)\n"+
			"5. Architecture & mechanical guardrails (explicit transition owners, flattened abstractions, linter/type/schema rules)\n\n") + diffSection(diffs, o)
	return &SkillPrompt{Skill: skill, SystemPrompt: system, UserPrompt: user, Format: "markdown"}, nil
}

func cond(ok bool, value string) string {
	if ok {
		return value
	}
	return ""
}

// CreateSkillPrompt builds the prompt for a bundled or custom skill.
func CreateSkillPrompt(skillID string, diffs []git.ParsedDiff, o PromptOptions) (*SkillPrompt, error) {
	normalized := strings.ToLower(strings.TrimSpace(skillID))
	if e := ResolveSkill(skillID); e != nil {
		normalized = e.ID
	}
	switch normalized {
	case ExplainDiff:
		return explainDiffPrompt(diffs, o)
	case Anatomy:
		return anatomyPrompt(diffs, o)
	case SocraticTutor:
		return socraticTutorPrompt(diffs, o)
	case SecurityAudit:
		return securityAuditPrompt(diffs, o)
	case AuditStateMachines:
		return auditStateMachinesPrompt(diffs, o)
	}
	skill, err := LoadSkill(normalized, o.SkillsDir)
	if err != nil {
		return nil, err
	}
	format := o.Format
	if format == "" {
		format = "markdown"
	}
	system := persona(o) + `You are executing the DiffStudy skill "` + skill.Name + "\".\n\n---\n" + skill.Body + "\n---"
	user := q("Apply the ´"+skill.Name+"´ skill to the following diff.\n\n") + line("Scope: ", o.Scope) + line("Focus: ", o.Focus) + "\n" + diffSection(diffs, o)
	return &SkillPrompt{Skill: skill, SystemPrompt: system, UserPrompt: user, Format: format}, nil
}
