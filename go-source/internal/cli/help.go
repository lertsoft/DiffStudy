package cli

// Help screens and parse errors in the TypeScript CLI's words. That CLI uses
// commander, so this file ports commander's help layout (Help.formatHelp and
// Help.wrap) and its parse-error messages, in place of cobra's. The Go test
// TestHelpMatchesTheTypeScriptCLI compares them with text captured from the
// TypeScript CLI (scripts/sync-go-help.ts).

import (
	"fmt"
	"io"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/charmbracelet/x/term"
	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

const (
	// annArgs holds "name\tdescription" lines for the Arguments section.
	annArgs = "diffstudy/args"
	// annValue overrides a flag's value name, e.g. "[apps]".
	annValue = "diffstudy/value"
)

// flagValueNames are the value names commander shows after a flag
// (`--commit <sha>`). Boolean flags take none.
var flagValueNames = map[string]string{
	"base":           "<ref>",
	"head":           "<ref>",
	"commit":         "<sha>",
	"compare":        "<sha>",
	"dir":            "<path>",
	"out":            "<path>",
	"repo":           "<path>",
	"focus":          "<text>",
	"label":          "<text>",
	"scope":          "<text>",
	"format":         "<format>",
	"theme":          "<theme>",
	"include":        "<checks>",
	"max-diff-lines": "<n>",
	"open":           "<which>",
	"project":        "<name>",
	"skill":          "<name>",
	"number":         "<count>",
	"port":           "<port>",
	"target":         "<ids>",
	"use":            "<provider>",
}

func flagValueName(flag *pflag.Flag) string {
	if names := flag.Annotations[annValue]; len(names) > 0 {
		return names[0]
	}
	if flag.Value.Type() == "bool" {
		return ""
	}
	if name, ok := flagValueNames[flag.Name]; ok {
		return name
	}
	return "<value>"
}

// flagTerm is the flag as commander declares it: `-o, --out <path>`.
func flagTerm(flag *pflag.Flag) string {
	term := "--" + flag.Name
	if flag.Shorthand != "" {
		term = "-" + flag.Shorthand + ", " + term
	}
	if value := flagValueName(flag); value != "" {
		term += " " + value
	}
	return term
}

type helpItem struct{ term, description string }

// optionDescription is commander's: the description, then the choices and
// the default of an option that takes a value, written as JSON.
func optionDescription(flag *pflag.Flag) string {
	var extra []string
	if choice, ok := flag.Value.(*choiceFlag); ok {
		quoted := make([]string, len(choice.choices))
		for i, c := range choice.choices {
			quoted[i] = strconv.Quote(c)
		}
		extra = append(extra, "choices: "+strings.Join(quoted, ", "))
	}
	if flag.DefValue != "" && flag.DefValue != "[]" && flag.Value.Type() != "bool" && flag.NoOptDefVal == "" {
		if _, isCount := flag.Value.(*countFlag); isCount {
			extra = append(extra, "default: "+flag.DefValue)
		} else {
			extra = append(extra, "default: "+strconv.Quote(flag.DefValue))
		}
	}
	if len(extra) == 0 {
		return flag.Usage
	}
	return fmt.Sprintf("%s (%s)", flag.Usage, strings.Join(extra, ", "))
}

// commandOptions are the command's own options in declaration order, then the
// version and help options, as commander lists them.
func commandOptions(cmd *cobra.Command) []helpItem {
	var items []helpItem
	add := func(flag *pflag.Flag) {
		if flag.Hidden || flag.Name == "help" || flag.Name == "version" {
			return
		}
		items = append(items, helpItem{flagTerm(flag), optionDescription(flag)})
	}
	local := cmd.LocalNonPersistentFlags()
	visitInOrder(cmd.Flags(), func(flag *pflag.Flag) {
		if local.Lookup(flag.Name) != nil {
			add(flag)
		}
	})
	visitInOrder(cmd.PersistentFlags(), add)
	if !cmd.HasParent() && cmd.Version != "" {
		items = append([]helpItem{{"-V, --version", "output the version number"}}, items...)
	}
	return append(items, helpItem{"-h, --help", "display help for command"})
}

// visitInOrder visits flags in declaration order. pflag's copies (LocalFlags and
// the like) are sorted, so the order comes from the command's own flag sets.
func visitInOrder(flags *pflag.FlagSet, fn func(*pflag.Flag)) {
	sorted := flags.SortFlags
	flags.SortFlags = false
	flags.VisitAll(fn)
	flags.SortFlags = sorted
}

// hasOwnOptions is commander's `cmd.options.length`: options besides help.
func hasOwnOptions(cmd *cobra.Command) bool {
	return len(commandOptions(cmd)) > 1
}

type argSpec struct {
	name     string
	required bool
	variadic bool
}

// commandArgs reads the arguments from the Use line: `ask <question...>`.
func commandArgs(cmd *cobra.Command) []argSpec {
	var specs []argSpec
	for _, word := range strings.Fields(cmd.Use)[1:] {
		if len(word) < 3 {
			continue
		}
		spec := argSpec{required: word[0] == '<', name: word[1 : len(word)-1]}
		if strings.HasSuffix(spec.name, "...") {
			spec.variadic, spec.name = true, strings.TrimSuffix(spec.name, "...")
		}
		specs = append(specs, spec)
	}
	return specs
}

func argTerms(cmd *cobra.Command) string {
	return strings.Join(strings.Fields(cmd.Use)[1:], " ")
}

func visibleCommands(cmd *cobra.Command) []*cobra.Command {
	var commands []*cobra.Command
	for _, sub := range cmd.Commands() {
		if !sub.Hidden {
			commands = append(commands, sub)
		}
	}
	return commands
}

// subcommandTerm is `install [options]` or `ask [options] <question...>`.
func subcommandTerm(cmd *cobra.Command) string {
	term := cmd.Name()
	if hasOwnOptions(cmd) {
		term += " [options]"
	}
	if args := argTerms(cmd); args != "" {
		term += " " + args
	}
	return term
}

func commandUsage(cmd *cobra.Command) string {
	parts := []string{"[options]"}
	if len(visibleCommands(cmd)) > 0 {
		parts = append(parts, "[command]")
	}
	if args := argTerms(cmd); args != "" {
		parts = append(parts, args)
	}
	return cmd.CommandPath() + " " + strings.Join(parts, " ")
}

func commandDescription(cmd *cobra.Command) string {
	if cmd.Long != "" {
		return cmd.Long
	}
	return cmd.Short
}

var (
	manualIndent = regexp.MustCompile("\n[ \f\t\v\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]+")
	wrapRegexps  = map[int]*regexp.Regexp{}
)

// wrapHelp is commander's Help.wrap: wrap to width, indenting lines after the
// first; text that is already indented by hand, or too narrow, stays as is.
func wrapHelp(text string, width, indent int) string {
	if manualIndent.MatchString(text) {
		return text
	}
	columnWidth := width - indent
	if columnWidth < 40 {
		return text
	}
	runes := []rune(text)
	if indent > len(runes) {
		indent = len(runes)
	}
	leading, column := string(runes[:indent]), strings.Replace(string(runes[indent:]), "\r\n", "\n", 1)
	pattern, ok := wrapRegexps[columnWidth]
	if !ok {
		breaks := `\s\x{200B}`
		pattern = regexp.MustCompile(fmt.Sprintf("\n|.{1,%d}([%s]|$)|[^%s]+?([%s]|$)", columnWidth-1, breaks, breaks, breaks))
		wrapRegexps[columnWidth] = pattern
	}
	lines := pattern.FindAllString(column, -1)
	pad := strings.Repeat(" ", indent)
	for i, line := range lines {
		switch {
		case line == "\n":
			lines[i] = ""
		case i > 0:
			lines[i] = pad + strings.TrimRight(line, " \t\n\f\r\v\u00a0\u200b")
		default:
			lines[i] = strings.TrimRight(line, " \t\n\f\r\v\u00a0\u200b")
		}
	}
	return leading + strings.Join(lines, "\n")
}

func padEnd(text string, width int) string {
	if n := len([]rune(text)); n < width {
		return text + strings.Repeat(" ", width-n)
	}
	return text
}

func indentLines(text string) string {
	return "  " + strings.ReplaceAll(text, "\n", "\n  ")
}

// formatHelp is commander's Help.formatHelp, with the root's commands grouped
// like the TypeScript CLI's, then any text added after the help.
func formatHelp(cmd *cobra.Command, width int) string {
	arguments := []helpItem{}
	descriptions := map[string]string{}
	for _, line := range strings.Split(cmd.Annotations[annArgs], "\n") {
		if name, description, ok := strings.Cut(line, "\t"); ok {
			descriptions[name] = description
		}
	}
	if len(descriptions) > 0 {
		for _, spec := range commandArgs(cmd) {
			arguments = append(arguments, helpItem{spec.name, descriptions[spec.name]})
		}
	}
	options := commandOptions(cmd)
	var commands []helpItem
	for _, sub := range visibleCommands(cmd) {
		commands = append(commands, helpItem{subcommandTerm(sub), sub.Short})
	}

	termWidth := 0
	for _, list := range [][]helpItem{arguments, options, commands} {
		for _, item := range list {
			termWidth = max(termWidth, len([]rune(item.term)))
		}
	}
	formatItem := func(item helpItem) string {
		if item.description == "" {
			return item.term
		}
		return wrapHelp(padEnd(item.term, termWidth+2)+item.description, width-2, termWidth+2)
	}
	formatList := func(items []helpItem) string {
		lines := make([]string, len(items))
		for i, item := range items {
			lines[i] = indentLines(formatItem(item))
		}
		return strings.Join(lines, "\n")
	}

	output := []string{"Usage: " + commandUsage(cmd), ""}
	if description := commandDescription(cmd); description != "" {
		output = append(output, wrapHelp(description, width, 0), "")
	}
	if len(arguments) > 0 {
		output = append(output, "Arguments:", formatList(arguments), "")
	}
	output = append(output, "Options:", formatList(options), "")
	if len(commands) > 0 {
		if cmd.HasParent() || len(cmd.Groups()) == 0 {
			output = append(output, "Commands:", formatList(commands), "")
		} else {
			output = append(output, groupedCommands(cmd, formatItem)+"\n")
		}
	}
	help := strings.Join(output, "\n")
	if after := cmd.Annotations["after"]; after != "" {
		help += after + "\n"
	}
	return help
}

// groupedCommands lists the root's commands under their group titles.
func groupedCommands(cmd *cobra.Command, formatItem func(helpItem) string) string {
	var sections []string
	for _, group := range cmd.Groups() {
		lines := []string{group.Title}
		for _, sub := range visibleCommands(cmd) {
			if sub.GroupID == group.ID {
				lines = append(lines, indentLines(formatItem(helpItem{subcommandTerm(sub), sub.Short})))
			}
		}
		if len(lines) > 1 {
			sections = append(sections, strings.Join(lines, "\n"))
		}
	}
	return strings.Join(sections, "\n\n")
}

// helpWidth is the terminal's width, or 80 when the output is not a terminal.
func helpWidth(file *os.File) int {
	if isTerminal(file) {
		if width, _, err := term.GetSize(file.Fd()); err == nil && width > 0 {
			return width
		}
	}
	return 80
}

func writeHelp(cmd *cobra.Command, toStderr bool) {
	file, out := os.Stdout, io.Writer(cmd.OutOrStdout())
	if toStderr {
		file, out = os.Stderr, cmd.ErrOrStderr()
	}
	fmt.Fprint(out, formatHelp(cmd, helpWidth(file)))
}

// helpCommand is commander's `help [command]` for parent's subcommands. An
// unknown name prints parent's help to stderr and fails, like commander.
func helpCommand(parent *cobra.Command) *cobra.Command {
	return &cobra.Command{
		Use:   "help [command]",
		Short: "display help for command",
		Args:  cobra.ArbitraryArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) == 0 {
				writeHelp(parent, false)
				return nil
			}
			for _, sub := range parent.Commands() {
				if sub != cmd && (sub.Name() == args[0] || sub.HasAlias(args[0])) {
					writeHelp(sub, false)
					return nil
				}
			}
			writeHelp(parent, true)
			return exitCode(1)
		},
	}
}

// showHelpOrUnknown is the action of a command that only groups subcommands:
// bare, it prints its help to stderr and fails; with a word, the word is an
// unknown command.
func showHelpOrUnknown(cmd *cobra.Command, args []string) error {
	if len(args) == 0 {
		writeHelp(cmd, true)
		return exitCode(1)
	}
	var names []string
	for _, sub := range visibleCommands(cmd) {
		names = append(names, sub.Name())
	}
	return parseFailure(cmd, fmt.Sprintf("error: unknown command '%s'%s", args[0], suggestSimilar(args[0], names)))
}

// ---------------------------------------------------------------------------
// Parse errors

// ParseError is a commander-style parse error: "error: ..." in red, then a
// pointer to the command's help.
type ParseError struct {
	Message string
	Hint    string
}

func (e *ParseError) Error() string { return e.Message }

func parseFailure(cmd *cobra.Command, message string) error {
	return &ParseError{Message: message, Hint: fmt.Sprintf("See the options: %s --help", cmd.CommandPath())}
}

// strictArgs checks the arguments against the Use line, with commander's
// messages: the first missing required argument, or too many.
func strictArgs(cmd *cobra.Command, args []string) error {
	specs := commandArgs(cmd)
	for i, spec := range specs {
		if spec.required && i >= len(args) {
			return parseFailure(cmd, fmt.Sprintf("error: missing required argument '%s'", spec.name))
		}
	}
	if len(specs) > 0 && specs[len(specs)-1].variadic {
		return nil
	}
	if len(args) > len(specs) {
		plural := "s"
		if len(specs) == 1 {
			plural = ""
		}
		return parseFailure(cmd, fmt.Sprintf("error: too many arguments for '%s'. Expected %d argument%s but got %d.", cmd.Name(), len(specs), plural, len(args)))
	}
	return nil
}

var (
	unknownLongFlag   = regexp.MustCompile(`^unknown flag: (--\S+)$`)
	unknownShortFlag  = regexp.MustCompile(`^unknown shorthand flag: '.+' in (-\S+)$`)
	missingLongValue  = regexp.MustCompile(`^flag needs an argument: --(\S+)$`)
	missingShortValue = regexp.MustCompile(`^flag needs an argument: '(.)' in -\S+$`)
	invalidValue      = regexp.MustCompile(`^invalid argument ("(?:[^"\\]|\\.)*") for "(?:-., )?--(\S+)" flag: (.*)$`)
)

// flagError turns pflag's parse errors into commander's messages.
func flagError(cmd *cobra.Command, err error) error {
	message := err.Error()
	lookup := func(name string, short bool) *pflag.Flag {
		if short {
			return cmd.Flags().ShorthandLookup(name)
		}
		return cmd.Flags().Lookup(name)
	}
	if m := unknownLongFlag.FindStringSubmatch(message); m != nil {
		flag, _, _ := strings.Cut(m[1], "=")
		var candidates []string
		for current := cmd; current != nil; current = current.Parent() {
			for _, item := range commandOptions(current) {
				for _, word := range strings.Fields(strings.ReplaceAll(item.term, ",", "")) {
					if strings.HasPrefix(word, "--") {
						candidates = append(candidates, word)
					}
				}
			}
		}
		return parseFailure(cmd, fmt.Sprintf("error: unknown option '%s'%s", flag, suggestSimilar(flag, candidates)))
	}
	if m := unknownShortFlag.FindStringSubmatch(message); m != nil {
		return parseFailure(cmd, fmt.Sprintf("error: unknown option '%s'", m[1]))
	}
	for i, pattern := range []*regexp.Regexp{missingLongValue, missingShortValue} {
		if m := pattern.FindStringSubmatch(message); m != nil {
			if flag := lookup(m[1], i == 1); flag != nil {
				return parseFailure(cmd, fmt.Sprintf("error: option '%s' argument missing", flagTerm(flag)))
			}
		}
	}
	if m := invalidValue.FindStringSubmatch(message); m != nil {
		if flag := lookup(m[2], false); flag != nil {
			value, unquoteErr := strconv.Unquote(m[1])
			if unquoteErr != nil {
				value = m[1]
			}
			return parseFailure(cmd, fmt.Sprintf("error: option '%s' argument '%s' is invalid. %s", flagTerm(flag), value, m[3]))
		}
	}
	return parseFailure(cmd, "error: "+message)
}

// suggestSimilar is commander's suggestSimilar: the closest candidates within
// three edits, as "\n(Did you mean …?)".
func suggestSimilar(word string, candidates []string) string {
	seen := map[string]bool{}
	searchingOptions := strings.HasPrefix(word, "--")
	if searchingOptions {
		word = word[2:]
	}
	var similar []string
	best := 3
	for _, candidate := range candidates {
		if seen[candidate] {
			continue
		}
		seen[candidate] = true
		if searchingOptions {
			candidate = strings.TrimPrefix(candidate, "--")
		}
		if len([]rune(candidate)) <= 1 {
			continue
		}
		distance := damerauDistance(word, candidate)
		length := max(len([]rune(word)), len([]rune(candidate)))
		if float64(length-distance)/float64(length) > 0.4 {
			if distance < best {
				best, similar = distance, []string{candidate}
			} else if distance == best {
				similar = append(similar, candidate)
			}
		}
	}
	sort.Strings(similar)
	if searchingOptions {
		for i := range similar {
			similar[i] = "--" + similar[i]
		}
	}
	switch len(similar) {
	case 0:
		return ""
	case 1:
		return fmt.Sprintf("\n(Did you mean %s?)", similar[0])
	}
	return fmt.Sprintf("\n(Did you mean one of %s?)", strings.Join(similar, ", "))
}

// damerauDistance is commander's edit distance: insertions, deletions,
// substitutions and swaps of neighbours, capped once the lengths differ by
// more than three.
func damerauDistance(a, b string) int {
	ra, rb := []rune(a), []rune(b)
	if diff := len(ra) - len(rb); diff > 3 || diff < -3 {
		return max(len(ra), len(rb))
	}
	d := make([][]int, len(ra)+1)
	for i := range d {
		d[i] = make([]int, len(rb)+1)
		d[i][0] = i
	}
	for j := range d[0] {
		d[0][j] = j
	}
	for j := 1; j <= len(rb); j++ {
		for i := 1; i <= len(ra); i++ {
			cost := 1
			if ra[i-1] == rb[j-1] {
				cost = 0
			}
			d[i][j] = min(d[i-1][j]+1, d[i][j-1]+1, d[i-1][j-1]+cost)
			if i > 1 && j > 1 && ra[i-1] == rb[j-2] && ra[i-2] == rb[j-1] {
				d[i][j] = min(d[i][j], d[i-2][j-2]+1)
			}
		}
	}
	return d[len(ra)][len(rb)]
}

// applyCommanderConventions gives every command commander's help, its help
// subcommands, and its argument checks. Call it once every command is added.
func applyCommanderConventions(root *cobra.Command) {
	root.SetHelpFunc(func(cmd *cobra.Command, args []string) { writeHelp(cmd, false) })
	root.SetFlagErrorFunc(flagError)
	help := helpCommand(root)
	help.GroupID = "setup"
	root.SetHelpCommand(help)
	var walk func(cmd *cobra.Command)
	walk = func(cmd *cobra.Command) {
		for _, sub := range cmd.Commands() {
			if sub == help {
				continue
			}
			if sub.HasSubCommands() {
				sub.Args = cobra.ArbitraryArgs
				sub.RunE = showHelpOrUnknown
				sub.AddCommand(helpCommand(sub))
			} else if sub.Args == nil {
				sub.Args = strictArgs
			}
			walk(sub)
		}
	}
	walk(root)
}
