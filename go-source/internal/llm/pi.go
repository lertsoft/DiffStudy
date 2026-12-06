package llm

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"diffstudy-go/internal/harness"
)

// runPi checks which backend Pi will use, then runs it headless and read-only:
// no session, no MCP, project-local files ignored, prompt on stdin.
// model and effort are "" for Pi's own defaults.
func runPi(model, effort, prompt string) (string, error) {
	env := harness.ProcessEnv()

	selector := []string{"--model", model}
	if model == "" {
		selector = harness.PiDefaultSelector(env)
	}
	if selector == nil {
		return "", errors.New("pi has no default model, so DiffStudy cannot confirm which account it would use. " +
			"Pick one in pi with /model, or set DIFFSTUDY_MODEL=<provider>/<model>")
	}

	cmd, _ := harnessCmd(harness.Pi, append(append([]string{"auth", "check"}, selector...), "--json", "--no-refresh"))
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, _ := cmd.Output()

	var check harness.PiAuthCheck
	if err := json.Unmarshal(bytes.TrimSpace(out), &check); err != nil {
		return "", fmt.Errorf("pi auth check failed: %s", strings.TrimSpace(stderr.String()+string(out)))
	}
	if check.Status != "ready" {
		reason := check.Reason
		if reason == "" {
			reason = check.Status
		}
		return "", fmt.Errorf("pi is not signed in to '%s' (%s). Try authenticating first: pi", check.Provider, reason)
	}
	if violation := harness.PiBackendViolation(check, harness.EnvValue(env, "ANTHROPIC_OAUTH_TOKEN")); violation != "" {
		return "", errors.New(violation)
	}

	args := []string{"-p", "--no-session", "--no-approve", "--no-mcp", "--tools", "read,grep,find,ls"}
	if model != "" {
		args = append(args, "--model", model)
	}
	if effort != "" {
		args = append(args, "--thinking", effort)
	}
	return runCLIWithStdin(harness.Pi, args, prompt)
}
