// Package netguard holds binding and origin rules for DiffStudy's HTTP server.
//
// The server hands out the contents of local git repositories, can switch
// branches, and can spend the operator's LLM plan, so it defaults to
// loopback-only binding and rejects browser origins that are not loopback.
// Without the origin check a page the user merely visits could reach the
// server via DNS rebinding.
package netguard

import (
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strings"
)

// DefaultBindHost is used unless the operator opts into something wider.
const DefaultBindHost = "127.0.0.1"

var ipv4Loopback = regexp.MustCompile(`^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$`)

// IsLoopbackHostname reports whether hostname only reaches this machine.
func IsLoopbackHostname(hostname string) bool {
	host := strings.ToLower(strings.TrimSuffix(strings.TrimPrefix(hostname, "["), "]"))
	return host == "localhost" || strings.HasSuffix(host, ".localhost") || host == "::1" || ipv4Loopback.MatchString(host)
}

// ResolveBindHost picks the address to bind: an explicit value, then
// $DIFFSTUDY_HOST, then loopback.
func ResolveBindHost(explicit string) string {
	if h := strings.TrimSpace(explicit); h != "" {
		return h
	}
	if h := strings.TrimSpace(os.Getenv("DIFFSTUDY_HOST")); h != "" {
		return h
	}
	return DefaultBindHost
}

// ParseAllowedOrigins splits a comma-separated origin allowlist, e.g.
// $DIFFSTUDY_ALLOWED_ORIGINS. A single "*" entry disables origin checking.
func ParseAllowedOrigins(raw string) []string {
	var origins []string
	for _, origin := range strings.Split(raw, ",") {
		if origin = strings.TrimSpace(origin); origin != "" {
			origins = append(origins, origin)
		}
	}
	return origins
}

// DefaultAllowedOrigins reads $DIFFSTUDY_ALLOWED_ORIGINS.
func DefaultAllowedOrigins() []string {
	return ParseAllowedOrigins(os.Getenv("DIFFSTUDY_ALLOWED_ORIGINS"))
}

// IsOriginAllowed decides whether a request's Origin may talk to the server.
// Loopback origins are always allowed so the bundled web UI keeps working.
// Requests with no Origin are allowed because non-browser clients (curl, the
// CLI) send none, and browsers always do for the cross-origin requests this
// guard exists to stop.
func IsOriginAllowed(origin string, allowed []string) bool {
	if origin == "" {
		return true
	}
	for _, entry := range allowed {
		if entry == "*" || entry == origin {
			return true
		}
	}
	// Sandboxed iframes and file:// pages send the opaque origin "null".
	if origin == "null" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	return IsLoopbackHostname(u.Hostname())
}

// AssertHarnessNotExposed refuses to serve a subscription harness beyond
// loopback. Claude, ChatGPT/Codex, Antigravity and Cursor plans, used directly
// or through Pi, may only serve the subscriber's own requests, and the server
// has no authentication, so a wider binding would let anyone who can reach it
// spend the operator's plan. API-key and local-model providers are unaffected.
func AssertHarnessNotExposed(hostname string, provider string, useCLI bool) error {
	if IsLoopbackHostname(hostname) || !useCLI {
		return nil
	}
	return fmt.Errorf("refusing to bind %s: the '%s' provider runs your personal subscription, which its terms "+
		"limit to your own use. Keep the default loopback binding, or switch to an API-key provider (openai, "+
		"anthropic, google) or a local model (ollama, lmstudio) to serve DiffStudy on a network", hostname, provider)
}
