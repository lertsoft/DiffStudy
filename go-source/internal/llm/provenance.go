package llm

import (
	"fmt"
	"strconv"
	"strings"

	"diffstudy-go/internal/config"
)

// TokenUsage is input and output token counts, as every surface shows them.
type TokenUsage struct {
	InputTokens  int `json:"inputTokens"`
	OutputTokens int `json:"outputTokens"`
}

func usageNumber(usage map[string]any, keys ...string) (int, bool) {
	for _, key := range keys {
		if v, ok := usage[key].(float64); ok {
			return int(v), true
		}
	}
	return 0, false
}

// Tokens normalizes the provider's usage block, or nil when it has none.
func (r LLMResponse) Tokens() *TokenUsage {
	if r.Usage == nil {
		return nil
	}
	in, okIn := usageNumber(r.Usage, "prompt_tokens", "input_tokens", "inputTokens", "promptTokenCount")
	out, okOut := usageNumber(r.Usage, "completion_tokens", "output_tokens", "outputTokens", "candidatesTokenCount")
	if !okIn && !okOut {
		return nil
	}
	return &TokenUsage{InputTokens: in, OutputTokens: out}
}

// Provenance is where a result came from, shown under every model answer.
type Provenance struct {
	Provider   string      `json:"provider"`
	Model      string      `json:"model"`
	DurationMs *int64      `json:"durationMs,omitempty"`
	Cached     bool        `json:"cached"`
	Usage      *TokenUsage `json:"usage,omitempty"`
	// Text is the one-line form: `codex/codex · 41s · 12.3k in / 3.1k out`.
	Text string `json:"text"`
}

// ProvenanceFrom builds provenance for a result; cached results carry no
// duration or usage. durationMs < 0 means unknown.
func ProvenanceFrom(cfg config.Config, cached bool, usage *TokenUsage, durationMs int64) Provenance {
	p := Provenance{Provider: string(cfg.Provider), Model: config.EffectiveModel(cfg), Cached: cached}
	if !cached {
		if durationMs >= 0 {
			d := durationMs
			p.DurationMs = &d
		}
		p.Usage = usage
	}
	p.Text = FormatProvenance(p)
	return p
}

func formatTokens(count int) string {
	if count >= 1000 {
		return strconv.FormatFloat(float64(count)/1000, 'f', 1, 64) + "k"
	}
	return strconv.Itoa(count)
}

func formatDuration(ms int64) string {
	if ms < 1000 {
		return fmt.Sprintf("%dms", ms)
	}
	seconds := (ms + 500) / 1000
	if seconds < 60 {
		return fmt.Sprintf("%ds", seconds)
	}
	return fmt.Sprintf("%dm %ds", seconds/60, seconds%60)
}

// FormatProvenance is `provider/model · 41s · 12.3k in / 3.1k out` or `provider/model · cached`.
func FormatProvenance(p Provenance) string {
	parts := []string{p.Provider}
	if p.Model != "" {
		parts[0] += "/" + p.Model
	}
	if p.Cached {
		parts = append(parts, "cached")
	} else if p.DurationMs != nil {
		parts = append(parts, formatDuration(*p.DurationMs))
	}
	if p.Usage != nil {
		parts = append(parts, fmt.Sprintf("%s in / %s out", formatTokens(p.Usage.InputTokens), formatTokens(p.Usage.OutputTokens)))
	}
	return strings.Join(parts, " · ")
}
