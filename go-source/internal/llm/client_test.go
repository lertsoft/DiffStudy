package llm

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"diffstudy-go/internal/config"
)

func TestAPIErrorReadsTheProviderMessage(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   string
	}{
		{401, `{"error":{"message":"Incorrect API key provided: test.","type":"invalid_request_error"}}`, "401 Incorrect API key provided: test."},
		{429, `{"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}`, "429 Rate limited"},
		{500, "upstream exploded\n", "500 upstream exploded"},
		{503, "", "503 Service Unavailable"},
	}
	for _, c := range cases {
		if got := apiError(c.status, []byte(c.body)).Error(); got != c.want {
			t.Fatalf("apiError(%d, %q) = %q, want %q", c.status, c.body, got, c.want)
		}
	}
}

// The OpenAI and Anthropic providers honor OPENAI_BASE_URL and
// ANTHROPIC_BASE_URL, as the TypeScript SDKs do, so a proxy or gateway works
// with either build.
func TestProvidersUseTheSDKBaseURLVariables(t *testing.T) {
	var paths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path+" "+r.Header.Get("Authorization")+r.Header.Get("x-api-key"))
		if strings.HasSuffix(r.URL.Path, "/messages") {
			fmt.Fprint(w, `{"content":[{"text":"from anthropic"}]}`)
			return
		}
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"from openai"}}]}`)
	}))
	defer server.Close()

	t.Setenv("OPENAI_BASE_URL", " "+server.URL+"/proxy/v1/ ")
	t.Setenv("ANTHROPIC_BASE_URL", server.URL+"/gateway")
	messages := []ChatMessage{{Role: "user", Content: "hi"}}

	openai, err := NewClient(config.Config{Provider: config.ProviderOpenAI, APIKey: "sk-test", Model: "m"}).Chat(messages)
	if err != nil || openai.Content != "from openai" {
		t.Fatalf("openai: %+v, %v", openai, err)
	}
	anthropic, err := NewClient(config.Config{Provider: config.ProviderAnthropic, APIKey: "ak-test", Model: "m"}).Chat(messages)
	if err != nil || anthropic.Content != "from anthropic" {
		t.Fatalf("anthropic: %+v, %v", anthropic, err)
	}
	want := []string{"/proxy/v1/chat/completions Bearer sk-test", "/gateway/v1/messages ak-test"}
	if strings.Join(paths, "|") != strings.Join(want, "|") {
		t.Fatalf("requests = %q, want %q", paths, want)
	}
}

func TestSDKBaseURLFallsBackToThePublicAPI(t *testing.T) {
	t.Setenv("OPENAI_BASE_URL", "   ")
	if got := joinURL(sdkBaseURL("OPENAI_BASE_URL", "https://api.openai.com/v1"), "/chat/completions"); got != "https://api.openai.com/v1/chat/completions" {
		t.Fatalf("got %q", got)
	}
}
