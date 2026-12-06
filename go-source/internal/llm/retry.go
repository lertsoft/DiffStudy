package llm

import (
	"bytes"
	"io"
	"math"
	"math/rand"
	"net/http"
	"strconv"
	"time"
)

// The OpenAI and Anthropic TypeScript SDKs (openai 4.x, @anthropic-ai/sdk 0.32)
// retry a failed request twice and give each attempt ten minutes. The Go client
// calls those APIs directly, so it applies the same rules itself. Google's SDK
// does not retry, so chatGoogle sends one request.
const (
	maxRetries     = 2
	requestTimeout = 10 * time.Minute
)

// sleep and random are swapped out by tests.
var (
	sleep  = time.Sleep
	random = rand.Float64
)

// postWithRetries POSTs body to url and returns the final status and body. Like
// the SDKs, it retries connection errors and retryable statuses (see
// shouldRetry), waiting as retryDelay says.
func (c *Client) postWithRetries(url string, body []byte, headers map[string]string) (int, []byte, error) {
	for retriesRemaining := maxRetries; ; retriesRemaining-- {
		req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
		if err != nil {
			return 0, nil, err
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			if retriesRemaining > 0 {
				sleep(retryDelay(nil, retriesRemaining))
				continue
			}
			return 0, nil, err
		}
		respBody, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if (resp.StatusCode < 200 || resp.StatusCode >= 300) && retriesRemaining > 0 && shouldRetry(resp) {
			sleep(retryDelay(resp.Header, retriesRemaining))
			continue
		}
		if readErr != nil {
			return 0, nil, readErr
		}
		return resp.StatusCode, respBody, nil
	}
}

// shouldRetry obeys the server's x-should-retry header, else retries request
// timeouts (408), lock timeouts (409), rate limits (429) and server errors.
func shouldRetry(resp *http.Response) bool {
	switch resp.Header.Get("x-should-retry") {
	case "true":
		return true
	case "false":
		return false
	}
	return resp.StatusCode == 408 || resp.StatusCode == 409 || resp.StatusCode == 429 || resp.StatusCode >= 500
}

// retryDelay waits as long as retry-after-ms or Retry-After (seconds or an HTTP
// date) asks when that is under a minute; otherwise it backs off from 0.5s,
// doubling up to 8s, minus up to 25% jitter.
func retryDelay(headers http.Header, retriesRemaining int) time.Duration {
	ms := 0.0
	if headers != nil {
		if v := headers.Get("retry-after-ms"); v != "" {
			if f, err := strconv.ParseFloat(v, 64); err == nil {
				ms = f
			}
		}
		if v := headers.Get("retry-after"); v != "" && ms == 0 {
			if f, err := strconv.ParseFloat(v, 64); err == nil {
				ms = f * 1000
			} else if t, err := http.ParseTime(v); err == nil {
				ms = float64(time.Until(t).Milliseconds())
			}
		}
	}
	if !(ms > 0 && ms < 60_000) {
		retries := maxRetries - retriesRemaining
		seconds := math.Min(0.5*math.Pow(2, float64(retries)), 8)
		ms = seconds * (1 - random()*0.25) * 1000
	}
	return time.Duration(ms * float64(time.Millisecond))
}
