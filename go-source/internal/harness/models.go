package harness

import (
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"diffstudy-go/internal/config"
)

// ModelOption is one model in a ModelList. Default is set on the model the
// provider uses when none is chosen; Efforts lists its thinking levels when the
// provider says.
type ModelOption struct {
	ID      string   `json:"id"`
	Label   string   `json:"label,omitempty"`
	Default bool     `json:"default,omitempty"`
	Efforts []string `json:"efforts,omitempty"`
}

// ModelList is what the web model picker offers. Source is "cli" (asked the
// CLI), "api" (asked the API or local server), "builtin" (DiffStudy's own
// list) or "none" (type a model id); Error says why the models could not be listed.
type ModelList struct {
	Models []ModelOption `json:"models"`
	Source string        `json:"source"`
	Error  string        `json:"error,omitempty"`
}

const modelListTimeout = 20 * time.Second

// Zero-width characters some CLIs pad their tables with.
var invisible = strings.NewReplacer("\u200b", "", "\u200c", "", "\u200d", "", "\u2060", "", "\ufeff", "")

func cleanLine(text string) string {
	return strings.TrimSpace(invisible.Replace(text))
}

var (
	cursorModelLine = regexp.MustCompile(`^([A-Za-z0-9][\w.:/\-\[\]=,]*)\s+-\s+(.+)$`)
	defaultSuffix   = regexp.MustCompile(`(?i)\s*\(default\)\s*$`)
	agyModelLine    = regexp.MustCompile(`(?i)^([a-z0-9][\w.:/\-]*)(?:\s+[-–]\s+(.+))?$`)
	agyBullet       = regexp.MustCompile(`^[-*•]\s+`)
)

// ParseCursorModels reads `agent models`: "id - Name" lines, the default one
// ending in "(default)".
func ParseCursorModels(stdout string) []ModelOption {
	models := []ModelOption{}
	for _, raw := range strings.Split(stdout, "\n") {
		m := cursorModelLine.FindStringSubmatch(cleanLine(raw))
		if m == nil {
			continue
		}
		models = append(models, ModelOption{ID: m[1], Label: strings.TrimSpace(defaultSuffix.ReplaceAllString(m[2], "")), Default: defaultSuffix.MatchString(m[2])})
	}
	return models
}

// ParseCodexModels reads `codex debug models` (JSON). Hidden models are left
// out; configured is config.toml's `model`.
func ParseCodexModels(stdout, configured string) []ModelOption {
	type codexModel struct {
		Slug        string  `json:"slug"`
		DisplayName string  `json:"display_name"`
		Visibility  string  `json:"visibility"`
		Priority    float64 `json:"priority"`
		Levels      []struct {
			Effort string `json:"effort"`
		} `json:"supported_reasoning_levels"`
	}
	var parsed struct {
		Models []codexModel `json:"models"`
	}
	if json.Unmarshal([]byte(stdout), &parsed) != nil {
		return []ModelOption{}
	}
	listed := []codexModel{}
	for _, m := range parsed.Models {
		if m.Slug != "" && m.Visibility != "hide" {
			listed = append(listed, m)
		}
	}
	slices.SortStableFunc(listed, func(a, b codexModel) int { return cmp.Compare(a.Priority, b.Priority) })
	defaultSlug := ""
	for _, m := range listed {
		if m.Slug == configured {
			defaultSlug = configured
		}
	}
	if defaultSlug == "" && len(listed) > 0 {
		defaultSlug = listed[0].Slug
	}
	models := make([]ModelOption, 0, len(listed))
	for _, m := range listed {
		option := ModelOption{ID: m.Slug, Label: m.DisplayName, Default: m.Slug == defaultSlug}
		for _, level := range m.Levels {
			if level.Effort != "" {
				option.Efforts = append(option.Efforts, level.Effort)
			}
		}
		models = append(models, option)
	}
	return models
}

// ParsePiModels reads `pi --list-models`: a table of provider and model; ids
// are provider/model.
func ParsePiModels(stdout, defaultProvider, defaultModel string) []ModelOption {
	models := []ModelOption{}
	lines := strings.Split(stdout, "\n")
	for _, raw := range lines[min(1, len(lines)):] {
		fields := strings.Fields(cleanLine(raw))
		if len(fields) < 2 {
			continue
		}
		provider, model := fields[0], fields[1]
		models = append(models, ModelOption{
			ID:      provider + "/" + model,
			Label:   model + " (" + provider + ")",
			Default: provider == defaultProvider && model == defaultModel,
		})
	}
	return models
}

// ParseAgyModels reads `agy models`: one model per line, optionally
// "id - Name"; status lines are skipped.
func ParseAgyModels(stdout string) []ModelOption {
	models := []ModelOption{}
	for _, raw := range strings.Split(stdout, "\n") {
		line := agyBullet.ReplaceAllString(cleanLine(raw), "")
		m := agyModelLine.FindStringSubmatch(line)
		if m == nil || !strings.ContainsAny(m[1], "-.0123456789") {
			continue
		}
		models = append(models, ModelOption{ID: m[1], Label: strings.TrimSpace(m[2])})
	}
	return models
}

// claudeAliases: Claude Code takes aliases for the latest models, or a full model name.
var claudeAliases = []ModelOption{
	{ID: "opus", Label: "Latest Opus"},
	{ID: "sonnet", Label: "Latest Sonnet"},
	{ID: "haiku", Label: "Latest Haiku"},
}

func codexConfiguredModel(env []string) string {
	dir := envValue(env, "CODEX_HOME")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		dir = filepath.Join(home, ".codex")
	}
	b, err := os.ReadFile(filepath.Join(dir, "config.toml"))
	if err != nil {
		return ""
	}
	// Only top-level keys count; a [profile] table can set its own model.
	top := regexp.MustCompile(`(?m)^\s*\[`).Split(string(b), 2)[0]
	if m := regexp.MustCompile(`(?m)^\s*model\s*=\s*"([^"]+)"`).FindStringSubmatch(top); m != nil {
		return m[1]
	}
	return ""
}

var modelListArgs = map[ID][]string{
	CursorCLI:   {"models"},
	Codex:       {"debug", "models"},
	Pi:          {"--list-models"},
	Antigravity: {"models"},
}

// ListModels lists the models a provider offers, for the web model picker.
// CLIs are asked directly, and API keys and local servers through their model list.
func ListModels(provider config.LLMProvider, deps ProbeDeps) ModelList {
	// The harness environment drops API keys loaded from the config file; an
	// API listing needs them, as the chat client does.
	apiEnv := deps.Env
	if apiEnv == nil {
		apiEnv = os.Environ()
	}
	deps = deps.withDefaults()
	id := ID(provider)
	if id == ClaudeCode {
		return ModelList{Models: claudeAliases, Source: "builtin"}
	}
	if args, ok := modelListArgs[id]; ok {
		command := Command(id)
		binary := deps.Find(command)
		if binary == "" {
			return ModelList{Models: []ModelOption{}, Source: "none", Error: command + " is not installed."}
		}
		out := runProbe(deps, binary, args, modelListTimeout)
		if out.NotFound {
			return ModelList{Models: []ModelOption{}, Source: "none", Error: command + " is not installed."}
		}
		if out.TimedOut {
			return ModelList{Models: []ModelOption{}, Source: "none", Error: "Timed out listing models."}
		}
		var models []ModelOption
		if out.Code == 0 {
			switch id {
			case CursorCLI:
				models = ParseCursorModels(out.Stdout)
			case Codex:
				models = ParseCodexModels(out.Stdout, codexConfiguredModel(deps.Env))
			case Pi:
				p, m := piDefaults(deps.Env)
				models = ParsePiModels(out.Stdout, p, m)
			case Antigravity:
				models = ParseAgyModels(out.Stdout)
			}
		}
		if len(models) > 0 {
			return ModelList{Models: models, Source: "cli"}
		}
		detail := firstLine(out.Stderr)
		if detail == "" {
			detail = firstLine(out.Stdout)
		}
		if detail == "" {
			detail = "The CLI listed no models."
		}
		return ModelList{Models: []ModelOption{}, Source: "none", Error: detail}
	}
	if config.IsCLIProvider(string(provider)) {
		return ModelList{Models: []ModelOption{}, Source: "none"}
	}
	return ListAPIModels(apiConfigFor(provider, apiEnv), nil)
}
