package harness

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// CommandOutput is what a probe command produced.
type CommandOutput struct {
	Code     int // -1 when the process did not exit normally
	Stdout   string
	Stderr   string
	TimedOut bool
	// NotFound means the binary could not be started at all.
	NotFound bool
}

// AuthMethod says how requests would be billed.
type AuthMethod string

const (
	AuthSubscription   AuthMethod = "subscription"
	AuthAPIKey         AuthMethod = "api_key"
	AuthCustomEndpoint AuthMethod = "custom_endpoint"
	AuthUnknownMethod  AuthMethod = "unknown"
)

// AuthStatus is whether the harness is signed in.
type AuthStatus string

const (
	Authenticated   AuthStatus = "authenticated"
	Unauthenticated AuthStatus = "unauthenticated"
	AuthUnknown     AuthStatus = "unknown"
)

// AuthProbe is the parsed result of a harness's auth check.
type AuthProbe struct {
	Status AuthStatus
	Method AuthMethod
	// Label is a short billing label such as "ChatGPT". Never an email, id, or token.
	Label string
	// Message explains the status when that is useful to the user.
	Message string
	// Warning is for a usable harness the user should still hear about.
	Warning string
	// BlockedReason is set when DiffStudy must not use the harness as configured.
	BlockedReason string
}

func (o CommandOutput) combined() string { return o.Stdout + "\n" + o.Stderr }

func parseJSONObject(text string) map[string]any {
	var obj map[string]any
	if json.Unmarshal([]byte(strings.TrimSpace(text)), &obj) != nil {
		return nil
	}
	return obj
}

var versionRe = regexp.MustCompile(`\bv?(\d+\.\d+\.\d+)`)

// ParseVersion returns the first X.Y.Z in a --version output; it also matches
// Cursor's 2026.11.22-<sha>.
func ParseVersion(output string) string {
	if m := versionRe.FindStringSubmatch(output); m != nil {
		return m[1]
	}
	return ""
}

// CompareVersions compares dotted versions numerically: negative, zero, or positive.
func CompareVersions(a, b string) int {
	left, right := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(left) || i < len(right); i++ {
		var l, r int
		if i < len(left) {
			l, _ = strconv.Atoi(left[i])
		}
		if i < len(right) {
			r, _ = strconv.Atoi(right[i])
		}
		if l != r {
			return l - r
		}
	}
	return 0
}

// ParseClaudeAuth reads `claude auth status --json`: { loggedIn, authMethod, apiProvider, ... }.
func ParseClaudeAuth(out CommandOutput, _ []string) AuthProbe {
	status := parseJSONObject(out.Stdout)
	loggedIn, ok := status["loggedIn"].(bool)
	if status == nil || !ok {
		return AuthProbe{Status: AuthUnknown, Message: "Could not read `claude auth status`."}
	}
	if !loggedIn {
		return AuthProbe{Status: Unauthenticated}
	}
	if apiProvider, _ := status["apiProvider"].(string); apiProvider != "" && apiProvider != "firstParty" {
		return AuthProbe{Status: Authenticated, Method: AuthCustomEndpoint, Label: "Claude via " + apiProvider}
	}
	if method, _ := status["authMethod"].(string); method == "api_key" {
		return AuthProbe{
			Status:  Authenticated,
			Method:  AuthAPIKey,
			Label:   "Anthropic API key",
			Warning: "Claude Code will bill an Anthropic API key (ANTHROPIC_API_KEY), not a Claude subscription.",
		}
	}
	return AuthProbe{Status: Authenticated, Method: AuthSubscription, Label: "Claude subscription"}
}

var (
	codexNotLoggedIn = regexp.MustCompile(`(?i)not logged in`)
	codexLoggedIn    = regexp.MustCompile(`(?i)logged in using (?:an? )?([^\n]+)`)
	apiKeyRe         = regexp.MustCompile(`(?i)api key`)
)

// ParseCodexLogin reads `codex login status`: "Logged in using ChatGPT",
// "Logged in using an API key", or "Not logged in".
func ParseCodexLogin(out CommandOutput, _ []string) AuthProbe {
	text := out.combined()
	if codexNotLoggedIn.MatchString(text) {
		return AuthProbe{Status: Unauthenticated}
	}
	if m := codexLoggedIn.FindStringSubmatch(text); m != nil {
		using := strings.TrimSpace(m[1])
		if apiKeyRe.MatchString(using) {
			return AuthProbe{Status: Authenticated, Method: AuthAPIKey, Label: "OpenAI API key"}
		}
		return AuthProbe{Status: Authenticated, Method: AuthSubscription, Label: using}
	}
	if out.Code != 0 {
		return AuthProbe{Status: Unauthenticated}
	}
	return AuthProbe{Status: AuthUnknown, Message: "Could not read `codex login status`."}
}

// ParseCursorStatus reads `agent status --format json`. Only the sign-in fields
// are read; the output also carries the account email and names, which
// DiffStudy never keeps. isCursor is false when the output is not Cursor's.
func ParseCursorStatus(out CommandOutput, env []string) (probe AuthProbe, isCursor bool) {
	status := parseJSONObject(out.Stdout)
	authenticated, ok := status["isAuthenticated"].(bool)
	if status == nil || !ok {
		return AuthProbe{Status: AuthUnknown}, false
	}
	if !authenticated {
		return AuthProbe{Status: Unauthenticated}, true
	}
	if envValue(env, "CURSOR_API_KEY") != "" {
		return AuthProbe{Status: Authenticated, Method: AuthAPIKey, Label: "CURSOR_API_KEY"}, true
	}
	return AuthProbe{Status: Authenticated, Method: AuthSubscription, Label: "Cursor account"}, true
}

func parseCursorAuth(out CommandOutput, env []string) AuthProbe {
	probe, _ := ParseCursorStatus(out, env)
	return probe
}

var agySignInRe = regexp.MustCompile(`(?i)sign in|log in|not authenticated|authentication required`)

// ParseAgyUsage reads `agy usage`: exit 0 with quota when signed in, 1 with
// "Please sign in" when not.
func ParseAgyUsage(out CommandOutput, _ []string) AuthProbe {
	if out.Code == 0 {
		return AuthProbe{Status: Authenticated, Method: AuthSubscription, Label: "Google account"}
	}
	if agySignInRe.MatchString(out.combined()) {
		return AuthProbe{Status: Unauthenticated}
	}
	return AuthProbe{Status: AuthUnknown, Message: "Antigravity is installed. Google sign-in could not be checked."}
}

// ParsePiAuth reads `pi auth check --json`, plus the terms check for the
// backend Pi would use.
func ParsePiAuth(out CommandOutput, env []string) AuthProbe {
	var check PiAuthCheck
	if json.Unmarshal([]byte(strings.TrimSpace(out.Stdout)), &check) != nil || check.Status == "" || check.Provider == "" {
		return AuthProbe{Status: AuthUnknown, Message: "Could not read `pi auth check`."}
	}
	if check.Status != "ready" {
		reason := check.Reason
		if reason == "" {
			reason = check.Status
		}
		return AuthProbe{Status: Unauthenticated, Message: fmt.Sprintf("pi has no usable credentials for '%s' (%s).", check.Provider, reason)}
	}
	method, kind := AuthUnknownMethod, "credentials"
	switch check.AuthType {
	case "api_key":
		method, kind = AuthAPIKey, "API key"
	case "oauth":
		method, kind = AuthSubscription, "account login"
	}
	return AuthProbe{
		Status:        Authenticated,
		Method:        method,
		Label:         check.Provider + " " + kind,
		BlockedReason: PiBackendViolation(check, envValue(env, "ANTHROPIC_OAUTH_TOKEN")),
	}
}
