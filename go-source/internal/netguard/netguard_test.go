package netguard

import (
	"strings"
	"testing"
)

func TestIsLoopbackHostname(t *testing.T) {
	for _, host := range []string{"localhost", "LOCALHOST", "app.localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]"} {
		if !IsLoopbackHostname(host) {
			t.Errorf("%q should be loopback", host)
		}
	}
	for _, host := range []string{"example.com", "notlocalhost", "localhost.evil.com", "128.0.0.1", "10.0.0.1", "0.0.0.0", ""} {
		if IsLoopbackHostname(host) {
			t.Errorf("%q should be remote", host)
		}
	}
}

func TestIsOriginAllowed(t *testing.T) {
	if !IsOriginAllowed("", nil) {
		t.Error("requests without Origin (curl, the CLI) must be allowed")
	}
	if !IsOriginAllowed("http://localhost:3000", nil) || !IsOriginAllowed("http://127.0.0.1:3000", nil) {
		t.Error("loopback origins must be allowed so the web UI works")
	}
	for _, origin := range []string{"https://evil.example", "http://rebind.evil.example:3000", "null", "not a url"} {
		if IsOriginAllowed(origin, nil) {
			t.Errorf("%q must be rejected", origin)
		}
	}
	if !IsOriginAllowed("https://trusted.example", []string{"https://trusted.example"}) || IsOriginAllowed("https://trusted.example.evil.com", []string{"https://trusted.example"}) {
		t.Error("the allowlist must match exactly")
	}
	if !IsOriginAllowed("https://evil.example", []string{"*"}) {
		t.Error("a * entry disables the check")
	}
}

func TestResolveBindHost(t *testing.T) {
	t.Setenv("DIFFSTUDY_HOST", "")
	if got := ResolveBindHost(""); got != "127.0.0.1" {
		t.Errorf("default bind host = %q", got)
	}
	t.Setenv("DIFFSTUDY_HOST", "0.0.0.0")
	if ResolveBindHost("") != "0.0.0.0" || ResolveBindHost("127.0.0.1") != "127.0.0.1" {
		t.Error("DIFFSTUDY_HOST should apply unless an explicit host is given")
	}
	if got := ParseAllowedOrigins(" https://a.example, ,https://b.example "); len(got) != 2 {
		t.Errorf("ParseAllowedOrigins = %v", got)
	}
}

func TestAssertHarnessNotExposed(t *testing.T) {
	if err := AssertHarnessNotExposed("127.0.0.1", "claude-code", true); err != nil {
		t.Errorf("loopback must be allowed: %v", err)
	}
	if err := AssertHarnessNotExposed("0.0.0.0", "claude-code", true); err == nil || !strings.Contains(err.Error(), "refusing to bind 0.0.0.0") {
		t.Errorf("a subscription CLI on the network must be refused, got %v", err)
	}
	if err := AssertHarnessNotExposed("0.0.0.0", "anthropic", false); err != nil {
		t.Errorf("API-key providers may bind wider: %v", err)
	}
}
