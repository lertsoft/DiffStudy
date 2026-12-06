package llm

import (
	"sort"
	"strings"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/harness"
)

// ExitNotConfigured is the exit status when no model is set up (sysexits EX_CONFIG).
const ExitNotConfigured = 78

// FoundHarness is an installed coding-agent CLI, as the notice lists it.
type FoundHarness struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status"`
	Usable bool   `json:"usable"`
}

// UnavailableNotice is what every surface says when DiffStudy's own model is
// not set up, from one source so the surfaces never drift apart.
type UnavailableNotice struct {
	Title      string         `json:"title"`
	Reason     string         `json:"reason,omitempty"`
	Found      []FoundHarness `json:"found"`
	FoundLine  *string        `json:"foundLine"`
	Fix        string         `json:"fix"`
	FixCommand string         `json:"fixCommand"`
	// Matched is "Matched Security check, not run" for routed questions.
	Matched string `json:"matched,omitempty"`
	// BriefCommand rebuilds the brief for the user's AI app.
	BriefCommand string `json:"briefCommand,omitempty"`
}

func joinList(parts []string) string {
	if len(parts) <= 1 {
		return strings.Join(parts, "")
	}
	return strings.Join(parts[:len(parts)-1], ", ") + " and " + parts[len(parts)-1]
}

// UnavailableReason is why the chosen provider cannot run, or "" when nothing was set up.
func UnavailableReason(cfg config.Config) string {
	if cfg.ProviderSource != "chosen" {
		return ""
	}
	if envKey := config.GetProviderEnvKey(cfg.Provider); envKey != "" {
		return string(cfg.Provider) + " is selected, but " + envKey + " is not set."
	}
	return ""
}

// NoticeFromSnapshots builds the notice from harness snapshots.
func NoticeFromSnapshots(snapshots []harness.Snapshot, cfg config.Config) UnavailableNotice {
	found := make([]FoundHarness, 0)
	for _, s := range snapshots {
		if !s.Installed {
			continue
		}
		found = append(found, FoundHarness{
			ID:     string(s.ID),
			Name:   s.DisplayName,
			Status: harness.DescribeAuth(s),
			Usable: s.Status == harness.StatusReady && s.Usable(),
		})
	}
	sort.SliceStable(found, func(a, b int) bool { return found[a].Usable && !found[b].Usable })

	notice := UnavailableNotice{
		Title:      "No AI provider is set up yet.",
		Reason:     UnavailableReason(cfg),
		Found:      found,
		Fix:        "Set one up: diffstudy config",
		FixCommand: "diffstudy config",
	}
	if len(found) > 0 {
		phrases := make([]string, len(found))
		anyUsable := false
		for i, h := range found {
			phrases[i] = h.Name + " (" + h.Status + ")"
			anyUsable = anyUsable || h.Usable
		}
		line := "Found " + joinList(phrases) + "."
		notice.FoundLine = &line
		if anyUsable {
			notice.Fix = "Use one of them: diffstudy config"
		}
	}
	return notice
}

// BuildUnavailableNotice probes the coding-agent CLIs (cached, refreshed in
// the background) and builds the notice.
func BuildUnavailableNotice(cfg config.Config) UnavailableNotice {
	snapshots := []harness.Snapshot{}
	func() {
		defer func() { _ = recover() }()
		snapshots = harness.GetSnapshots(harness.GetOptions{StaleWhileRevalidate: true})
	}()
	return NoticeFromSnapshots(snapshots, cfg)
}

// FormatUnavailable is the notice as lines of text. Surface is "cli" or
// "mcp"; fallback is the brief that does the job without DiffStudy's model.
func FormatUnavailable(n UnavailableNotice, surface, fallback, matched string) string {
	lines := []string{n.Title}
	if matched != "" {
		lines = append(lines, matched)
	}
	if n.Reason != "" {
		lines = append(lines, n.Reason)
	}
	if n.FoundLine != nil && *n.FoundLine != "" {
		lines = append(lines, *n.FoundLine)
	}
	lines = append(lines, n.Fix)
	if fallback != "" {
		if surface == "mcp" {
			lines = append(lines, "Build it yourself instead: "+fallback)
		} else {
			lines = append(lines, "Or let your AI app do it: "+fallback)
		}
	}
	return strings.Join(lines, "\n")
}
