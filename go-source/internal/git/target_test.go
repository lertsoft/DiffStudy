package git

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func gitIn(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// newRepo is a repository with one commit of app.js on main.
func newRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	gitIn(t, dir, "init", "-q", "-b", "main")
	gitIn(t, dir, "config", "user.email", "test@example.com")
	gitIn(t, dir, "config", "user.name", "Test")
	gitIn(t, dir, "config", "commit.gpgsign", "false")
	writeFile(t, filepath.Join(dir, "app.js"), "one\n")
	gitIn(t, dir, "add", ".")
	gitIn(t, dir, "commit", "-q", "-m", "First")
	return dir
}

func errorCode(err error) string {
	var de *DiffStudyError
	if errors.As(err, &de) {
		return de.Code
	}
	return ""
}

func TestParseTarget(t *testing.T) {
	local, err := ParseTarget(TargetInput{}, SurfaceWeb)
	if err != nil || local.Kind != TargetLocal {
		t.Fatalf("empty input: %+v %v", local, err)
	}
	branch, _ := ParseTarget(TargetInputFrom(map[string]any{"base": "main"}), SurfaceWeb)
	if branch.Kind != TargetBranch || branch.Head != "HEAD" || branch.Direct {
		t.Errorf("base only: %+v", branch)
	}
	staged, _ := ParseTarget(TargetInputFrom(map[string]any{"staged": "true"}), SurfaceWeb)
	if staged.Kind != TargetStaged {
		t.Errorf("staged=true query: %+v", staged)
	}

	_, err = ParseTarget(TargetInput{Staged: true, Commit: "abc"}, SurfaceCLI)
	if errorCode(err) != "target-conflict" || err.Error() != "Choose one target, not --staged and --commit." {
		t.Errorf("conflict: %v", err)
	}
	_, err = ParseTarget(TargetInput{Compare: "def"}, SurfaceMCP)
	if errorCode(err) != "target-incomplete" || err.Error() != "compare needs commit." {
		t.Errorf("compare alone: %v", err)
	}
	_, err = ParseTarget(TargetInput{Head: "feature"}, SurfaceCLI)
	if errorCode(err) != "target-incomplete" || !strings.Contains(err.(*DiffStudyError).Hint, "--base main --head feature") {
		t.Errorf("head alone: %v", err)
	}
}

func TestDescribeAndFormatTargets(t *testing.T) {
	cases := []struct {
		target DiffTarget
		scope  string
		slug   string
		git    string
		args   string
	}{
		{DiffTarget{Kind: TargetLocal}, "Local changes", "local-changes", "git diff", ""},
		{DiffTarget{Kind: TargetStaged}, "Staged changes", "staged-changes", "git diff --cached", "--staged"},
		{DiffTarget{Kind: TargetCommit, Commit: "abcdef1234567890"}, "Commit abcdef123456", "abcdef1", "git show -m --first-parent abcdef1234567890", "--commit abcdef1234567890"},
		{DiffTarget{Kind: TargetBranch, Base: "main", Head: "feature", Direct: true}, "Branch main..feature", "main-feature", "git diff main..feature", "--base main --head feature --direct"},
		{DiffTarget{Kind: TargetProject}, "Whole project", "project", "", "--project"},
	}
	for _, c := range cases {
		d := DescribeTarget(c.target)
		if d.Scope != c.scope || d.Slug != c.slug || d.GitCommand != c.git {
			t.Errorf("DescribeTarget(%+v) = %+v", c.target, d)
		}
		if got := strings.Join(TargetToCLIArgs(c.target), " "); got != c.args {
			t.Errorf("TargetToCLIArgs(%+v) = %q", c.target, got)
		}
	}
	if got := FormatCLICommand("brief study", DiffTarget{Kind: TargetBranch, Base: "main", Head: "HEAD"}, "/tmp/my repo"); got != "diffstudy -C '/tmp/my repo' brief study --base main" {
		t.Errorf("FormatCLICommand = %q", got)
	}
	if got := ShellQuote("it's"); got != `'it'\''s'` {
		t.Errorf("ShellQuote = %q", got)
	}
}

func TestBadRefsBecomeUserErrors(t *testing.T) {
	repo := newRepo(t)
	g := NewGitExtractor(repo)
	target := DiffTarget{Kind: TargetCommit, Commit: "nope123"}
	_, err := GetTargetDiffs(g, target, SurfaceWeb)
	if errorCode(err) != "ref-not-found" || !strings.Contains(err.Error(), "nope123") {
		t.Fatalf("bad commit: %v", err)
	}
	branchErr := ToUserError(errors.New("Branch not found: feature"), ErrorContext{Repo: repo, Surface: SurfaceWeb})
	if errorCode(branchErr) != "ref-not-found" || !strings.HasPrefix(branchErr.Error(), "Branch 'feature' not found") {
		t.Errorf("missing branch: %v", branchErr)
	}
	if empty := EmptyDiffError(DiffTarget{Kind: TargetLocal}, SurfaceWeb); empty.Code != "empty-diff" {
		t.Errorf("EmptyDiffError code = %s", empty.Code)
	}
}

func TestMergeCommitDiffsAgainstFirstParent(t *testing.T) {
	repo := newRepo(t)
	gitIn(t, repo, "checkout", "-q", "-b", "feature")
	writeFile(t, filepath.Join(repo, "feature.js"), "feature\n")
	gitIn(t, repo, "add", ".")
	gitIn(t, repo, "commit", "-q", "-m", "Feature")
	gitIn(t, repo, "checkout", "-q", "main")
	writeFile(t, filepath.Join(repo, "main.js"), "main\n")
	gitIn(t, repo, "add", ".")
	gitIn(t, repo, "commit", "-q", "-m", "Main")
	gitIn(t, repo, "merge", "-q", "--no-ff", "-m", "Merge feature", "feature")
	merge := gitIn(t, repo, "rev-parse", "HEAD")

	diffs, err := NewGitExtractor(repo).GetCommitDiff(merge, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(diffs) != 1 || diffs[0].NewFile != "feature.js" || diffs[0].Additions != 1 {
		t.Fatalf("merge diff should be what the merge brought in: %+v", diffs)
	}

	root := gitIn(t, repo, "rev-list", "--max-parents=0", "HEAD")
	first, err := NewGitExtractor(repo).GetCommitDiff(root, "")
	if err != nil || len(first) != 1 || first[0].NewFile != "app.js" {
		t.Fatalf("root commit diff: %+v %v", first, err)
	}
	if subject := NewGitExtractor(repo).GetCommitSubject(merge); subject != "Merge feature" {
		t.Errorf("GetCommitSubject = %q", subject)
	}

	history, err := NewGitExtractor(repo).GetCommitHistory(10)
	if err != nil {
		t.Fatal(err)
	}
	mainTip := gitIn(t, repo, "rev-parse", "HEAD^1")
	if history[0].Hash != merge || history[0].Parent != mainTip {
		t.Errorf("merge should list its first parent: %+v", history[0])
	}
	if last := history[len(history)-1]; last.Hash != root || last.Parent != "" {
		t.Errorf("root commit should have no parent: %+v", last)
	}
}

func TestUntrackedFilesStayInsideTheRepository(t *testing.T) {
	repo := newRepo(t)
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "secret.txt"), "TOP SECRET\n")
	writeFile(t, filepath.Join(repo, "notes.md"), "# Notes\n")
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(repo, "link.txt")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	if err := os.Symlink(outside, filepath.Join(repo, "linked-dir")); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(repo, "big.log"), strings.Repeat("x", MaxUntrackedFileBytes+1))

	diffs, err := NewGitExtractor(repo).GetUntrackedDiffs()
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]ParsedDiff{}
	for _, diff := range diffs {
		byName[diff.NewFile] = diff
		for _, hunk := range diff.Hunks {
			for _, line := range hunk.Lines {
				if strings.Contains(line.Content, "TOP SECRET") {
					t.Fatalf("%s leaked a file outside the repository", diff.NewFile)
				}
			}
		}
	}
	if notes := byName["notes.md"]; !notes.Untracked || notes.Additions != 1 {
		t.Errorf("notes.md: %+v", notes)
	}
	if link := byName["link.txt"]; !link.IsSymlink || link.Additions != 1 {
		t.Errorf("link.txt should be shown as a link: %+v", link)
	}
	if big := byName["big.log"]; big.ContentOmitted != "too-large" || len(big.Hunks) != 0 {
		t.Errorf("big.log: %+v", big)
	}

	tree, err := NewGitExtractor(repo).ReadWorkingTree()
	if err != nil || tree.ChangedFiles != 4 || len(tree.Fingerprint) != 64 {
		t.Fatalf("ReadWorkingTree: %+v %v", tree, err)
	}
	writeFile(t, filepath.Join(repo, "more.md"), "more\n")
	again, _ := NewGitExtractor(repo).ReadWorkingTree()
	if again.Fingerprint == tree.Fingerprint || again.ChangedFiles != 5 {
		t.Errorf("fingerprint should change with the tree: %+v", again)
	}
}

func TestHashPartsKeepsInvalidUTF8Apart(t *testing.T) {
	if hashParts([]string{"?? name-\xff\x00"}) == hashParts([]string{"?? name-\xfe\x00"}) {
		t.Error("distinct invalid UTF-8 bytes must hash differently")
	}
	if hashParts([]string{"ab", "c"}) == hashParts([]string{"a", "bc"}) {
		t.Error("part boundaries must count")
	}
}

func TestFingerprintKeepsNonUTF8PathsApart(t *testing.T) {
	repo := newRepo(t)
	first := filepath.Join(repo, "name-\xff")
	if err := os.WriteFile(first, []byte("same\n"), 0o644); err != nil {
		t.Skipf("this file system rejects names that are not UTF-8: %v", err)
	}
	before, err := NewGitExtractor(repo).ReadWorkingTree()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(first, filepath.Join(repo, "name-\xfe")); err != nil {
		t.Fatal(err)
	}
	after, err := NewGitExtractor(repo).ReadWorkingTree()
	if err != nil {
		t.Fatal(err)
	}
	if before.Fingerprint == after.Fingerprint {
		t.Error("renaming an untracked file to another invalid UTF-8 name should change the fingerprint")
	}
}

func TestFitDiffsToBudget(t *testing.T) {
	lines := func(n int) []ParsedHunk {
		hunk := ParsedHunk{}
		for i := 0; i < n; i++ {
			hunk.Lines = append(hunk.Lines, ParsedLine{Type: "add", Content: "x"})
		}
		return []ParsedHunk{hunk}
	}
	diffs := []ParsedDiff{
		{OldFile: "README.md", NewFile: "README.md", Additions: 50, Hunks: lines(50)},
		{OldFile: "src/app.ts", NewFile: "src/app.ts", Additions: 40, Hunks: lines(40)},
		{OldFile: "bun.lock", NewFile: "bun.lock", Additions: 2, Hunks: lines(2)},
		{OldFile: "/dev/null", NewFile: "new.txt", Untracked: true, ContentOmitted: "file-limit"},
	}
	fitted := FitDiffsToBudget(diffs, 60)
	if len(fitted.Diffs) != 4 || len(fitted.Diffs[1].Hunks) == 0 {
		t.Fatalf("source code should be kept first: %+v", fitted)
	}
	reasons := map[string]string{}
	for _, entry := range fitted.Omitted {
		reasons[entry.File] = entry.Reason
	}
	if reasons["README.md"] != "budget" || reasons["bun.lock"] != "generated" || reasons["new.txt"] != "file-limit" {
		t.Errorf("omitted reasons: %+v", fitted.Omitted)
	}
	section := FormatOmittedSection(fitted.Omitted, OmittedOptions{GitCommand: "git diff", Repo: "/repo"})
	for _, want := range []string{"Files left out", "`bun.lock`", "(generated or lockfile)", "`new.txt` new, untracked (contents not read: too many untracked files)"} {
		if !strings.Contains(section, want) {
			t.Errorf("omitted section missing %q:\n%s", want, section)
		}
	}
	if FormatOmittedSection(nil, OmittedOptions{}) != "" {
		t.Error("nothing omitted should render nothing")
	}
}

func TestResolveAllowedRepoDir(t *testing.T) {
	repo := newRepo(t)
	nested := filepath.Join(repo, "pkg")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	real, _ := filepath.EvalSymlinks(repo)
	if got, err := ResolveAllowedRepoDir("", repo, []string{}); err != nil || got != real {
		t.Errorf("default repo: %q %v", got, err)
	}
	if _, err := ResolveAllowedRepoDir(nested, repo, []string{}); err != nil {
		t.Errorf("a folder inside the default repo is allowed: %v", err)
	}
	other := newRepo(t)
	if _, err := ResolveAllowedRepoDir(other, repo, []string{}); errorCode(err) != "repo-not-allowed" {
		t.Errorf("another repo: %v", err)
	}
	if _, err := ResolveAllowedRepoDir(other, repo, []string{filepath.Dir(other)}); err != nil {
		t.Errorf("an allowed root: %v", err)
	}
}

func TestListAllowedFolders(t *testing.T) {
	repo := newRepo(t)
	root, _ := filepath.EvalSymlinks(t.TempDir())
	for _, dir := range []string{"beta/.git", "Alpha/nested", ".hidden"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "file.txt"), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	top, err := ListAllowedFolders("", repo, []string{root})
	if err != nil || top.Path != nil || len(top.Folders) != 2 || top.Folders[1].Path != root {
		t.Errorf("roots listing: %+v %v", top, err)
	}

	listing, err := ListAllowedFolders(root, repo, []string{root})
	if err != nil {
		t.Fatal(err)
	}
	want := []FolderEntry{
		{Name: "Alpha", Path: filepath.Join(root, "Alpha")},
		{Name: "beta", Path: filepath.Join(root, "beta"), Repo: true},
	}
	if !slices.Equal(listing.Folders, want) || listing.Parent != nil {
		t.Errorf("root listing: %+v", listing)
	}
	nested, err := ListAllowedFolders(filepath.Join(root, "Alpha"), repo, []string{root})
	if err != nil || nested.Parent == nil || *nested.Parent != root {
		t.Errorf("nested parent: %+v %v", nested, err)
	}
	if _, err := ListAllowedFolders(filepath.Dir(root), repo, []string{root}); errorCode(err) != "repo-not-allowed" {
		t.Errorf("outside the roots: %v", err)
	}
}
