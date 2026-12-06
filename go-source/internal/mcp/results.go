package mcp

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"

	"diffstudy-go/internal/git"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/llm"
	"diffstudy-go/internal/skills"
)

// JSON-RPC error codes.
const (
	ParseError        = -32700
	InvalidRequest    = -32600
	MethodNotFound    = -32601
	InvalidParams     = -32602
	InternalError     = -32603
	HeaderMismatch    = -32020
	UnsupportedProto  = -32022
	ResourceNotFound  = -32002
	MaxResultBytes    = 80 * 1024
	MaxListedFiles    = 100
	maxArtifactBytes  = 10 * 1024 * 1024
	maxCommits        = 100
	listedArtifactRes = 50
)

// ToolError is a user-facing failure with a next step, for cases ToUserError does not cover.
type ToolError struct {
	Message string
	Hint    string
}

func (e *ToolError) Error() string { return e.Message }

func toolError(message, hint string) *ToolError { return &ToolError{Message: message, Hint: hint} }

// ProtocolError is a JSON-RPC error (unknown tool, resource or prompt).
type ProtocolError struct {
	Code    int
	Message string
}

func (e *ProtocolError) Error() string { return e.Message }

func protocolError(code int, message string) *ProtocolError {
	return &ProtocolError{Code: code, Message: message}
}

// FormatToolError is one line plus a hint, the same on stdio and HTTP.
func FormatToolError(err error) string {
	var de *git.DiffStudyError
	if errors.As(err, &de) {
		return de.Text()
	}
	var te *ToolError
	if errors.As(err, &te) {
		if te.Hint != "" {
			return te.Message + "\n" + te.Hint
		}
		return te.Message
	}
	if err == nil {
		return "Unknown error"
	}
	if message := strings.TrimSpace(err.Error()); message != "" {
		return message
	}
	return "Unknown error"
}

func textContent(text string) jsonx.Obj {
	return jsonx.Obj{{Key: "type", Value: "text"}, {Key: "text", Value: text}}
}

func textResult(text string, structured jsonx.Obj, extra ...jsonx.Obj) jsonx.Obj {
	content := []any{textContent(text)}
	for _, item := range extra {
		content = append(content, item)
	}
	result := jsonx.Obj{{Key: "content", Value: content}}
	if structured != nil {
		result = result.Set("structuredContent", structured)
	}
	return result
}

func errorResult(text string) jsonx.Obj {
	return jsonx.Obj{{Key: "content", Value: []any{textContent(text)}}, {Key: "isError", Value: true}}
}

func provenanceFooter(p llm.Provenance) string {
	return "_DiffStudy · " + llm.FormatProvenance(p) + "_"
}

// encodeURIComponent matches JavaScript's: unreserved are A-Z a-z 0-9 - _ . ! ~ * ' ( ).
func encodeURIComponent(value string) string {
	escaped := url.QueryEscape(value)
	escaped = strings.ReplaceAll(escaped, "+", "%20")
	for _, keep := range []string{"!", "'", "(", ")", "*"} {
		escaped = strings.ReplaceAll(escaped, url.QueryEscape(keep), keep)
	}
	return escaped
}

func artifactURI(name string) string { return "artifact://" + encodeURIComponent(name) }

func artifactMimeType(format string) string {
	if format == "html" {
		return "text/html"
	}
	return "text/markdown"
}

func artifactLink(entry skills.ArtifactEntry) jsonx.Obj {
	return jsonx.Obj{
		{Key: "type", Value: "resource_link"},
		{Key: "uri", Value: artifactURI(entry.Name)},
		{Key: "name", Value: entry.Name},
		{Key: "mimeType", Value: artifactMimeType(entry.Format)},
		{Key: "description", Value: entry.Label},
	}
}

func describeArtifactEntry(entry skills.ArtifactEntry) jsonx.Obj {
	return jsonx.Obj{
		{Key: "name", Value: entry.Name},
		{Key: "path", Value: entry.Path},
		{Key: "uri", Value: artifactURI(entry.Name)},
		{Key: "label", Value: entry.Label},
		{Key: "kind", Value: entry.Kind},
	}.Opt("skill", entry.SkillID).
		Set("format", entry.Format).
		Set("size", entry.Size).
		Set("modifiedAt", skills.ISOTime(entry.ModifiedAt)).
		Opt("project", entry.Project).
		Opt("scope", entry.Scope).
		Opt("focus", entry.Focus).
		Opt("source", entry.Source)
}

func fileStatus(diff git.ParsedDiff) string {
	switch {
	case diff.IsNew:
		return "added"
	case diff.IsDeleted:
		return "deleted"
	case diff.IsRenamed:
		return "renamed"
	}
	return "modified"
}

func fileStats(diffs []git.ParsedDiff) []jsonx.Obj {
	stats := make([]jsonx.Obj, 0, len(diffs))
	for _, diff := range diffs {
		stats = append(stats, jsonx.Obj{
			{Key: "file", Value: git.FileOf(diff)},
			{Key: "status", Value: fileStatus(diff)},
			{Key: "additions", Value: diff.Additions},
			{Key: "deletions", Value: diff.Deletions},
		})
	}
	return stats
}

func totals(diffs []git.ParsedDiff) (int, int) {
	additions, deletions := 0, 0
	for _, diff := range diffs {
		additions += diff.Additions
		deletions += diff.Deletions
	}
	return additions, deletions
}

func toUnified(diffs []git.ParsedDiff) string {
	out := []string{}
	for _, diff := range diffs {
		if len(diff.Hunks) == 0 {
			continue
		}
		out = append(out, fmt.Sprintf("diff --git a/%s b/%s", diff.OldFile, diff.NewFile))
		if diff.IsNew {
			out = append(out, "--- /dev/null")
		} else {
			out = append(out, "--- a/"+diff.OldFile)
		}
		if diff.IsDeleted {
			out = append(out, "+++ /dev/null")
		} else {
			out = append(out, "+++ b/"+diff.NewFile)
		}
		for _, hunk := range diff.Hunks {
			out = append(out, hunk.Header)
			for _, line := range hunk.Lines {
				prefix := " "
				switch line.Type {
				case "add":
					prefix = "+"
				case "delete":
					prefix = "-"
				}
				out = append(out, prefix+line.Content)
			}
		}
	}
	return strings.Join(out, "\n")
}

type renderContext struct {
	scope, gitCommand, repo string
}

type renderedDiff struct {
	text    string
	omitted []git.OmittedFile
}

var summaryHeading = regexp.MustCompile(`^# Git Diff Summary\n+`)

func joinNonEmpty(sep string, parts ...string) string {
	kept := []string{}
	for _, part := range parts {
		if part != "" {
			kept = append(kept, part)
		}
	}
	return strings.Join(kept, sep)
}

func renderOnce(diffs []git.ParsedDiff, maxLines int, format string, c renderContext) renderedDiff {
	fitted := git.FitDiffsToBudget(diffs, maxLines)
	omittedFiles := map[string]bool{}
	for _, entry := range fitted.Omitted {
		omittedFiles[entry.File] = true
	}
	inlined := []git.ParsedDiff{}
	for _, diff := range fitted.Diffs {
		if !omittedFiles[git.FileOf(diff)] {
			inlined = append(inlined, diff)
		}
	}
	omittedSection := git.FormatOmittedSection(fitted.Omitted, git.OmittedOptions{GitCommand: c.gitCommand, Repo: c.repo, MaxListed: MaxListedFiles})
	additions, deletions := totals(diffs)

	switch format {
	case "json":
		listed := fitted.Omitted
		if len(listed) > MaxListedFiles {
			listed = listed[:MaxListedFiles]
		}
		payload := jsonx.Obj{
			{Key: "scope", Value: c.scope},
			{Key: "summary", Value: jsonx.Obj{{Key: "files", Value: len(diffs)}, {Key: "additions", Value: additions}, {Key: "deletions", Value: deletions}}},
			{Key: "files", Value: inlined},
			{Key: "omitted", Value: listed},
			{Key: "omittedCount", Value: len(fitted.Omitted)},
		}.Opt("gitCommand", c.gitCommand)
		return renderedDiff{jsonx.Indent(payload), fitted.Omitted}
	case "raw":
		return renderedDiff{joinNonEmpty("\n\n", toUnified(inlined), omittedSection), fitted.Omitted}
	}

	header := fmt.Sprintf("# %s\n\n%d file(s), +%d -%d", c.scope, len(diffs), additions, deletions)
	if len(fitted.Omitted) > 0 {
		header += fmt.Sprintf("; %d shown in full", len(inlined))
	}
	header += "."
	body := ""
	if len(inlined) > 0 {
		body = summaryHeading.ReplaceAllString(git.NewDiffFormatter().ToMarkdown(inlined), "")
	}
	return renderedDiff{joinNonEmpty("\n\n", header, body, omittedSection), fitted.Omitted}
}

// renderBudgetedDiff renders under the line budget, then halves the budget
// until the text also fits in MaxResultBytes.
func renderBudgetedDiff(diffs []git.ParsedDiff, maxLines int, format string, c renderContext) renderedDiff {
	budget := maxLines
	rendered := renderOnce(diffs, budget, format, c)
	for len(rendered.text) > MaxResultBytes {
		used := budget
		if used <= 0 {
			used = git.FitDiffsToBudget(diffs, 0).UsedLines
		}
		if used <= 1 {
			break
		}
		budget = used / 2
		rendered = renderOnce(diffs, budget, format, c)
	}
	if len(rendered.text) > MaxResultBytes {
		cut := MaxResultBytes
		for cut > 0 && !utf8.RuneStart(rendered.text[cut]) {
			cut--
		}
		rendered.text = fmt.Sprintf("%s\n\n[Truncated to %d KB.]", rendered.text[:cut], MaxResultBytes/1024)
	}
	return rendered
}
