package llm

import "testing"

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
