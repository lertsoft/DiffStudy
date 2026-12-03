package cli

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"diffstudy-go/internal/git"
	"diffstudy-go/internal/install"
	"diffstudy-go/internal/jsonx"
	"diffstudy-go/internal/skills"
)

func resolveLibrarySkill(input string) (string, error) {
	normalized := strings.ToLower(strings.TrimSpace(input))
	if normalized == skills.CheckBriefID || normalized == "review" {
		return normalized, nil
	}
	if entry := skills.ResolveSkill(input); entry != nil {
		return entry.ID, nil
	}
	return "", cliError(fmt.Sprintf("Unknown skill '%s'.", input), fmt.Sprintf("Use one of: %s, or check.", skills.DescribeSkillNames()))
}

func padRight(text string, width int) string {
	if n := len([]rune(text)); n < width {
		return text + strings.Repeat(" ", width-n)
	}
	return text
}

func runeLen(text string) int { return len([]rune(text)) }

func printLibraryTable(entries []skills.ArtifactEntry) {
	// The file name is the reference everywhere (Web, MCP, here), so it is the highlighted column.
	header := []string{"Date", "Label", "Project", "File"}
	rows := make([][]string, len(entries))
	for i, e := range entries {
		project := e.Project
		if project == "" {
			project = "-"
		}
		rows[i] = []string{skills.FormatLocalDateTime(e.ModifiedAt), e.Label, project, e.Name}
	}
	widths := make([]int, len(header))
	for c, title := range header {
		widths[c] = runeLen(title)
		for _, row := range rows {
			widths[c] = max(widths[c], runeLen(row[c]))
		}
	}
	pad := func(cells []string) string {
		out := make([]string, len(cells)-1)
		for c := range out {
			out[c] = padRight(cells[c], widths[c])
		}
		return strings.Join(out, "  ")
	}
	stdout(gray(pad(header) + "  " + header[len(header)-1]))
	for _, row := range rows {
		stdout(pad(row) + "  " + yellow(row[len(row)-1]))
	}
}

// artifactJSON is an entry as the TS CLI prints it (modifiedAt as an ISO string).
func artifactJSON(e skills.ArtifactEntry) jsonx.Obj {
	return jsonx.Obj{
		{Key: "path", Value: e.Path},
		{Key: "name", Value: e.Name},
		{Key: "format", Value: e.Format},
		{Key: "size", Value: e.Size},
		{Key: "modifiedAt", Value: skills.ISOTime(e.ModifiedAt)},
		{Key: "kind", Value: e.Kind},
	}.Opt("skillId", e.SkillID).
		Set("label", e.Label).
		Opt("project", e.Project).
		Opt("repo", e.Repo).
		Opt("scope", e.Scope).
		Opt("focus", e.Focus).
		Opt("source", e.Source).
		Set("inLibrary", e.InLibrary)
}

var listPosition = regexp.MustCompile(`^\d+$`)

func libraryCmd() *cobra.Command {
	var skill, project, open string
	var asJSON bool
	cmd := &cobra.Command{Use: "library", Short: "List saved results, newest first, or open one", Args: cobra.NoArgs}
	cmd.Flags().StringVar(&skill, "skill", "", fmt.Sprintf("Only results from one skill: %s, or check", skills.DescribeSkillNames()))
	cmd.Flags().StringVar(&project, "project", "", "Only results for one project (its folder name)")
	number := addCount(cmd, "number", "n", 20, 0, "How many to show (0 = all)")
	cmd.Flags().StringVar(&open, "open", "", "Open one: latest (newest matching the filters), a file name, an artifact:// link, or a path")
	cmd.Flags().BoolVar(&asJSON, "json", false, "Print JSON")
	examples(cmd, "diffstudy library", "diffstudy library --skill diagram --project api", "diffstudy library --open latest")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		library := skills.DefaultArtifactDir()
		skillID := ""
		if skill != "" {
			id, err := resolveLibrarySkill(skill)
			if err != nil {
				return err
			}
			skillID = id
		}
		filterParts := []string{}
		if skill != "" {
			filterParts = append(filterParts, "--skill "+skill)
		}
		if project != "" {
			filterParts = append(filterParts, "--project "+project)
		}
		filters := strings.Join(filterParts, " ")

		if cmd.Flags().Changed("open") {
			ref := strings.TrimSpace(open)
			if listPosition.MatchString(ref) {
				return cliError(fmt.Sprintf("'%s' is a list position, not a saved result.", ref), "Pass its file name from `diffstudy library`, or latest.")
			}
			var entry *skills.ArtifactEntry
			if filters != "" && ref == "latest" {
				if found := skills.ListArtifacts(skills.ListOptions{Limit: 1, Skill: skillID, Project: project}); len(found) > 0 {
					entry = &found[0]
				}
			} else {
				entry = skills.ResolveArtifact(expandHome(ref), library)
			}
			if entry == nil {
				return cliError(fmt.Sprintf("No saved result matches '%s'.", open), "See what is there with `diffstudy library`.")
			}
			stdout(entry.Path)
			install.OpenInBrowser(entry.Path)
			return nil
		}

		entries := skills.ListArtifacts(skills.ListOptions{Limit: number.value, Skill: skillID, Project: project})
		if asJSON {
			list := make([]jsonx.Obj, len(entries))
			for i, e := range entries {
				list[i] = artifactJSON(e)
			}
			stdout(jsonx.Indent(list))
			return nil
		}
		if len(entries) == 0 {
			if filters != "" {
				stdout(fmt.Sprintf("No saved results match %s. Run `diffstudy library` to see everything.", filters))
			} else {
				stdout("Your library is empty.", "Study guides and diagrams are saved here automatically; reports are saved with --save.", gray("Library folder: "+library))
			}
			return nil
		}
		printLibraryTable(entries)
		stdout(gray("\nLibrary folder: " + library))
		openHint := "Open one: diffstudy library "
		if filters != "" {
			openHint += filters + " "
		}
		stdout(gray(openHint + "--open <file|latest>"))
		return nil
	}
	return cmd
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func saveCmd() *cobra.Command {
	var skill, label, scope, focus string
	var open bool
	cmd := &cobra.Command{
		Use:   "save [file]",
		Short: "Save a result (HTML or Markdown) to the library; reads stdin when no file is given",
		Args:  cobra.MaximumNArgs(1),
	}
	cmd.Flags().StringVar(&skill, "skill", "", fmt.Sprintf("What produced it: %s, or check", skills.DescribeSkillNames()))
	cmd.Flags().StringVar(&label, "label", "", "Short subject for the file name, e.g. api-local-changes")
	cmd.Flags().StringVar(&scope, "scope", "", `What it covers, e.g. "Branch main...feature"`)
	cmd.Flags().StringVar(&focus, "focus", "", "The question it answers")
	cmd.Flags().BoolVar(&open, "open", false, "Open the saved file")
	examples(cmd, "diffstudy save /tmp/guide.html --skill study", "cat report.md | diffstudy save --skill security-check")
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		library, _ := filepath.Abs(skills.DefaultArtifactDir())
		source := ""
		if len(args) > 0 {
			source, _ = filepath.Abs(expandHome(args[0]))
		}
		cwd, _ := os.Getwd()
		repo := git.FindGitRoot(cwd)
		project := ""
		if repo != "" {
			project = filepath.Base(repo)
		}
		skillID := ""
		if skill != "" {
			id, err := resolveLibrarySkill(skill)
			if err != nil {
				return err
			}
			skillID = id
		}
		needSkill := cliError("Pass --skill so the library knows what this is.", fmt.Sprintf("Use one of: %s, or check.", skills.DescribeSkillNames()))
		var saved string

		if source != "" && filepath.Dir(source) == library {
			if !fileExists(source) {
				return cliError("File not found: "+source, "")
			}
			saved = source
			if skills.ReadArtifactMetadata(source) == nil {
				if skillID == "" {
					return needSkill
				}
				skills.WriteArtifactMetadata(source, skills.ArtifactMetadata{Skill: skillID, Label: label, Repo: repo, Project: project, Scope: scope, Focus: focus, Source: "agent", CreatedAt: skills.ISOTime(time.Now())})
			}
		} else {
			if source != "" && !fileExists(source) {
				return cliError("File not found: "+source, "")
			}
			if skillID == "" {
				return needSkill
			}
			var raw []byte
			var err error
			if source != "" {
				raw, err = os.ReadFile(source)
			} else {
				raw, err = io.ReadAll(os.Stdin)
			}
			if err != nil {
				return err
			}
			if strings.TrimSpace(string(raw)) == "" {
				return cliError("Nothing to save: the input is empty.", "")
			}
			ext := ""
			if source != "" {
				ext = strings.ToLower(filepath.Ext(source))
			}
			html := skills.ExtractHTMLDocument(string(raw))
			isHTML := ext == ".html" || ext == ".htm" || (ext != ".md" && html != "")
			if label == "" {
				subject := "result"
				if source != "" {
					base := filepath.Base(source)
					subject = strings.TrimSuffix(base, filepath.Ext(base))
				}
				name := project
				if name == "" {
					name = "project"
				}
				label = skills.BuildArtifactLabel(name, subject, focus)
			}
			options := skills.SaveOptions{
				SkillID:  skillID,
				Label:    label,
				Metadata: &skills.ArtifactMetadata{Repo: repo, Project: project, Scope: scope, Focus: focus, Source: "agent"},
			}
			if isHTML {
				options.Content, options.Extension = html, "html"
				if html == "" {
					options.Content = string(raw)
				}
			} else {
				options.Content, options.Extension = string(raw), "md"
			}
			saved, err = skills.SaveSkillArtifact(options)
			if err != nil {
				return err
			}
		}
		stdout(formatSavedLines(saved, true)...)
		if open {
			install.OpenInBrowser(saved)
		}
		return nil
	}
	return cmd
}
