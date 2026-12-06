package skills

import (
	"fmt"
	"os"
	"regexp"
	"strings"

	"diffstudy-go/internal/git"
)

// DiffSignal is a local sign (no model call) that a skill would help.
type DiffSignal struct {
	// Kind is security, state or large.
	Kind    string `json:"kind"`
	SkillID string `json:"skillId"`
	Reason  string `json:"reason"`
	// Evidence is up to three `path:line` locations.
	Evidence []string `json:"evidence"`
}

// SkillSuggestion is a signal the user sees.
type SkillSuggestion struct {
	DiffSignal
	Label   string `json:"label"`
	Icon    string `json:"icon"`
	AutoRun bool   `json:"autoRun"`
}

// AutoRunMaxChangedLines: larger diffs never auto-run.
const AutoRunMaxChangedLines = 400

const (
	largeDiffFiles = 6
	largeDiffLines = 300
	maxEvidence    = 3
)

type topic struct {
	label   string
	pattern *regexp.Regexp
}

var securityPathTopics = []topic{
	{"authentication", regexp.MustCompile(`(?i)(?:^|[/_.-])(?:auth\w*|login|logout|session|oauth|jwt|sso)(?:[/_.-]|$)`)},
	{"permissions", regexp.MustCompile(`(?i)(?:^|[/_.-])(?:permissions?|acl|rbac|roles?|policy|policies)(?:[/_.-]|$)`)},
	{"secrets", regexp.MustCompile(`(?i)(?:^|[/_.-])(?:secrets?|credentials?|crypto|keys?)(?:[/_.-]|$)`)},
	{"request handling", regexp.MustCompile(`(?i)(?:^|[/_.-])(?:middleware|cors|csrf|security)(?:[/_.-]|$)`)},
}

var securityLineTopics = []topic{
	{"shell execution", regexp.MustCompile(`\b(?:child_process|execSync|execFile|spawnSync|Bun\.spawn|spawn\(|exec\()`)},
	{"dynamic code", regexp.MustCompile(`\b(?:eval\(|new Function\()`)},
	{"HTML injection", regexp.MustCompile(`\b(?:innerHTML|outerHTML|dangerouslySetInnerHTML|srcdoc|document\.write)\b`)},
	{"secrets", regexp.MustCompile(`(?i)\b(?:password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?token|bearer)\b`)},
	{"authentication", regexp.MustCompile(`(?i)\b(?:jwt|oauth|bcrypt|argon2|authorization|authenticate|isAdmin|hasPermission)\b`)},
	{"cryptography", regexp.MustCompile(`\b(?:createHash|createHmac|createCipher\w*|randomBytes|crypto\.subtle)\b`)},
	{"CORS and origins", regexp.MustCompile(`(?i)\b(?:cors|Access-Control-Allow-\w+|allowedOrigins?|csrf)\b`)},
	{"SQL", regexp.MustCompile(`(?i)\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b`)},
	{"file paths", regexp.MustCompile(`\b(?:path\.(?:resolve|normalize)\(|\.\.\/|realpath)`)},
	{"request parsing", regexp.MustCompile(`\b(?:req\.(?:body|query|params|headers)|c\.req\.(?:json|query|param|header)|searchParams)\b`)},
}

var stateLinePatterns = []*regexp.Regexp{
	regexp.MustCompile("(?i)\\b(?:state|status|phase|stage|step)\\s*(?:===?|!==?|:|=)\\s*['\"`]\\w+"),
	regexp.MustCompile(`\b(?:set(?:State|Status|Phase|Stage|Step)\w*|useReducer|createMachine|transition(?:To)?)\s*\(`),
	regexp.MustCompile(`(?i)\bswitch\s*\(\s*[\w.]*(?:state|status|phase|stage|step|mode)\b`),
	regexp.MustCompile(`\b(?:enum|type)\s+\w*(?:State|Status|Phase|Stage)\b`),
	regexp.MustCompile("(?i)['\"`](?:pending|queued|running|in[_-]?progress|completed|succeeded|failed|cancel+ed|retrying)['\"`]"),
	regexp.MustCompile(`\b(?:retry|retries|mutex|lock|acquire|release|isLoading|inFlight)\b`),
}

var proseFile = regexp.MustCompile(`(?i)\.(?:md|mdx|rst|txt|adoc)$`)

// Lockfiles, generated files and prose mention "token" or "status" without doing it.
func isSignalSource(d git.ParsedDiff) bool {
	return git.NeverInlinedReason(d) == "" && !proseFile.MatchString(git.FileOf(d))
}

func changedLines(d git.ParsedDiff) []git.ParsedLine {
	if !isSignalSource(d) {
		return nil
	}
	out := []git.ParsedLine{}
	for _, h := range d.Hunks {
		for _, l := range h.Lines {
			if l.Type != git.LineContext {
				out = append(out, l)
			}
		}
	}
	return out
}

func location(d git.ParsedDiff, line *git.ParsedLine) string {
	file := git.FileOf(d)
	if line != nil {
		if line.NewLineNumber != nil && *line.NewLineNumber != 0 {
			return fmt.Sprintf("%s:%d", file, *line.NewLineNumber)
		}
		if line.OldLineNumber != nil && *line.OldLineNumber != 0 {
			return fmt.Sprintf("%s:%d", file, *line.OldLineNumber)
		}
	}
	return file
}

func contains(list []string, value string) bool {
	for _, v := range list {
		if v == value {
			return true
		}
	}
	return false
}

func detectSecurity(diffs []git.ParsedDiff) *DiffSignal {
	topics := []string{}
	evidence := []string{}
	add := func(label, where string) {
		if !contains(topics, label) {
			topics = append(topics, label)
		}
		if len(evidence) < maxEvidence && !contains(evidence, where) {
			evidence = append(evidence, where)
		}
	}
	for _, d := range diffs {
		if !isSignalSource(d) {
			continue
		}
		file := git.FileOf(d)
		for _, t := range securityPathTopics {
			if t.pattern.MatchString(file) {
				add(t.label, file)
			}
		}
		for _, line := range changedLines(d) {
			line := line
			for _, t := range securityLineTopics {
				if t.pattern.MatchString(line.Content) {
					add(t.label, location(d, &line))
				}
			}
		}
	}
	if len(topics) == 0 {
		return nil
	}
	if len(topics) > 3 {
		topics = topics[:3]
	}
	return &DiffSignal{Kind: "security", SkillID: SecurityAudit, Reason: "Touches " + joinList(topics), Evidence: evidence}
}

func detectState(diffs []git.ParsedDiff) *DiffSignal {
	evidence := []string{}
	hits := 0
	for _, d := range diffs {
		for _, line := range changedLines(d) {
			line := line
			for _, p := range stateLinePatterns {
				if p.MatchString(line.Content) {
					hits++
					where := location(d, &line)
					if len(evidence) < maxEvidence && !contains(evidence, where) {
						evidence = append(evidence, where)
					}
					break
				}
			}
		}
	}
	// A single status comparison is common noise; several lines suggest a workflow.
	if hits < 2 {
		return nil
	}
	return &DiffSignal{Kind: "state", SkillID: AuditStateMachines, Reason: fmt.Sprintf("Changes state or workflow logic in %d lines", hits), Evidence: evidence}
}

// CountChangedLines sums additions and deletions.
func CountChangedLines(diffs []git.ParsedDiff) int {
	total := 0
	for _, d := range diffs {
		total += d.Additions + d.Deletions
	}
	return total
}

func detectLarge(diffs []git.ParsedDiff) *DiffSignal {
	lines := CountChangedLines(diffs)
	if len(diffs) < largeDiffFiles && lines < largeDiffLines {
		return nil
	}
	evidence := []string{}
	for i, d := range diffs {
		if i >= maxEvidence {
			break
		}
		evidence = append(evidence, git.FileOf(d))
	}
	return &DiffSignal{
		Kind:     "large",
		SkillID:  ExplainDiff,
		Reason:   fmt.Sprintf("Large change (%d files, %d lines), a guided walkthrough may help", len(diffs), lines),
		Evidence: evidence,
	}
}

// DetectDiffSignals inspects paths and changed lines; no model calls.
func DetectDiffSignals(diffs []git.ParsedDiff) []DiffSignal {
	out := []DiffSignal{}
	for _, s := range []*DiffSignal{detectSecurity(diffs), detectState(diffs), detectLarge(diffs)} {
		if s != nil {
			out = append(out, *s)
		}
	}
	return out
}

// ParseSkillsBackgroundMode is off, suggest (default) or auto.
func ParseSkillsBackgroundMode(value string) string {
	normalized := strings.ToLower(strings.TrimSpace(value))
	if normalized == "off" || normalized == "auto" {
		return normalized
	}
	return "suggest"
}

// SkillsBackgroundMode reads $DIFFSTUDY_SKILLS_BACKGROUND.
func SkillsBackgroundMode() string {
	return ParseSkillsBackgroundMode(os.Getenv("DIFFSTUDY_SKILLS_BACKGROUND"))
}

// SuggestSkills turns signals into suggestions. AutoRun is only true for
// skills whose policy allows background runs, in auto mode, on small diffs.
func SuggestSkills(diffs []git.ParsedDiff, mode string) []SkillSuggestion {
	out := []SkillSuggestion{}
	if mode == "off" || len(diffs) == 0 {
		return out
	}
	smallEnough := CountChangedLines(diffs) <= AutoRunMaxChangedLines
	for _, s := range DetectDiffSignals(diffs) {
		entry := GetSkillEntry(s.SkillID)
		if entry == nil || entry.Background == "explicit" || entry.Background == "on-request" {
			continue
		}
		out = append(out, SkillSuggestion{
			DiffSignal: s,
			Label:      entry.Label,
			Icon:       entry.Icon,
			AutoRun:    mode == "auto" && entry.Background == "auto" && smallEnough,
		})
	}
	return out
}

func joinList(parts []string) string {
	if len(parts) <= 1 {
		return strings.Join(parts, "")
	}
	return strings.Join(parts[:len(parts)-1], ", ") + " and " + parts[len(parts)-1]
}
