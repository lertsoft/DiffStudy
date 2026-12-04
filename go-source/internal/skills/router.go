package skills

import (
	"regexp"
	"strings"
)

// QuestionRoute is where a free-form question goes: one skill, or Check.
type QuestionRoute struct {
	// Kind is "skill" or "check".
	Kind    string
	SkillID string
	Entry   *SkillEntry
	// Matched is the phrase in the question that selected the route.
	Matched string
}

// Label is the skill label, or "Check".
func (r QuestionRoute) Label() string {
	if r.Kind == "check" || r.Entry == nil {
		return "Check"
	}
	return r.Entry.Label
}

type routePattern struct {
	re *regexp.Regexp
	// group is the submatch that holds the matched phrase (0 for all of it);
	// Go has no lookahead, so trailing context is matched and left out.
	group int
}

type routeRule struct {
	target   string
	patterns []routePattern
	// Topic words only route when the question also asks for an assessment.
	topics []routePattern
}

func rp(pattern string) routePattern { return routePattern{re: regexp.MustCompile("(?i)" + pattern)} }

var assessmentIntent = regexp.MustCompile(`(?i)\b(?:check|audit|review|scan|find|look\s+for|any|is\s+there|are\s+there|risk\w*|safe|concern\w*|issues?|problems?|holes?|bugs?|wrong)\b`)

// Ordered by precedence, as in src/skills/router.ts.
var routeRules = []routeRule{
	{target: SocraticTutor, patterns: []routePattern{
		rp(`\b(?:teach|tutor|quiz|drill|test)\s+me\b`),
		rp(`\bhelp\s+me\s+(?:master|learn)\b`),
		rp(`\btest\s+my\s+(?:understanding|knowledge)\b`),
	}},
	{target: "check", patterns: []routePattern{
		rp(`\b(?:safe|ready|ok|okay|good)\s+to\s+(?:merge|ship|land|deploy|release)\b`),
		rp(`\b(?:can|should)\s+(?:i|we)\s+(?:merge|ship|land)\b`),
		rp(`\breview\s+(?:my|this|the)\s+(?:pr|pull\s+request|branch|changes?)\b`),
		rp(`\bpre[-\s]?merge\b`),
	}},
	{target: VisualizeDiff, patterns: []routePattern{
		rp(`\b(?:draw|illustrate|visuali[sz]e|sketch)\b`),
		rp(`\b(?:flow\s*chart|sequence\s+diagram)\b`),
		rp(`\b(?:diagram|figure|picture)\s+(?:of|for|showing)\b`),
		rp(`\b(?:show|give|make)\s+me\s+(?:a\s+)?(?:diagram|picture|visual)\b`),
	}},
	{target: SecurityAudit, patterns: []routePattern{
		rp(`\bis\s+(?:this|it|that)\s+(?:safe|secure)\b`),
		rp(`\b(?:insecure|unsafe)\b`),
		rp(`\b(?:leak\w*|expos\w*)\s+(?:secrets?|tokens?|credentials?|keys?|data)\b`),
	}, topics: []routePattern{
		rp(`\b(?:security|vulnerab\w*|exploit\w*)\b`),
		rp(`\b(?:injection|xss|csrf|ssrf|rce|path\s+traversal)\b`),
	}},
	{target: AuditStateMachines, patterns: []routePattern{
		rp(`\brace\s+conditions?\b`),
		{re: regexp.MustCompile(`(?i)\b((?:data\s+)?races?)\b[^a-z]*$`), group: 1},
		rp(`\b(?:can|could|will|might|is)\s+(?:this|it|that|there)\b[^?.!]{0,24}\brace\b`),
		rp(`\bracy\b`),
		rp(`\b(?:deadlock\w*|livelock\w*)\b`),
		rp(`\b(?:invalid|inconsistent|impossible)\s+states?\b`),
		rp(`\b(?:get|gets|getting|got)\s+stuck\b`),
		rp(`\b(?:double[-\s]submit|out\s+of\s+order)\b`),
	}, topics: []routePattern{
		rp(`\bstate\s+(?:machine|transition)s?\b`),
		rp(`\b(?:concurren\w*|idempoten\w*)\b`),
	}},
	{target: ExplainDiff, patterns: []routePattern{
		rp(`\bwalk\s+me\s+through\b`),
		rp(`\bstudy\s+guide\b`),
		rp(`\bstep[-\s]by[-\s]step\b`),
		rp(`\bdeep[-\s]dive\b`),
	}},
}

func (p routePattern) find(text string) (string, bool) {
	match := p.re.FindStringSubmatch(text)
	if match == nil {
		return "", false
	}
	return match[p.group], true
}

func matchRule(rule routeRule, text string) (string, bool) {
	for _, p := range rule.patterns {
		if m, ok := p.find(text); ok {
			return m, true
		}
	}
	if len(rule.topics) > 0 && assessmentIntent.MatchString(text) {
		for _, p := range rule.topics {
			if m, ok := p.find(text); ok {
				return m, true
			}
		}
	}
	return "", false
}

// RouteQuestion decides where a question goes, or nil for a plain answer.
// Slash commands are never routed.
func RouteQuestion(question string) *QuestionRoute {
	text := strings.TrimSpace(question)
	if text == "" || strings.HasPrefix(text, "/") {
		return nil
	}
	for _, rule := range routeRules {
		matched, ok := matchRule(rule, text)
		if !ok {
			continue
		}
		if rule.target == "check" {
			return &QuestionRoute{Kind: "check", Matched: matched}
		}
		if entry := GetSkillEntry(rule.target); entry != nil {
			return &QuestionRoute{Kind: "skill", SkillID: rule.target, Entry: entry, Matched: matched}
		}
	}
	return nil
}

// AdvertisedRoutes must each route to their target; tests enforce it.
var AdvertisedRoutes = []struct{ Phrase, Target string }{
	{"Is this safe?", SecurityAudit},
	{"Can this race?", AuditStateMachines},
	{"Quiz me", SocraticTutor},
	{"Walk me through it", ExplainDiff},
	{"Draw how this works", VisualizeDiff},
	{"Is this branch safe to merge?", "check"},
}
