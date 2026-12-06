package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"

	"diffstudy-go/internal/config"
	"diffstudy-go/internal/git"
	"diffstudy-go/internal/harness"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/llm"
	"diffstudy-go/internal/skills"
)

func (s *server) status(w http.ResponseWriter, r *http.Request) {
	repoDir, err := s.resolveRepo(str(r.URL.Query().Get("repo")))
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	cfg, err := s.loadConfig()
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	available := config.IsLLMAvailable(cfg)
	source := cfg.ProviderSource
	if source == "" {
		source = "default"
	}
	data := map[string]any{
		"version":  s.version,
		"repo":     repoDir,
		"repoName": filepath.Base(repoDir),
		"llm": map[string]any{
			"available":      available,
			"provider":       cfg.Provider,
			"model":          config.EffectiveModel(cfg),
			"providerSource": source,
		},
		"skillsBackground": skills.SkillsBackgroundMode(),
	}
	if cfg.Effort != "" {
		data["llm"].(map[string]any)["effort"] = cfg.Effort
	}
	if !available {
		data["notice"] = s.buildNotice(cfg)
	}
	ok(w, data)
}

// harnessResponse lists installed coding-agent CLIs: version, sign-in state,
// and whether DiffStudy can use them. Snapshots carry no account details.
func (s *server) harnessResponse(w http.ResponseWriter, refresh bool) {
	snapshots := s.harnesses(refresh)
	if snapshots == nil {
		snapshots = []harness.Snapshot{}
	}
	var provider any
	cfg, err := s.loadConfig()
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	if cfg.Provider != "" {
		provider = cfg.Provider
	}
	ok(w, map[string]any{"provider": provider, "harnesses": snapshots})
}

func (s *server) diff(w http.ResponseWriter, r *http.Request) {
	query := queryBody(r)
	ctx, err := s.resolveTargetContext(query)
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	diffs, err := git.GetTargetDiffs(ctx.git, ctx.target, git.SurfaceWeb)
	if err != nil {
		s.failure(w, err, &ctx.target, "")
		return
	}
	if str(query["format"]) == "markdown" {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		_, _ = w.Write([]byte(s.formatter.ToMarkdown(diffs)))
		return
	}
	data := map[string]any{
		"target": ctx.target,
		"scope":  git.DescribeTarget(ctx.target).Scope,
		"files":  nonNilDiffs(diffs),
		"stats":  diffStats(diffs),
	}
	if subject := commitSubjectFor(ctx); subject != "" {
		data["commitSubject"] = subject
	}
	ok(w, data)
}

// folders feeds the Repository dialog's folder picker. It lists folders only
// inside the roots resolveRepo already accepts, so it reveals nothing the user
// could not open.
func (s *server) folders(w http.ResponseWriter, r *http.Request) {
	listing, err := git.ListAllowedFolders(str(r.URL.Query().Get("path")), s.repoPath, s.allowedRepoRoots)
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	ok(w, listing)
}

func (s *server) history(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if parsed, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil {
			limit = min(max(parsed, 1), 200)
		}
	}
	repo, err := s.resolveRepo(str(r.URL.Query().Get("repo")))
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	commits, err := git.NewGitExtractor(repo).GetCommitHistory(limit)
	if err != nil {
		s.failure(w, err, nil, repo)
		return
	}
	if commits == nil {
		commits = []git.CommitInfo{}
	}
	ok(w, commits)
}

func (s *server) branches(w http.ResponseWriter, r *http.Request) {
	repo, err := s.resolveRepo(str(r.URL.Query().Get("repo")))
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	g := git.NewGitExtractor(repo)
	branches, err := g.GetBranchesDetailed()
	if err != nil {
		s.failure(w, err, nil, repo)
		return
	}
	current, err := g.GetCurrentBranch()
	if err != nil {
		s.failure(w, err, nil, repo)
		return
	}
	if branches == nil {
		branches = []git.BranchEntry{}
	}
	ok(w, map[string]any{"currentBranch": current, "branches": branches})
}

type switchPreview struct {
	Branch        string `json:"branch"`
	CurrentBranch string `json:"currentBranch"`
	WouldStash    bool   `json:"wouldStash"`
	ChangedFiles  int    `json:"changedFiles"`
	WillFetch     bool   `json:"willFetch"`
	Message       string `json:"message"`
	Token         string `json:"token"`
}

// switchBranch can stash uncommitted work and fetch from a remote, so the
// caller must see a preview first and confirm it with the preview's token.
func (s *server) switchBranch(w http.ResponseWriter, r *http.Request) {
	input := readBody(r)
	branch := str(input["branch"])
	if branch == "" {
		fail(w, http.StatusBadRequest, "branch is required", "", "")
		return
	}
	repo, err := s.resolveRepo(str(input["repo"]))
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	g := git.NewGitExtractor(repo)
	autoStash := input["autoStash"] != false

	branches, err := g.GetBranchesDetailed()
	if err != nil {
		s.failure(w, err, nil, repo)
		return
	}
	current, err := g.GetCurrentBranch()
	if err != nil {
		s.failure(w, err, nil, repo)
		return
	}
	tree, err := g.ReadWorkingTree()
	if err != nil {
		s.failure(w, err, nil, repo)
		return
	}
	var entry *git.BranchEntry
	for i := range branches {
		if branches[i].Name == branch || branches[i].Ref == branch {
			entry = &branches[i]
			break
		}
	}
	if entry == nil {
		s.failure(w, fmt.Errorf("Branch not found: %s", branch), nil, repo)
		return
	}

	destination := entry.Name
	if entry.Kind == git.BranchKindRemote {
		destination = entry.LocalName
	}
	alreadyThere := destination == current
	willFetch := entry.Kind == git.BranchKindRemote && !alreadyThere
	wouldStash := tree.ChangedFiles > 0 && autoStash && !alreadyThere
	steps := []string{}
	if willFetch {
		steps = append(steps, "fetch "+entry.Name)
	}
	if wouldStash {
		plural := "s"
		if tree.ChangedFiles == 1 {
			plural = ""
		}
		steps = append(steps, fmt.Sprintf("stash %d changed file%s (restore them later with `git stash pop`)", tree.ChangedFiles, plural))
	}
	message := fmt.Sprintf("Already on %s.", current)
	if !alreadyThere {
		then := ""
		if len(steps) > 0 {
			then = strings.Join(steps, " and ") + ", then "
		}
		message = fmt.Sprintf("Switching to %s will %scheck it out.", destination, then)
	}
	// What the user agrees to: this branch, from this branch, with exactly
	// these uncommitted changes. Any difference at confirm time voids it.
	identity, _ := json.Marshal([]any{repo, entry.Ref, entry.Commit, destination, current, autoStash, tree.Fingerprint})
	sum := sha256.Sum256(identity)
	token := hex.EncodeToString(sum[:])[:32]
	preview := switchPreview{destination, current, wouldStash, tree.ChangedFiles, willFetch, message, token}

	if input["confirm"] != true {
		writeJSON(w, http.StatusConflict, map[string]any{
			"success": false,
			"error":   message,
			"hint":    "Send the same request with confirm: true and expect: preview.token to switch.",
			"code":    "confirm-required",
			"preview": preview,
		})
		return
	}
	if expect := str(input["expect"]); expect != token {
		changed := "Confirming a switch needs the token from its preview, so nothing was switched or stashed."
		if expect != "" {
			changed = "The branch or your uncommitted changes changed since the preview, so nothing was switched or stashed."
		}
		writeJSON(w, http.StatusConflict, map[string]any{
			"success": false,
			"error":   changed,
			"hint":    "Read the new preview, then confirm again with its token.",
			"code":    "preview-changed",
			"preview": preview,
		})
		return
	}

	if alreadyThere {
		ok(w, git.SwitchBranchResult{PreviousBranch: current, CurrentBranch: current, Messages: []string{message}})
		return
	}
	result, err := g.SwitchBranch(branch, git.SwitchBranchOptions{AutoStash: autoStash})
	if err != nil {
		s.failure(w, err, nil, repo)
		return
	}
	if result.Messages == nil {
		result.Messages = []string{}
	}
	ok(w, result)
}

func (s *server) listSkills(w http.ResponseWriter, r *http.Request) {
	list := skills.ListSkills("")
	out := make([]map[string]any, 0, len(list))
	for _, skill := range list {
		item := map[string]any{}
		if entry := skills.GetSkillEntry(skill.ID); entry != nil {
			raw, _ := json.Marshal(entry)
			_ = json.Unmarshal(raw, &item)
		}
		item["id"] = skill.ID
		item["description"] = skill.Description
		item["references"] = nonNilStrings(skill.References)
		out = append(out, item)
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "data": out, "backgroundMode": skills.SkillsBackgroundMode()})
}

func nonNilStrings(list []string) []string {
	if list == nil {
		return []string{}
	}
	return list
}

type suggestionPayload struct {
	skills.SkillSuggestion
	Name         string `json:"name"`
	Command      string `json:"command"`
	BriefCommand string `json:"briefCommand"`
}

// suggest returns local, model-free hints about which skills would help.
func (s *server) suggest(w http.ResponseWriter, r *http.Request) {
	ctx, err := s.resolveTargetContext(queryBody(r))
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	diffs, err := git.GetTargetDiffs(ctx.git, ctx.target, git.SurfaceWeb)
	if err != nil {
		s.failure(w, err, &ctx.target, "")
		return
	}
	mode := skills.SkillsBackgroundMode()
	suggestions := []suggestionPayload{}
	for _, suggestion := range skills.SuggestSkills(diffs, mode) {
		name := suggestion.SkillID
		if entry := skills.GetSkillEntry(suggestion.SkillID); entry != nil {
			name = entry.Name
		}
		if suggestion.Evidence == nil {
			suggestion.Evidence = []string{}
		}
		suggestions = append(suggestions, suggestionPayload{
			SkillSuggestion: suggestion,
			Name:            name,
			Command:         git.FormatCLICommand(name, ctx.target, ctx.repoArg),
			BriefCommand:    git.FormatCLICommand("brief "+name, ctx.target, ctx.repoArg),
		})
	}
	var diffHash any
	if len(diffs) > 0 {
		diffHash = skills.HashDiffs(diffs)
	}
	cfg, err := s.loadConfig()
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	ok(w, map[string]any{"mode": mode, "diffHash": diffHash, "llmAvailable": config.IsLLMAvailable(cfg), "suggestions": suggestions})
}

// cached lists results already generated for this diff, so the UI can show them as ready.
func (s *server) cached(w http.ResponseWriter, r *http.Request) {
	ctx, err := s.resolveTargetContext(queryBody(r))
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	diffs, err := git.GetTargetDiffs(ctx.git, ctx.target, git.SurfaceWeb)
	if err != nil {
		s.failure(w, err, &ctx.target, "")
		return
	}
	if len(diffs) == 0 {
		ok(w, map[string]any{"diffHash": nil, "results": []any{}})
		return
	}
	diffHash := skills.HashDiffs(diffs)
	results := []map[string]any{}
	cfg, err := s.loadConfig()
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	for _, result := range skills.ListCachedModelResults(diffHash, nil, config.ModelCacheIdentity(cfg)) {
		entry := skills.GetSkillEntry(result.SkillID)
		if entry == nil {
			continue
		}
		text := result.Content
		if result.HTML != "" {
			text = result.HTML
		}
		prefix := strings.Join([]string{artifactScope(ctx.repoDir, cfg), result.SkillID, diffHash, "", result.Format, ""}, "|")
		suffix := "|" + sha16(text)
		saved, found := s.saved.find(func(key, p string) bool {
			return strings.HasPrefix(key, prefix) && strings.HasSuffix(key, suffix) && fileExists(p)
		})
		item := map[string]any{
			"skillId":   result.SkillID,
			"label":     entry.Label,
			"icon":      entry.Icon,
			"name":      entry.Name,
			"format":    result.Format,
			"createdAt": skills.ISOTime(result.CreatedAt),
		}
		if found {
			item["artifact"] = artifactInfo(saved, result.SkillID)
		} else {
			item["content"] = result.Content
			if result.HTML != "" {
				item["html"] = result.HTML
			}
		}
		results = append(results, item)
	}
	ok(w, map[string]any{"diffHash": diffHash, "results": results})
}

func (s *server) skill(w http.ResponseWriter, r *http.Request) {
	input := r.PathValue("id")
	id := input
	if entry := skills.ResolveSkill(input); entry != nil {
		id = entry.ID
	}
	skillFailure := func(err error) {
		message := err.Error()
		status := http.StatusInternalServerError
		if strings.HasPrefix(message, "Invalid ") {
			status = http.StatusBadRequest
		} else if strings.Contains(message, "Unknown skill") || strings.Contains(message, "not found") {
			status = http.StatusNotFound
		}
		fail(w, status, firstLine(message), "", "")
	}
	if reference := r.URL.Query().Get("reference"); reference != "" {
		content, err := skills.LoadSkillReference(id, reference, "")
		if err != nil {
			skillFailure(err)
			return
		}
		ok(w, map[string]any{"skill": id, "reference": reference, "content": content})
		return
	}
	skill, err := skills.LoadSkill(id, "")
	if err != nil {
		skillFailure(err)
		return
	}
	item := map[string]any{}
	if entry := skills.GetSkillEntry(skill.ID); entry != nil {
		raw, _ := json.Marshal(entry)
		_ = json.Unmarshal(raw, &item)
	}
	item["id"] = skill.ID
	item["description"] = skill.Description
	item["references"] = nonNilStrings(skill.References)
	item["body"] = skill.Body
	ok(w, item)
}

// brief returns everything an AI app needs to build a result with its own model. No model call.
func (s *server) brief(w http.ResponseWriter, r *http.Request) {
	input := readBody(r)
	skill := str(input["skill"])
	if skill == "" {
		fail(w, http.StatusBadRequest, "skill is required", "Use a skill name such as study, diagram, quiz, security-check, state-check, or check.", "")
		return
	}
	ctx, err := s.resolveTargetContext(input)
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	diffs, err := git.GetTargetDiffs(ctx.git, ctx.target, git.SurfaceWeb)
	if err == nil && ctx.target.Kind != git.TargetProject && len(diffs) == 0 {
		err = git.EmptyDiffError(ctx.target, git.SurfaceWeb)
	}
	if err != nil {
		s.failure(w, err, &ctx.target, "")
		return
	}
	brief, err := s.buildBrief(ctx, diffs, briefRequest{
		skill:   skill,
		focus:   str(input["focus"]),
		format:  parseFormat(input["format"]),
		theme:   parseTheme(input["theme"]),
		include: parseInclude(input["include"]),
	})
	if err != nil {
		s.failure(w, err, &ctx.target, "")
		return
	}
	if brief.OmittedFiles == nil {
		brief.OmittedFiles = []git.OmittedFile{}
	}
	ok(w, brief)
}

func (s *server) respondUnavailable(w http.ResponseWriter, req modelRequest, brief *briefRequest, extra map[string]any) {
	data, err := s.unavailable(req, brief, nil, false)
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	for key, value := range extra {
		data[key] = value
	}
	ok(w, data)
}

func (s *server) explain(w http.ResponseWriter, r *http.Request) {
	input := readBody(r)
	req, err := s.prepareModelRequest(input)
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	focus := str(input["focus"])
	if !req.available {
		s.respondUnavailable(w, req, &briefRequest{skill: skills.ExplainDiff, focus: focus}, nil)
		return
	}
	if err := assertRunnable(req); err != nil {
		s.modelFailure(w, req, err)
		return
	}
	result, err := skills.RunPromptOnDiffs(s.llm(req.config), req.diffs, skills.PromptRun{
		ID:    "explain",
		Label: "Explanation",
		Prompt: func(diffs []git.ParsedDiff) string {
			prompt := llm.CreateExplainPrompt(s.formatter, diffs)
			if focus != "" {
				prompt += "\n\nFocus on: " + focus
			}
			return prompt
		},
		Cache:   s.plainCache,
		Focus:   focus,
		Refresh: input["refresh"] == true,
	})
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	followUps := []map[string]any{}
	for _, entry := range skills.FollowUpSkills("") {
		followUps = append(followUps, followUpOf(entry))
	}
	ok(w, map[string]any{
		"llmAvailable": true,
		"content":      result.Content,
		"cached":       result.Cached,
		"provenance":   s.provenance(req.config, result.Cached, result.Usage, result.DurationMs),
		"followUps":    followUps,
	})
}

func (s *server) run(w http.ResponseWriter, r *http.Request) {
	input := readBody(r)
	skill := str(input["skill"])
	if skill == "" {
		fail(w, http.StatusBadRequest, "skill is required", "Use one of: study, diagram, quiz, security-check, state-check.", "")
		return
	}
	entry, err := skills.RequireSkill(skill)
	if err != nil {
		s.failure(w, err, nil, "")
		return
	}
	req, err := s.prepareModelRequest(input)
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	focus, format, theme := str(input["focus"]), parseFormat(input["format"]), parseTheme(input["theme"])
	if !req.available {
		s.respondUnavailable(w, req, &briefRequest{skill: entry.ID, focus: focus, format: format, theme: theme}, nil)
		return
	}
	if err := assertRunnable(req); err != nil {
		s.modelFailure(w, req, err)
		return
	}
	if format == "" {
		format = "markdown"
		if entry.Output == "html" {
			format = "html"
		}
	}
	result, err := skills.RunSkillOnDiffs(s.llm(req.config), entry.ID, req.diffs, skills.RunOptions{
		PromptOptions: skills.PromptOptions{Format: format, Theme: theme, Scope: git.DescribeTarget(req.context.target).Scope, Focus: focus},
		Refresh:       input["refresh"] == true,
	})
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	ok(w, s.skillPayload(req, result, theme))
}

func projectNeedsDiff(what string) error {
	return &httpError{http.StatusBadRequest, what + " needs a diff, not the whole project.", "Pick local changes, Staged, a commit, or a branch.", "project-needs-diff"}
}

// check is the pre-merge check: code review plus the audits the diff calls for, in parallel.
func (s *server) check(w http.ResponseWriter, r *http.Request) {
	input := readBody(r)
	req, err := s.prepareModelRequest(input)
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	include := parseInclude(input["include"])
	if req.context.target.Kind == git.TargetProject {
		s.modelFailure(w, req, projectNeedsDiff("Check"))
		return
	}
	if !req.available {
		s.respondUnavailable(w, req, &briefRequest{skill: skills.CheckBriefID, include: include}, map[string]any{"plan": skills.PlanCheck(req.diffs, include)})
		return
	}
	s.checkResponse(w, r, req, include, input["refresh"] == true, checkRun.payload, nil)
}

func (s *server) review(w http.ResponseWriter, r *http.Request) {
	input := readBody(r)
	req, err := s.prepareModelRequest(input)
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	if req.context.target.Kind == git.TargetProject {
		s.modelFailure(w, req, projectNeedsDiff("Code review"))
		return
	}
	if !req.available {
		s.respondUnavailable(w, req, &briefRequest{skill: skills.CheckBriefID}, nil)
		return
	}
	// Same cache entry as the review inside Check, so either one reuses the other.
	result, err := skills.RunPromptOnDiffs(s.llm(req.config), req.diffs, skills.PromptRun{
		ID:      skills.ReviewID,
		Label:   "Code review",
		Prompt:  func(diffs []git.ParsedDiff) string { return llm.CreateReviewPrompt(s.formatter, diffs) },
		Suffix:  skills.CheckVerdictInstruction,
		Cache:   skills.DefaultSkillCache,
		Refresh: input["refresh"] == true,
	})
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	ok(w, map[string]any{
		"llmAvailable": true,
		"skillId":      skills.ReviewID,
		"label":        result.Label,
		"content":      result.Content,
		"verdict":      nullable(skills.ExtractVerdict(result.Content)),
		"cached":       result.Cached,
		"provenance":   s.provenance(req.config, result.Cached, result.Usage, result.DurationMs),
	})
}

func (s *server) summary(w http.ResponseWriter, r *http.Request) {
	input := readBody(r)
	req, err := s.prepareModelRequest(input)
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	if !req.available {
		s.respondUnavailable(w, req, nil, nil)
		return
	}
	if err := assertRunnable(req); err != nil {
		s.modelFailure(w, req, err)
		return
	}
	result, err := skills.RunPromptOnDiffs(s.llm(req.config), req.diffs, skills.PromptRun{
		ID:      "summary",
		Label:   "Summary",
		Prompt:  func(diffs []git.ParsedDiff) string { return llm.CreateSummaryPrompt(s.formatter, diffs) },
		Cache:   s.plainCache,
		Refresh: input["refresh"] == true,
	})
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	ok(w, map[string]any{
		"llmAvailable": true,
		"skillId":      "summary",
		"label":        result.Label,
		"content":      result.Content,
		"cached":       result.Cached,
		"provenance":   s.provenance(req.config, result.Cached, result.Usage, result.DurationMs),
	})
}

func (s *server) ask(w http.ResponseWriter, r *http.Request) {
	input := readBody(r)
	question := str(input["question"])
	if question == "" {
		fail(w, http.StatusBadRequest, "Question is required", `Send { "question": "..." }.`, "")
		return
	}

	var routed *skills.QuestionRoute
	explicit := false
	if name := str(input["skill"]); name != "" {
		entry, err := skills.RequireSkill(name)
		if err != nil {
			s.failure(w, err, nil, "")
			return
		}
		routed = &skills.QuestionRoute{Kind: "skill", SkillID: entry.ID, Entry: entry}
		explicit = true
	} else if input["route"] != false {
		routed = skills.RouteQuestion(question)
	}
	var route *routePayload
	if routed != nil {
		matched := routed.Matched
		if routed.Kind == "check" {
			route = &routePayload{Kind: "check", Label: routed.Label(), Matched: &matched}
		} else {
			route = &routePayload{Kind: "skill", SkillID: routed.SkillID, Label: routed.Entry.Label}
			if !explicit {
				route.Matched = &matched
			}
		}
	}
	history := sanitizeHistory(input["history"])
	theme := parseTheme(input["theme"])

	req, err := s.prepareModelRequest(input)
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	if !req.available {
		brief := briefRequest{skill: skills.CheckBriefID}
		if routed == nil || routed.Kind != "check" {
			brief.skill = skills.ExplainDiff
			if routed != nil {
				brief.skill = routed.SkillID
			}
			if len(history) == 0 {
				brief.focus = question
			}
		}
		data, err := s.unavailable(req, &brief, route, true)
		if err != nil {
			s.modelFailure(w, req, err)
			return
		}
		ok(w, data)
		return
	}
	if err := assertRunnable(req); err != nil {
		s.modelFailure(w, req, err)
		return
	}
	refresh := input["refresh"] == true

	if routed != nil && routed.Kind == "check" {
		s.checkResponse(w, r, req, []string{}, refresh, func(run checkRun) map[string]any {
			data := map[string]any{
				"llmAvailable": true,
				"route":        route,
				"content":      skills.FormatCheckResult(run.result),
				"provenance":   run.prov,
				"check": map[string]any{
					"plan":         run.plan,
					"verdict":      nullable(run.result.Verdict),
					"verdictLevel": nullable(run.result.Level),
					"sections":     run.sections(),
				},
			}
			if run.artifact != nil {
				data["artifact"] = run.artifact
			}
			return data
		}, jsonx.Obj{}.Set("route", route))
		return
	}

	if routed != nil {
		continuing := routed.SkillID == skills.SocraticTutor && len(history) > 0
		format := "markdown"
		if routed.Entry.Output == "html" {
			format = "html"
		}
		options := skills.RunOptions{PromptOptions: skills.PromptOptions{Format: format, Theme: theme, Scope: git.DescribeTarget(req.context.target).Scope}, Refresh: refresh}
		if continuing {
			options.History, options.Message = history, question
		} else {
			options.Focus = question
		}
		result, err := skills.RunSkillOnDiffs(s.llm(req.config), routed.SkillID, req.diffs, options)
		if err != nil {
			s.modelFailure(w, req, err)
			return
		}
		data := s.skillPayload(req, result, theme)
		data["route"] = route
		ok(w, data)
		return
	}

	result, err := skills.RunPromptOnDiffs(s.llm(req.config), req.diffs, skills.PromptRun{
		ID:      "ask",
		Label:   "Answer",
		Prompt:  func(diffs []git.ParsedDiff) string { return llm.CreateQuestionPrompt(s.formatter, diffs, question) },
		Cache:   s.plainCache,
		Focus:   question,
		History: history,
		Refresh: refresh,
	})
	if err != nil {
		s.modelFailure(w, req, err)
		return
	}
	ok(w, map[string]any{
		"llmAvailable": true,
		"route":        nil,
		"content":      result.Content,
		"cached":       result.Cached,
		"provenance":   s.provenance(req.config, result.Cached, result.Usage, result.DurationMs),
	})
}
