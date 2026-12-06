package llm

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/harness"
)

type ChatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type LLMResponse struct {
	Content string         `json:"content"`
	Usage   map[string]any `json:"usage,omitempty"`
}

type Client struct {
	cfg        config.Config
	httpClient *http.Client
}

func NewClient(cfg config.Config) *Client {
	return &Client{cfg: cfg, httpClient: &http.Client{Timeout: requestTimeout}}
}

func (c *Client) CacheIdentity() string {
	return config.ModelCacheIdentity(c.cfg)
}

func (c *Client) Chat(messages []ChatMessage) (LLMResponse, error) {
	if c.cfg.UseCLI {
		return c.chatCLI(messages)
	}
	if c.cfg.Model == "" {
		model, err := harness.ResolveDefaultModel(c.cfg, nil)
		if err != nil {
			return LLMResponse{}, err
		}
		resolved := *c
		resolved.cfg.Model = model
		return resolved.chatAPI(messages)
	}
	return c.chatAPI(messages)
}

func (c *Client) chatAPI(messages []ChatMessage) (LLMResponse, error) {
	switch c.cfg.Provider {
	case config.ProviderOpenAI, config.ProviderOllama, config.ProviderLMStudio:
		return c.chatOpenAICompat(messages)
	case config.ProviderAnthropic:
		return c.chatAnthropic(messages)
	case config.ProviderGoogle:
		return c.chatGoogle(messages)
	default:
		return LLMResponse{}, fmt.Errorf("unknown provider: %s", c.cfg.Provider)
	}
}

func (c *Client) StreamChat(messages []ChatMessage) (<-chan string, <-chan error) {
	chunks := make(chan string)
	errs := make(chan error, 1)
	go func() {
		defer close(chunks)
		defer close(errs)
		resp, err := c.Chat(messages)
		if err != nil {
			errs <- err
			return
		}
		for _, tok := range strings.Fields(resp.Content) {
			chunks <- tok + " "
		}
	}()
	return chunks, errs
}

func (c *Client) chatCLI(messages []ChatMessage) (LLMResponse, error) {
	system := ""
	var sb strings.Builder
	for _, m := range messages {
		if m.Role == "system" {
			system = m.Content
			continue
		}
		role := "User"
		if m.Role == "assistant" {
			role = "Assistant"
		}
		sb.WriteString(role + ": " + m.Content + "\n\n")
	}
	prompt := sb.String()
	if system != "" {
		prompt = system + "\n\n" + prompt
	}

	// Each harness runs unmodified, headless and read-only, with the prompt on
	// stdin. DiffStudy never reads or replays a harness's login.
	args := harnessArgs(c.cfg)
	switch c.cfg.Provider {
	case config.ProviderClaude:
		out, err := runCLIWithStdin(harness.ClaudeCode, args, prompt)
		return LLMResponse{Content: out}, err
	case config.ProviderCursor:
		out, err := runCLIWithStdin(harness.CursorCLI, append(append([]string{}, args...), "--output-format", "text"), prompt)
		if err != nil && strings.Contains(strings.ToLower(err.Error()), "output-format") {
			out, err = runCLIWithStdin(harness.CursorCLI, args, prompt)
		}
		return LLMResponse{Content: out}, err
	case config.ProviderCodex:
		out, err := runCLIWithStdin(harness.Codex, args, prompt)
		return LLMResponse{Content: out}, err
	case config.ProviderAntigravity:
		out, err := runCLIWithStdin(harness.Antigravity, args, prompt)
		return LLMResponse{Content: out}, err
	case config.ProviderPi:
		out, err := runPi(config.ExplicitCLIModel(c.cfg), config.ExplicitEffort(c.cfg), prompt)
		return LLMResponse{Content: out}, err
	default:
		return LLMResponse{}, fmt.Errorf("unsupported CLI provider: %s", c.cfg.Provider)
	}
}

// harnessArgs are the arguments for a headless run of the provider's CLI,
// with the chosen model and thinking level when there are any. Pi builds its
// own (see runPi); Cursor's `--output-format` is added by the caller.
func harnessArgs(cfg config.Config) []string {
	model, effort := config.ExplicitCLIModel(cfg), config.ExplicitEffort(cfg)
	flag := func(name, value string) []string {
		if value == "" {
			return nil
		}
		return []string{name, value}
	}
	switch cfg.Provider {
	case config.ProviderClaude:
		return slices.Concat([]string{"-p", "--tools", "Read,Glob,Grep", "--no-session-persistence"}, flag("--model", model), flag("--effort", effort))
	case config.ProviderCursor:
		// `--trust` only covers the empty harness workdir; headless runs
		// otherwise stop at the workspace trust prompt.
		return slices.Concat([]string{"-p", "--trust", "--mode", "ask"}, flag("--model", model))
	case config.ProviderCodex:
		var reasoning []string
		if effort != "" {
			reasoning = []string{"-c", `model_reasoning_effort="` + effort + `"`}
		}
		return slices.Concat([]string{"exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral"}, flag("--model", model), reasoning, []string{"-"})
	case config.ProviderAntigravity:
		return slices.Concat([]string{"--disable-slash-commands", "--output-format", "text"}, flag("--model", model), flag("--effort", effort))
	}
	return nil
}

// harnessCmd prepares a harness process in the scratch workdir with the
// repaired PATH. exec.Command looks names up on this process's PATH, not
// cmd.Env's, so the binary is resolved on the repaired PATH first.
func harnessCmd(id harness.ID, args []string) (*exec.Cmd, string) {
	command := harness.Command(id)
	binary := harness.FindOnHarnessPath(command)
	if binary == "" {
		binary = command
	}
	cmd := exec.Command(binary, args...)
	cmd.Dir = harness.Workdir()
	cmd.Env = harness.ProcessEnv()
	return cmd, command
}

func runCLIWithStdin(id harness.ID, args []string, input string) (string, error) {
	cmd, command := harnessCmd(id, args)
	if input != "" {
		cmd.Stdin = strings.NewReader(input)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = strings.TrimSpace(string(out))
		}
		if detail == "" {
			detail = err.Error()
		}
		hint := authHint(id, detail)
		diagnosis := harness.DiagnoseFailure(id, detail, harness.DiagnoseOptions{SkipSignIn: hint != ""})
		if diagnosis != "" {
			diagnosis = "\n" + diagnosis
		}
		return "", fmt.Errorf("%s failed: %s%s%s", command, detail, hint, diagnosis)
	}
	return strings.TrimSpace(string(out)), nil
}

var authFailurePatterns = []string{"auth", "login", "unauthorized", "not logged", "credential", "api key", "forbidden"}

// authHint returns the harness's login command and tips when output looks
// like an authentication failure, or "".
func authHint(id harness.ID, output string) string {
	lower := strings.ToLower(output)
	matched := false
	for _, pattern := range authFailurePatterns {
		if strings.Contains(lower, pattern) {
			matched = true
			break
		}
	}
	command := config.GetCLIAuthCommand(config.LLMProvider(id))
	tips := config.GetCLIAuthHint(config.LLMProvider(id))
	if !matched || (len(command) == 0 && len(tips) == 0) {
		return ""
	}
	var lines []string
	if len(command) > 0 {
		lines = append(lines, "Try authenticating first: "+strings.Join(command, " "))
	}
	lines = append(lines, tips...)
	return "\n" + strings.Join(lines, "\n")
}

// apiError is "<status> <message>", like the provider SDKs the TypeScript
// build uses, instead of the raw JSON error body. OpenAI, Anthropic and Google
// all put the message at error.message.
func apiError(status int, body []byte) error {
	var parsed struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	message := strings.TrimSpace(string(body))
	if json.Unmarshal(body, &parsed) == nil && strings.TrimSpace(parsed.Error.Message) != "" {
		message = strings.TrimSpace(parsed.Error.Message)
	}
	if message == "" {
		message = http.StatusText(status)
	}
	return fmt.Errorf("%d %s", status, message)
}

// sdkBaseURL is the base URL the provider's TypeScript SDK would use: the
// trimmed environment variable (OPENAI_BASE_URL, ANTHROPIC_BASE_URL), else the
// public API.
func sdkBaseURL(envKey, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(envKey)); value != "" {
		return value
	}
	return fallback
}

// joinURL joins a base URL and a path the way the SDKs do, dropping one
// doubled slash.
func joinURL(base, path string) string {
	return strings.TrimSuffix(base, "/") + path
}

var openAIReasoning = regexp.MustCompile(`(?i)^(o\d|gpt-([5-9]|\d{2,}))`)

func (c *Client) chatOpenAICompat(messages []ChatMessage) (LLMResponse, error) {
	url := joinURL(sdkBaseURL("OPENAI_BASE_URL", "https://api.openai.com/v1"), "/chat/completions")
	if c.cfg.Provider == config.ProviderOllama || c.cfg.Provider == config.ProviderLMStudio {
		url = joinURL(c.cfg.BaseURL, "/chat/completions")
	}

	payload := map[string]any{"model": c.cfg.Model, "messages": messages}
	// OpenAI's reasoning models (o-series, GPT-5 and later) reject
	// `temperature` and `max_tokens`; they take `max_completion_tokens` instead.
	if c.cfg.Provider == config.ProviderOpenAI && openAIReasoning.MatchString(c.cfg.Model) {
		payload["max_completion_tokens"] = c.cfg.MaxTokens
	} else {
		payload["temperature"] = c.cfg.Temperature
		payload["max_tokens"] = c.cfg.MaxTokens
	}
	body, _ := json.Marshal(payload)
	headers := map[string]string{"Content-Type": "application/json"}
	if c.cfg.Provider == config.ProviderOpenAI {
		headers["Authorization"] = "Bearer " + c.cfg.APIKey
	}

	status, respBody, err := c.postWithRetries(url, body, headers)
	if err != nil {
		return LLMResponse{}, err
	}
	if status >= 300 {
		return LLMResponse{}, apiError(status, respBody)
	}
	var parsed struct {
		Choices []struct {
			Message ChatMessage `json:"message"`
		} `json:"choices"`
		Usage map[string]any `json:"usage"`
	}
	if err := json.Unmarshal(respBody, &parsed); err != nil {
		return LLMResponse{}, err
	}
	if len(parsed.Choices) == 0 {
		return LLMResponse{}, fmt.Errorf("empty response")
	}
	return LLMResponse{Content: parsed.Choices[0].Message.Content, Usage: parsed.Usage}, nil
}

func (c *Client) chatAnthropic(messages []ChatMessage) (LLMResponse, error) {
	url := joinURL(sdkBaseURL("ANTHROPIC_BASE_URL", "https://api.anthropic.com"), "/v1/messages")
	system := ""
	msgs := make([]map[string]string, 0)
	for _, m := range messages {
		if m.Role == "system" {
			system = m.Content
			continue
		}
		role := m.Role
		if role == "system" {
			role = "user"
		}
		msgs = append(msgs, map[string]string{"role": role, "content": m.Content})
	}
	payload := map[string]any{"model": c.cfg.Model, "system": system, "max_tokens": c.cfg.MaxTokens, "messages": msgs, "temperature": c.cfg.Temperature}
	body, _ := json.Marshal(payload)
	headers := map[string]string{
		"Content-Type":      "application/json",
		"x-api-key":         c.cfg.APIKey,
		"anthropic-version": "2023-06-01",
	}

	status, respBody, err := c.postWithRetries(url, body, headers)
	if err != nil {
		return LLMResponse{}, err
	}
	if status >= 300 {
		return LLMResponse{}, apiError(status, respBody)
	}
	var parsed struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
		Usage map[string]any `json:"usage"`
	}
	if err := json.Unmarshal(respBody, &parsed); err != nil {
		return LLMResponse{}, err
	}
	if len(parsed.Content) == 0 {
		return LLMResponse{}, fmt.Errorf("empty response")
	}
	return LLMResponse{Content: parsed.Content[0].Text, Usage: parsed.Usage}, nil
}

func (c *Client) chatGoogle(messages []ChatMessage) (LLMResponse, error) {
	url := fmt.Sprintf("https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent?key=%s", c.cfg.Model, c.cfg.APIKey)
	parts := make([]map[string]any, 0)
	for _, m := range messages {
		if m.Role == "system" {
			parts = append(parts, map[string]any{"text": "System: " + m.Content})
			continue
		}
		parts = append(parts, map[string]any{"text": strings.Title(m.Role) + ": " + m.Content})
	}
	payload := map[string]any{"contents": []map[string]any{{"parts": parts}}}
	body, _ := json.Marshal(payload)
	req, _ := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return LLMResponse{}, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return LLMResponse{}, apiError(resp.StatusCode, respBody)
	}
	var parsed struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
		UsageMetadata map[string]any `json:"usageMetadata"`
	}
	if err := json.Unmarshal(respBody, &parsed); err != nil {
		return LLMResponse{}, err
	}
	if len(parsed.Candidates) == 0 || len(parsed.Candidates[0].Content.Parts) == 0 {
		return LLMResponse{}, fmt.Errorf("empty response")
	}
	return LLMResponse{Content: parsed.Candidates[0].Content.Parts[0].Text, Usage: parsed.UsageMetadata}, nil
}
