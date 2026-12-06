package git

import (
	"os"
	"path/filepath"
	"slices"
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
	roots, err := trustedRepoRoots(defaultRepo, allowedRoots)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(input) == "" {
		input = roots[0]
	}
	candidate, err := realRepoDir(input)
	if err != nil {
		return "", err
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

// trustedRepoRoots returns the real paths an HTTP caller may open: the default
// repository first, then each of allowedRoots (nil reads
// $DIFFSTUDY_ALLOWED_REPO_ROOTS).
func trustedRepoRoots(defaultRepo string, allowedRoots []string) ([]string, error) {
	defaultDir, err := realRepoDir(defaultRepo)
	if err != nil {
		return nil, err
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
			return nil, err
		}
		if !slices.Contains(roots, real) {
			roots = append(roots, real)
		}
	}
	return roots, nil
}

// FolderEntry is one folder in a FolderListing. Repo is set when it holds a
// .git entry, so it can be opened as a repository.
type FolderEntry struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Repo bool   `json:"repo"`
}

// FolderListing is what the web folder picker shows. A nil Path is the list of
// allowed roots; a nil Parent means "up" leads back to it.
type FolderListing struct {
	Path      *string       `json:"path"`
	Parent    *string       `json:"parent"`
	Roots     []string      `json:"roots"`
	Folders   []FolderEntry `json:"folders"`
	Truncated bool          `json:"truncated"`
}

// maxListedFolders bounds one listing, so a huge directory stays cheap.
const maxListedFolders = 500

func folderEntry(dir, name string) FolderEntry {
	_, err := os.Lstat(filepath.Join(dir, ".git"))
	return FolderEntry{Name: name, Path: dir, Repo: err == nil}
}

// ListAllowedFolders lists the subfolders of input for the web folder picker.
// Browsing never leaves the allowed roots; an empty input lists the roots
// themselves. Hidden folders are skipped.
func ListAllowedFolders(input, defaultRepo string, allowedRoots []string) (FolderListing, error) {
	roots, err := trustedRepoRoots(defaultRepo, allowedRoots)
	if err != nil {
		return FolderListing{}, err
	}
	if strings.TrimSpace(input) == "" {
		folders := make([]FolderEntry, 0, len(roots))
		for _, root := range roots {
			folders = append(folders, folderEntry(root, root))
		}
		return FolderListing{Roots: roots, Folders: folders}, nil
	}

	dir, err := ResolveAllowedRepoDir(input, defaultRepo, roots)
	if err != nil {
		return FolderListing{}, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return FolderListing{}, err
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int {
		return strings.Compare(strings.ToLower(a.Name()), strings.ToLower(b.Name()))
	})
	listing := FolderListing{Path: &dir, Roots: roots, Folders: []FolderEntry{}}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		child := filepath.Join(dir, entry.Name())
		if !entry.IsDir() && entry.Type()&os.ModeSymlink == 0 {
			continue
		}
		resolved, err := filepath.EvalSymlinks(child)
		if err != nil || !slices.ContainsFunc(roots, func(root string) bool { return isWithinRoot(resolved, root) }) {
			continue
		}
		info, err := os.Stat(resolved)
		if err != nil || !info.IsDir() {
			continue
		}
		if len(listing.Folders) >= maxListedFolders {
			listing.Truncated = true
			break
		}
		folder := folderEntry(resolved, entry.Name())
		folder.Path = child
		listing.Folders = append(listing.Folders, folder)
	}
	if up := filepath.Dir(dir); up != dir {
		for _, root := range roots {
			if isWithinRoot(up, root) {
				listing.Parent = &up
				break
			}
		}
	}
	return listing, nil
}
