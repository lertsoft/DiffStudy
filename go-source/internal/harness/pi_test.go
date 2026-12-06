package harness

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestPiBackendViolation(t *testing.T) {
	allowed := []PiAuthCheck{
		{Status: "ready", Provider: "anthropic", AuthType: "api_key"},
		{Status: "ready", Provider: "openai-codex", AuthType: "oauth"},
		{Status: "ready", Provider: "my-gateway", AuthType: "api_key"},
	}
	for _, check := range allowed {
		if got := PiBackendViolation(check, ""); got != "" {
			t.Errorf("%+v should be allowed, got %q", check, got)
		}
	}

	if got := PiBackendViolation(PiAuthCheck{Provider: "anthropic", AuthType: "oauth"}, ""); !strings.Contains(got, "Claude") {
		t.Errorf("Claude subscription login should be blocked, got %q", got)
	}
	if got := PiBackendViolation(PiAuthCheck{Provider: "anthropic", AuthType: "api_key"}, "sk-ant-oat-test"); !strings.Contains(got, "Claude") {
		t.Errorf("ANTHROPIC_OAUTH_TOKEN should be blocked, got %q", got)
	}
	if got := PiBackendViolation(PiAuthCheck{Provider: "google-antigravity", AuthType: "oauth"}, ""); !strings.Contains(got, "Google") {
		t.Errorf("Antigravity login should be blocked, got %q", got)
	}
}

func TestPiDefaultSelector(t *testing.T) {
	dir := t.TempDir()
	env := []string{"PI_CODING_AGENT_DIR=" + dir}

	if got := PiDefaultSelector(env); got != nil {
		t.Fatalf("no settings should give no selector, got %v", got)
	}

	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"defaultProvider":"my-gateway","defaultModel":"glm"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, want := PiDefaultSelector(env), []string{"--provider", "my-gateway"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}
