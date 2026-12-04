package mcp

import (
	"fmt"
	"net/url"
	"strings"

	"diffstudy-go/internal/git"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/skills"
)

// ListResources is the two diffs, every skill, and recent saved results.
func (h *Handlers) ListResources() jsonx.Obj {
	resources := []any{
		jsonx.Obj{{Key: "uri", Value: "diff://local"}, {Key: "name", Value: "local-changes"}, {Key: "title", Value: "Local changes"}, {Key: "description", Value: fmt.Sprintf("Changes not yet staged, including untracked files (up to %d lines)", git.BudgetMCP)}, {Key: "mimeType", Value: "text/markdown"}},
		jsonx.Obj{{Key: "uri", Value: "diff://staged"}, {Key: "name", Value: "staged-changes"}, {Key: "title", Value: "Staged changes"}, {Key: "description", Value: fmt.Sprintf("Changes staged for commit (up to %d lines)", git.BudgetMCP)}, {Key: "mimeType", Value: "text/markdown"}},
	}
	for _, entry := range skills.SkillRegistry {
		resources = append(resources, jsonx.Obj{
			{Key: "uri", Value: "skill://" + entry.ID}, {Key: "name", Value: entry.ID}, {Key: "title", Value: entry.Label + " skill"},
			{Key: "description", Value: entry.Summary}, {Key: "mimeType", Value: "text/markdown"},
		})
	}
	for _, entry := range skills.ListArtifacts(skills.ListOptions{Dir: h.artifactsDir(), Limit: listedArtifactRes}) {
		description := entry.Label + " saved in the DiffStudy library"
		if entry.Scope != "" {
			description = entry.Label + " for " + entry.Scope
		}
		resources = append(resources, jsonx.Obj{
			{Key: "uri", Value: artifactURI(entry.Name)}, {Key: "name", Value: entry.Name}, {Key: "title", Value: entry.Label + ": " + entry.Name},
			{Key: "description", Value: description}, {Key: "mimeType", Value: artifactMimeType(entry.Format)},
		})
	}
	return jsonx.Obj{{Key: "resources", Value: resources}}
}

// ListResourceTemplates is skill references and saved results by name.
func (h *Handlers) ListResourceTemplates() jsonx.Obj {
	return jsonx.Obj{{Key: "resourceTemplates", Value: []any{
		jsonx.Obj{
			{Key: "uriTemplate", Value: "skill://{id}/references/{name}"}, {Key: "name", Value: "skill-reference"}, {Key: "title", Value: "Skill reference file"},
			{Key: "description", Value: "A reference document from a skill's references/ folder (names are listed by get_skill)."}, {Key: "mimeType", Value: "text/markdown"},
		},
		jsonx.Obj{
			{Key: "uriTemplate", Value: "artifact://{name}"}, {Key: "name", Value: "artifact"}, {Key: "title", Value: "Saved result"},
			{Key: "description", Value: "A result in the DiffStudy library, by file name (see list_artifacts)."},
		},
	}}}
}

func contents(uri, mimeType, text string) jsonx.Obj {
	return jsonx.Obj{{Key: "contents", Value: []any{jsonx.Obj{{Key: "uri", Value: uri}, {Key: "mimeType", Value: mimeType}, {Key: "text", Value: text}}}}}
}

func (h *Handlers) readDiffResource(uri string, target git.DiffTarget) (jsonx.Obj, error) {
	g, err := h.resolveGit("")
	if err != nil {
		return nil, fmt.Errorf("%s", FormatToolError(err))
	}
	repo := repoDirOf(g)
	diffs, err := git.GetTargetDiffs(g, target, git.SurfaceMCP)
	if err != nil {
		return nil, fmt.Errorf("%s", FormatToolError(git.ToUserError(err, git.ErrorContext{Target: &target, Repo: repo, Surface: git.SurfaceMCP})))
	}
	described := git.DescribeTarget(target)
	text := fmt.Sprintf("No changes in %s in %s.", lowerFirst(described.Scope), repo)
	if len(diffs) > 0 {
		text = renderBudgetedDiff(diffs, git.BudgetMCP, "markdown", renderContext{scope: described.Scope, gitCommand: described.GitCommand, repo: repo}).text
	}
	return contents(uri, "text/markdown", text), nil
}

func unescape(value string) string {
	if decoded, err := url.PathUnescape(value); err == nil {
		return decoded
	}
	return value
}

// ReadResource reads a diff, skill, skill reference or saved result.
func (h *Handlers) ReadResource(uri string) (jsonx.Obj, error) {
	notFound := protocolError(ResourceNotFound, "Resource not found: "+uri)
	switch uri {
	case "diff://local":
		return h.readDiffResource(uri, git.DiffTarget{Kind: git.TargetLocal})
	case "diff://staged":
		return h.readDiffResource(uri, git.DiffTarget{Kind: git.TargetStaged})
	}

	if strings.HasPrefix(uri, "skill://") {
		parts := []string{}
		for _, part := range strings.Split(strings.TrimPrefix(uri, "skill://"), "/") {
			if part != "" {
				parts = append(parts, part)
			}
		}
		if len(parts) == 0 {
			return nil, notFound
		}
		entry := skills.ResolveSkill(unescape(parts[0]))
		if entry == nil {
			return nil, notFound
		}
		if len(parts) == 1 {
			skill, err := skills.LoadSkill(entry.ID, "")
			if err != nil {
				return nil, err
			}
			return contents(uri, "text/markdown", skill.Raw), nil
		}
		if len(parts) == 3 && parts[1] == "references" {
			text, err := skills.LoadSkillReference(entry.ID, unescape(parts[2]), "")
			if err != nil {
				return nil, notFound
			}
			return contents(uri, "text/markdown", text), nil
		}
		return nil, notFound
	}

	if strings.HasPrefix(uri, "artifact://") {
		name := unescape(strings.TrimPrefix(uri, "artifact://"))
		dir := h.artifactsDir()
		for _, entry := range skills.ListArtifacts(skills.ListOptions{Dir: dir}) {
			if entry.Name != name {
				continue
			}
			if !skills.IsLibraryFile(entry.Path, dir) {
				return nil, notFound
			}
			text, err := skills.ReadArtifact(entry, dir)
			if err != nil {
				return nil, notFound
			}
			return contents(uri, artifactMimeType(entry.Format), text), nil
		}
		return nil, notFound
	}
	return nil, notFound
}

const checkPromptDescription = "Code review plus the security and state checks the diff calls for, ending with a verdict"

// ListPrompts is one prompt per skill plus check.
func (h *Handlers) ListPrompts() jsonx.Obj {
	prompts := []any{}
	for _, entry := range skills.SkillRegistry {
		arguments := promptTargetArguments(true)
		arguments = append(arguments, jsonx.Obj{{Key: "name", Value: "focus"}, {Key: "description", Value: "A question or area to focus on"}, {Key: "required", Value: false}})
		if entry.ID == skills.VisualizeDiff {
			arguments = append(arguments, jsonx.Obj{{Key: "name", Value: "theme"}, {Key: "description", Value: "light or dark"}, {Key: "required", Value: false}})
		}
		prompts = append(prompts, jsonx.Obj{{Key: "name", Value: entry.Name}, {Key: "title", Value: entry.Label}, {Key: "description", Value: entry.Summary}, {Key: "arguments", Value: arguments}})
	}
	prompts = append(prompts, jsonx.Obj{{Key: "name", Value: "check"}, {Key: "title", Value: "Check"}, {Key: "description", Value: checkPromptDescription}, {Key: "arguments", Value: promptTargetArguments(false)}})
	return jsonx.Obj{{Key: "prompts", Value: prompts}}
}

// GetPrompt is the brief for a skill (or check) as one user message.
func (h *Handlers) GetPrompt(name string, promptArgs map[string]any) (jsonx.Obj, error) {
	var entry *skills.SkillEntry
	names := []string{}
	for i := range skills.SkillRegistry {
		names = append(names, skills.SkillRegistry[i].Name)
		if skills.SkillRegistry[i].Name == name {
			entry = &skills.SkillRegistry[i]
		}
	}
	if entry == nil && name != "check" {
		return nil, protocolError(InvalidParams, fmt.Sprintf("Unknown prompt: %s. Use one of: %s.", name, strings.Join(append(names, "check"), ", ")))
	}
	if promptArgs == nil {
		promptArgs = map[string]any{}
	}
	scope := &errorScope{}
	skillID := "check"
	description := checkPromptDescription
	if entry != nil {
		skillID = entry.ID
		description = entry.Label + ": " + entry.Summary
	}
	brief, err := h.buildBrief(skillID, promptArgs, scope)
	if err != nil {
		return nil, protocolError(InvalidParams, FormatToolError(git.ToUserError(err, git.ErrorContext{Target: scope.target, Repo: scope.repo, Surface: git.SurfaceMCP})))
	}
	return jsonx.Obj{
		{Key: "description", Value: description},
		{Key: "messages", Value: []any{jsonx.Obj{{Key: "role", Value: "user"}, {Key: "content", Value: jsonx.Obj{{Key: "type", Value: "text"}, {Key: "text", Value: brief.Text}}}}}},
	}, nil
}
