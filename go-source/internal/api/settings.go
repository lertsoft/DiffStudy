package api

import (
	"net/http"
	"slices"
	"sync"
	"time"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/harness"
)

var settingsKeys = []string{"DIFFSTUDY_LLM_PROVIDER", "DIFFSTUDY_MODEL", "DIFFSTUDY_EFFORT"}

const modelListFresh = 5 * time.Minute

type modelListEntry struct {
	ready chan struct{}
	at    time.Time
	list  harness.ModelList
}

type modelListCache struct {
	mu      sync.Mutex
	entries map[config.LLMProvider]*modelListEntry
}

// settingsData is DiffStudy's model settings for the AI status dialog: the
// provider (a CLI harness, an API, or a local server), its model, and its
// thinking level. When the saved provider is unknown or removed, the provider
// is empty and providerError says why, so the dialog can still replace it.
func (s *server) settingsData(cfg config.Config) map[string]any {
	source := cfg.ProviderSource
	if source == "" {
		source = "default"
	}
	model := cfg.Model
	if model == config.ProviderDefaultModel(cfg.Provider) {
		model = ""
	}
	var provider any = cfg.Provider
	effort := cfg.Effort
	if cfg.Err != nil {
		provider, model, effort = "", "", ""
	}
	providers := make([]map[string]any, 0, len(config.LLMProviders))
	for _, id := range config.LLMProviders {
		var efforts any
		if levels := config.EffortLevels(id); levels != nil {
			efforts = levels
		}
		providers = append(providers, map[string]any{
			"id":      id,
			"label":   config.ProviderLabel(id),
			"kind":    config.ProviderKind(id),
			"efforts": efforts,
		})
	}
	data := map[string]any{
		"provider":       provider,
		"providerSource": source,
		"model":          model,
		"effort":         effort,
		"editable":       s.settingsEditable,
		"configFile":     config.ConfigFilePath(),
		"shellOverrides": config.ShellOwnedKeys(settingsKeys),
		"providers":      providers,
	}
	if cfg.Err != nil {
		data["providerError"] = cfg.Err.Error()
	}
	return data
}

func (s *server) getSettings(w http.ResponseWriter, r *http.Request) {
	ok(w, s.settingsData(s.config()))
}

func (s *server) saveSettings(w http.ResponseWriter, r *http.Request) {
	if !s.settingsEditable {
		fail(w, http.StatusForbidden, "Settings can only be changed when DiffStudy serves on this machine only (a loopback address).", "", "settings-locked")
		return
	}
	in := readBody(r)
	name := str(in["provider"])
	if !config.IsKnownProvider(name) {
		if name == "" {
			name = "(none)"
		}
		fail(w, http.StatusBadRequest, "Unknown provider: "+name, "", "")
		return
	}
	provider := config.LLMProvider(name)
	model := str(in["model"])
	if model == config.ProviderDefaultModel(provider) {
		model = ""
	}
	if model != "" && !config.IsSafeModelName(model) {
		fail(w, http.StatusBadRequest, "Not a model id: "+model, "", "")
		return
	}
	effort := str(in["effort"])
	if effort != "" && !slices.Contains(config.EffortLevels(provider), effort) && !s.catalogSupportsEffort(r, provider, model, effort) {
		fail(w, http.StatusBadRequest, config.ProviderLabel(provider)+" has no thinking level '"+effort+"'.", "", "")
		return
	}

	set := map[string]string{"DIFFSTUDY_LLM_PROVIDER": name}
	remove := []string{}
	if model != "" {
		set["DIFFSTUDY_MODEL"] = model
	} else {
		remove = append(remove, "DIFFSTUDY_MODEL")
	}
	if effort != "" {
		set["DIFFSTUDY_EFFORT"] = effort
	} else {
		remove = append(remove, "DIFFSTUDY_EFFORT")
	}
	cfg, overridden, err := config.SaveModelSettings(set, remove)
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	warning := config.FormatShellOverrides(overridden)
	data := s.settingsData(cfg)
	if warning != "" {
		data["warning"] = warning
	}
	ok(w, data)
}

func (s *server) catalogSupportsEffort(r *http.Request, provider config.LLMProvider, model, effort string) bool {
	if provider != config.ProviderCodex || config.ExplicitEffort(config.Config{Provider: provider, Effort: effort}) == "" {
		return false
	}
	for _, option := range s.modelList(r, provider, false).Models {
		if (model == "" && option.Default || model != "" && option.ID == model) && slices.Contains(option.Efforts, effort) {
			return true
		}
	}
	return false
}

func (s *server) listModels(w http.ResponseWriter, r *http.Request) {
	name := str(r.URL.Query().Get("provider"))
	if !config.IsKnownProvider(name) {
		if name == "" {
			name = "(none)"
		}
		fail(w, http.StatusBadRequest, "Unknown provider: "+name, "", "")
		return
	}
	provider := config.LLMProvider(name)
	// Asking a subscription CLI runs the operator's own account; nobody else may.
	if !s.settingsEditable && config.IsCLIProvider(name) {
		fail(w, http.StatusForbidden, "Subscription CLI models can only be listed when DiffStudy serves on this machine only (a loopback address).", "", "settings-locked")
		return
	}
	refresh := r.URL.Query().Get("refresh") == "1"

	list := s.modelList(r, provider, refresh)
	if list.Models == nil {
		list.Models = []harness.ModelOption{}
	}
	ok(w, list)
}

func (s *server) modelList(r *http.Request, provider config.LLMProvider, refresh bool) harness.ModelList {
	s.modelLists.mu.Lock()
	entry := s.modelLists.entries[provider]
	if entry != nil && (entry.at.IsZero() || (!refresh && time.Since(entry.at) < modelListFresh)) {
		s.modelLists.mu.Unlock()
		select {
		case <-entry.ready:
			return entry.list
		case <-r.Context().Done():
			return harness.ModelList{Source: "none", Error: r.Context().Err().Error()}
		}
	}
	entry = &modelListEntry{ready: make(chan struct{})}
	s.modelLists.entries[provider] = entry
	s.modelLists.mu.Unlock()

	defer func() {
		s.modelLists.mu.Lock()
		defer s.modelLists.mu.Unlock()
		if entry.list.Source == "" || entry.list.Error != "" {
			delete(s.modelLists.entries, provider)
		}
		entry.at = time.Now()
		close(entry.ready)
	}()
	entry.list = s.models(provider)
	return entry.list
}
