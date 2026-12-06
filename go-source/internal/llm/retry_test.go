package llm

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"diffstudy-go/internal/config"
)

// stubRetryTiming records the waits instead of sleeping and removes jitter.
func stubRetryTiming(t *testing.T) *[]time.Duration {
	t.Helper()
	waits := []time.Duration{}
	oldSleep, oldRandom := sleep, random
	sleep = func(d time.Duration) { waits = append(waits, d) }
	random = func() float64 { return 0 }
	t.Cleanup(func() { sleep, random = oldSleep, oldRandom })
	return &waits
}

// statusServer answers with the given statuses in turn, then 200.
func statusServer(t *testing.T, statuses []int, headers map[string]string) (*httptest.Server, *int) {
	t.Helper()
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls <= len(statuses) {
			for k, v := range headers {
				w.Header().Set(k, v)
			}
			w.WriteHeader(statuses[calls-1])
			fmt.Fprint(w, `{"error":{"message":"busy"}}`)
			return
		}
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`)
	}))
	t.Cleanup(server.Close)
	return server, &calls
}

func openAIClient(t *testing.T, url string) *Client {
	t.Helper()
	t.Setenv("OPENAI_BASE_URL", url+"/v1")
	return NewClient(config.Config{Provider: config.ProviderOpenAI, APIKey: "sk-test", Model: "m"})
}

func TestRetriesLikeTheSDKs(t *testing.T) {
	cases := []struct {
		name     string
		statuses []int
		headers  map[string]string
		calls    int
		ok       bool
	}{
		{"server errors retry twice, then succeed", []int{503, 500}, nil, 3, true},
		{"rate limits retry", []int{429}, nil, 2, true},
		{"a third failure is the answer", []int{503, 503, 503}, nil, 3, false},
		{"client errors do not retry", []int{400}, nil, 1, false},
		{"x-should-retry false wins", []int{503}, map[string]string{"x-should-retry": "false"}, 1, false},
		{"x-should-retry true wins", []int{400}, map[string]string{"x-should-retry": "true"}, 2, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			stubRetryTiming(t)
			server, calls := statusServer(t, c.statuses, c.headers)
			_, err := openAIClient(t, server.URL).Chat([]ChatMessage{{Role: "user", Content: "hi"}})
			if (err == nil) != c.ok || *calls != c.calls {
				t.Fatalf("err = %v, calls = %d; want ok=%v, calls=%d", err, *calls, c.ok, c.calls)
			}
		})
	}
}

func TestRetriesConnectionErrors(t *testing.T) {
	waits := stubRetryTiming(t)
	server := httptest.NewServer(http.NotFoundHandler())
	url := server.URL
	server.Close()
	if _, err := openAIClient(t, url).Chat([]ChatMessage{{Role: "user", Content: "hi"}}); err == nil {
		t.Fatal("want a connection error")
	}
	if len(*waits) != 2 {
		t.Fatalf("waits = %v, want 2 retries", *waits)
	}
}

func TestRetryDelayFollowsTheServerOrBacksOff(t *testing.T) {
	stubRetryTiming(t)
	header := func(k, v string) http.Header { h := http.Header{}; h.Set(k, v); return h }
	cases := []struct {
		name             string
		headers          http.Header
		retriesRemaining int
		want             time.Duration
	}{
		{"first retry backs off 0.5s", nil, 2, 500 * time.Millisecond},
		{"second retry backs off 1s", nil, 1, time.Second},
		{"retry-after-ms", header("retry-after-ms", "250"), 2, 250 * time.Millisecond},
		{"retry-after seconds", header("retry-after", "3"), 2, 3 * time.Second},
		{"a minute or more is ignored", header("retry-after", "60"), 2, 500 * time.Millisecond},
		{"zero is ignored", header("retry-after", "0"), 2, 500 * time.Millisecond},
		{"nonsense is ignored", header("retry-after", "soon"), 2, 500 * time.Millisecond},
	}
	for _, c := range cases {
		if got := retryDelay(c.headers, c.retriesRemaining); got != c.want {
			t.Errorf("%s: retryDelay = %v, want %v", c.name, got, c.want)
		}
	}
	random = func() float64 { return 1 }
	if got := retryDelay(nil, 2); got != 375*time.Millisecond {
		t.Errorf("full jitter: retryDelay = %v, want 375ms", got)
	}
}
