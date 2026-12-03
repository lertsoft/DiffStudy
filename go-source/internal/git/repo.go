package git

import (
	"os"
	"path/filepath"
	"strings"
)

// ResolveRepoDir resolves a repository directory from an explicit path,
// $DIFFSTUDY_REPO, or the current working directory, in that order.
func ResolveRepoDir(input string) (string, error) {
	cwd, _ := os.Getwd()
	candidate := strings.TrimSpace(input)
	if candidate == "" {
		candidate = os.Getenv("DIFFSTUDY_REPO")
	}
	if candidate == "" {
		candidate = cwd
	}
	candidate = ExpandHome(candidate)
	abs := candidate
	if !filepath.IsAbs(abs) {
		abs = filepath.Join(cwd, candidate)
	}
	abs = filepath.Clean(abs)
	info, err := os.Stat(abs)
	if err != nil || !info.IsDir() {
		return "", &DiffStudyError{Code: "repo-not-found", Message: abs + " is not a folder on this machine."}
	}
	return abs, nil
}

// FindGitRoot walks up from dir looking for a .git directory or file, or "".
func FindGitRoot(dir string) string {
	current, err := filepath.Abs(dir)
	if err != nil {
		return ""
	}
	for {
		if _, err := os.Stat(filepath.Join(current, ".git")); err == nil {
			return current
		}
		parent := filepath.Dir(current)
		if parent == current {
			return ""
		}
		current = parent
	}
}

// AssertGitRepository fails early with a readable message.
func AssertGitRepository(dir string) error {
	if FindGitRoot(dir) == "" {
		return &DiffStudyError{Code: "not-a-repo", Message: dir + " is not a git repository."}
	}
	return nil
}

func isWithinRoot(candidate, root string) bool {
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	return rel == "." || (!strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel))
}

func realRepoDir(input string) (string, error) {
	dir, err := ResolveRepoDir(input)
	if err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", &DiffStudyError{Code: "repo-not-found", Message: dir + " is not a folder on this machine."}
	}
	return real, nil
}

// ResolveAllowedRepoDir resolves a repository an HTTP caller selected and
// requires it to be inside a trusted root: the default repository, or one of
// allowedRoots (nil reads $DIFFSTUDY_ALLOWED_REPO_ROOTS).
func ResolveAllowedRepoDir(input, defaultRepo string, allowedRoots []string) (string, error) {
	defaultDir, err := realRepoDir(defaultRepo)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(input) == "" {
		input = defaultDir
	}
	candidate, err := realRepoDir(input)
	if err != nil {
		return "", err
	}
	if allowedRoots == nil {
		allowedRoots = make([]string, 0)
		for _, root := range filepath.SplitList(os.Getenv("DIFFSTUDY_ALLOWED_REPO_ROOTS")) {
			if root = strings.TrimSpace(root); root != "" {
				allowedRoots = append(allowedRoots, root)
			}
		}
	}
	roots := []string{defaultDir}
	for _, root := range allowedRoots {
		real, err := realRepoDir(root)
		if err != nil {
			return "", err
		}
		roots = append(roots, real)
	}
	for _, root := range roots {
		if isWithinRoot(candidate, root) {
			return candidate, nil
		}
	}
	return "", &DiffStudyError{
		Code:    "repo-not-allowed",
		Message: "Repository path is not allowed: " + candidate + ". Add its parent to DIFFSTUDY_ALLOWED_REPO_ROOTS to permit HTTP access.",
	}
}
