// Package update checks GitHub for a newer DiffStudy release.
package update

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"
)

const githubRepo = "lertsoft/DiffStudy"

// Version is the DiffStudy version this port tracks.
const Version = "0.4.0"

// ReleasesURL is where every release is listed.
const ReleasesURL = "https://github.com/" + githubRepo + "/releases"

// GetCurrentVersion is the version this binary reports.
func GetCurrentVersion() string { return Version }

// UpdateInfo compares this version with the latest release.
type UpdateInfo struct {
	CurrentVersion  string `json:"currentVersion"`
	LatestVersion   string `json:"latestVersion"`
	UpdateAvailable bool   `json:"updateAvailable"`
	ReleaseURL      string `json:"releaseUrl"`
	ReleaseNotes    string `json:"releaseNotes,omitempty"`
	PublishedAt     string `json:"publishedAt,omitempty"`
}

// CheckForUpdates returns nil (no error) when there is no release to compare with.
func CheckForUpdates() (*UpdateInfo, error) {
	req, _ := http.NewRequest(http.MethodGet, "https://api.github.com/repos/"+githubRepo+"/releases/latest", nil)
	req.Header.Set("Accept", "application/vnd.github.v3+json")
	req.Header.Set("User-Agent", "DiffStudy-Update-Checker")
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return nil, nil
	}
	var p struct {
		TagName     string `json:"tag_name"`
		HTMLURL     string `json:"html_url"`
		Body        string `json:"body"`
		PublishedAt string `json:"published_at"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&p); err != nil {
		return nil, err
	}
	latest := strings.TrimPrefix(p.TagName, "v")
	if latest == "" {
		return nil, nil
	}
	url := p.HTMLURL
	if url == "" {
		url = ReleasesURL
	}
	current := GetCurrentVersion()
	return &UpdateInfo{
		CurrentVersion:  current,
		LatestVersion:   latest,
		UpdateAvailable: CompareVersions(latest, current) > 0,
		ReleaseURL:      url,
		ReleaseNotes:    p.Body,
		PublishedAt:     p.PublishedAt,
	}, nil
}

// CompareVersions compares dotted versions numerically: -1, 0 or 1.
func CompareVersions(v1, v2 string) int {
	left, right := strings.Split(v1, "."), strings.Split(v2, ".")
	for i := 0; i < max(len(left), len(right)); i++ {
		var a, b int
		if i < len(left) {
			fmt.Sscanf(left[i], "%d", &a)
		}
		if i < len(right) {
			fmt.Sscanf(right[i], "%d", &b)
		}
		if a != b {
			if a > b {
				return 1
			}
			return -1
		}
	}
	return 0
}

// IsSourceRun is true under `go run`, whose binary lives in Go's build cache.
func IsSourceRun() bool {
	exe, _ := os.Executable()
	return strings.Contains(exe, "go-build")
}

// GetUpdateCommand is the command that updates this install.
func GetUpdateCommand() string {
	if IsSourceRun() {
		return "git pull && go build ./cmd/diffstudy"
	}
	return fmt.Sprintf("curl -fsSL https://raw.githubusercontent.com/%s/master/install.sh | bash", githubRepo)
}

// FormatUpdateMessage is the text `diffstudy update` prints.
func FormatUpdateMessage(info UpdateInfo) string {
	if !info.UpdateAvailable {
		return fmt.Sprintf("✅ You're on the latest version (v%s)", info.CurrentVersion)
	}
	message := fmt.Sprintf("🆕 Update available: v%s → v%s\n\n", info.CurrentVersion, info.LatestVersion)
	if IsSourceRun() {
		message += "To update (source install):\n  " + GetUpdateCommand() + "\n"
	} else {
		message += "To update, run:\n  " + GetUpdateCommand() + "\n"
	}
	message += "\n📋 Release: " + info.ReleaseURL
	if info.PublishedAt != "" {
		if t, err := time.Parse(time.RFC3339, info.PublishedAt); err == nil {
			message += "\n📅 Published: " + t.Local().Format("1/2/2006")
		}
	}
	return message
}
