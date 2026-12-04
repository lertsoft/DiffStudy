package harness

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

// PiAuthCheck is the output of `pi auth check --json`, which never includes
// the credential itself.
type PiAuthCheck struct {
	Status   string `json:"status"`
	Provider string `json:"provider"`
	AuthType string `json:"authType"`
	Reason   string `json:"reason"`
}

// piGoogleSubscriptionProviders are Pi backends whose subscription logins
// Google only allows in its own CLIs. Current Pi releases have dropped them.
var piGoogleSubscriptionProviders = map[string]bool{
	"google-antigravity": true,
	"google-gemini-cli":  true,
}

// PiBackendViolation explains why DiffStudy must not run Pi on this backend,
// or returns "" when it may. Pi signs in to other providers itself: Anthropic
// only allows Claude subscription logins in Claude Code and its own apps, and
// Google only allows Antigravity and Gemini CLI logins in its own CLIs. Pi
// reports an ANTHROPIC_OAUTH_TOKEN from the environment as `api_key`, so that
// variable is checked directly.
func PiBackendViolation(check PiAuthCheck, anthropicOAuthToken string) string {
	if piGoogleSubscriptionProviders[check.Provider] {
		return fmt.Sprintf("pi is set to use a Google Antigravity or Gemini CLI login ('%s'). Google only allows "+
			"those logins in its own CLIs, so DiffStudy won't send requests through pi with it. Use the "+
			"'antigravity' provider, give pi a Gemini API key, or pick another model with DIFFSTUDY_MODEL.", check.Provider)
	}
	if check.Provider == "anthropic" && (check.AuthType != "api_key" || anthropicOAuthToken != "") {
		return "pi is set to use a Claude subscription login. Anthropic only allows Claude Free, Pro, Max, and Ultra " +
			"logins in Claude Code and its own apps, so DiffStudy won't send requests through pi with it. Use the " +
			"'claude-code' provider, give pi an Anthropic API key (and unset ANTHROPIC_OAUTH_TOKEN), or pick " +
			"another model with DIFFSTUDY_MODEL."
	}
	return ""
}

// PiDefaultSelector returns `pi auth check` arguments for Pi's configured
// default, read from Pi's settings file (not its credentials), or nil when Pi
// has no default.
func PiDefaultSelector(env []string) []string {
	provider, model := piDefaults(env)
	if provider != "" {
		return []string{"--provider", provider}
	}
	if model != "" {
		return []string{"--model", model}
	}
	return nil
}

// piDefaults reads Pi's default provider and model from its settings file
// (not its credentials); both are "" when it is unreadable.
func piDefaults(env []string) (provider, model string) {
	agentDir := envValue(env, "PI_CODING_AGENT_DIR")
	if agentDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", ""
		}
		agentDir = filepath.Join(home, ".pi", "agent")
	}
	b, err := os.ReadFile(filepath.Join(agentDir, "settings.json"))
	if err != nil {
		return "", ""
	}
	var settings struct {
		DefaultProvider string `json:"defaultProvider"`
		DefaultModel    string `json:"defaultModel"`
	}
	if json.Unmarshal(b, &settings) != nil {
		return "", ""
	}
	return settings.DefaultProvider, settings.DefaultModel
}

// EnvValue looks up key in a KEY=value environment list.
func EnvValue(env []string, key string) string { return envValue(env, key) }
