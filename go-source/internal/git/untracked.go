package git

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// MaxUntrackedFileBytes is the largest untracked file DiffStudy reads.
const MaxUntrackedFileBytes = 256 * 1024

// MaxUntrackedFiles is how many untracked files DiffStudy reads; the rest are
// listed without their contents.
const MaxUntrackedFiles = 300

func addedLines(diff *ParsedDiff, lines []string) {
	if len(lines) == 0 {
		return
	}
	hunk := ParsedHunk{
		OldStart: 0,
		OldLines: 0,
		NewStart: 1,
		NewLines: len(lines),
		Header:   fmt.Sprintf("@@ -0,0 +1,%d @@", len(lines)),
		Lines:    make([]ParsedLine, 0, len(lines)),
	}
	for i, content := range lines {
		n := i + 1
		hunk.Lines = append(hunk.Lines, ParsedLine{Type: LineAdd, Content: content, NewLineNumber: &n})
	}
	diff.Hunks = []ParsedHunk{hunk}
	diff.Additions = len(lines)
}

func isInside(root, candidate string) bool {
	if candidate == root {
		return true
	}
	prefix := root
	if !strings.HasSuffix(prefix, string(os.PathSeparator)) {
		prefix += string(os.PathSeparator)
	}
	return strings.HasPrefix(candidate, prefix)
}

type untrackedEntry struct {
	kind   string // "symlink", "too-large", "file"
	target string
	data   []byte
}

// readUntrackedFile reads one untracked path without ever leaving the
// repository: the parent directory must resolve inside it, a final symlink is
// reported as a link, and the file is opened with O_NOFOLLOW and checked on
// the open handle.
func readUntrackedFile(root, file string) *untrackedEntry {
	absolute := filepath.Join(root, filepath.FromSlash(file))
	if !isInside(root, absolute) {
		return nil
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(absolute))
	if err != nil || !isInside(root, parent) {
		return nil
	}
	link, err := os.Lstat(absolute)
	if err != nil {
		return nil
	}
	if link.Mode()&os.ModeSymlink != 0 {
		target, err := os.Readlink(absolute)
		if err != nil {
			return nil
		}
		return &untrackedEntry{kind: "symlink", target: target}
	}
	if !link.Mode().IsRegular() {
		return nil
	}
	f, err := os.OpenFile(absolute, os.O_RDONLY|openNoFollow, 0)
	if err != nil {
		return nil
	}
	defer f.Close()
	stat, err := f.Stat()
	if err != nil || !stat.Mode().IsRegular() {
		return nil
	}
	if stat.Size() > MaxUntrackedFileBytes {
		return &untrackedEntry{kind: "too-large"}
	}
	data, err := io.ReadAll(io.LimitReader(f, MaxUntrackedFileBytes+1))
	if err != nil {
		return nil
	}
	if len(data) > MaxUntrackedFileBytes {
		return &untrackedEntry{kind: "too-large"}
	}
	return &untrackedEntry{kind: "file", data: data}
}

// GetUntrackedDiffs lists untracked, non-ignored files as new-file diffs.
// Binary and very large files keep only their header so they still show up.
func (g *GitExtractor) GetUntrackedDiffs() ([]ParsedDiff, error) {
	out, err := g.runGit("ls-files", "--others", "--exclude-standard", "-z")
	if err != nil {
		return nil, err
	}
	diffs := make([]ParsedDiff, 0)
	abs, err := filepath.Abs(g.repoPath)
	if err != nil {
		return diffs, nil
	}
	root, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return diffs, nil
	}

	read := 0
	for _, file := range strings.Split(out, "\x00") {
		if file == "" {
			continue
		}
		diff := ParsedDiff{OldFile: file, NewFile: file, Hunks: make([]ParsedHunk, 0), IsNew: true, Untracked: true}
		if read >= MaxUntrackedFiles {
			diff.ContentOmitted = "file-limit"
			diffs = append(diffs, diff)
			continue
		}
		read++

		entry := readUntrackedFile(root, file)
		if entry == nil {
			continue
		}
		switch {
		case entry.kind == "symlink":
			// Git records a symlink as its target path, never what it points to.
			diff.IsSymlink = true
			addedLines(&diff, []string{entry.target})
		case entry.kind == "too-large":
			diff.ContentOmitted = "too-large"
		case bytes.IndexByte(entry.data[:min(len(entry.data), 8000)], 0) >= 0:
			diff.IsBinary = true
		default:
			lines := strings.Split(string(entry.data), "\n")
			if len(lines) > 0 && lines[len(lines)-1] == "" {
				lines = lines[:len(lines)-1]
			}
			addedLines(&diff, lines)
		}
		diffs = append(diffs, diff)
	}
	return diffs, nil
}

// WorkingTree carries the change count and the snapshot used to confirm a switch.
type WorkingTree struct {
	ChangedFiles int
	Fingerprint  string
}

func (g *GitExtractor) ReadWorkingTree() (WorkingTree, error) {
	root, err := g.runGit("rev-parse", "--show-toplevel")
	if err != nil {
		return WorkingTree{}, err
	}
	root, err = filepath.EvalSymlinks(strings.TrimSuffix(strings.TrimSuffix(root, "\n"), "\r"))
	if err != nil {
		return WorkingTree{}, err
	}
	out, err := NewGitExtractor(root).runGit("--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all")
	if err != nil {
		return WorkingTree{}, err
	}
	fingerprints := []string{out}
	if out != "" {
		for _, scope := range [][]string{{"--cached"}, nil} {
			digest := sha256.New()
			args := append([]string{"--no-optional-locks", "diff", "--binary", "--no-ext-diff", "--no-textconv"}, scope...)
			cmd := exec.Command("git", args...)
			cmd.Dir, cmd.Stdout = root, digest
			if err := cmd.Run(); err != nil {
				return WorkingTree{}, fmt.Errorf("hash working tree diff: %w", err)
			}
			fingerprints = append(fingerprints, hex.EncodeToString(digest.Sum(nil)))
		}
	}

	records := strings.Split(out, "\x00")
	count := 0
	for i := 0; i < len(records)-1; i++ {
		record := records[i]
		count++
		mode := record[:2]
		if strings.ContainsAny(mode, "RC") {
			i++
		}
		if mode != "??" {
			continue
		}
		file := filepath.Join(root, filepath.FromSlash(record[3:]))
		parent, err := filepath.EvalSymlinks(filepath.Dir(file))
		if err != nil {
			return WorkingTree{}, err
		}
		if !isInside(root, parent) {
			return WorkingTree{}, fmt.Errorf("an untracked path moved outside the working tree: %s", file)
		}
		fingerprint, err := hashUntracked(file)
		if err != nil {
			return WorkingTree{}, err
		}
		fingerprints = append(fingerprints, fingerprint)
	}
	return WorkingTree{ChangedFiles: count, Fingerprint: hashParts(fingerprints)}, nil
}

// hashParts hashes the raw bytes of each part: Git can report paths that are
// not valid UTF-8, and JSON would turn distinct invalid sequences into the
// same U+FFFD.
func hashParts(parts []string) string {
	digest := sha256.New()
	for _, part := range parts {
		fmt.Fprintf(digest, "%d:", len(part))
		io.WriteString(digest, part)
	}
	return hex.EncodeToString(digest.Sum(nil))
}

func hashUntracked(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, err := os.Readlink(path)
		return "link\x00" + target, err
	}
	if !info.Mode().IsRegular() {
		return "", nil
	}
	file, err := os.OpenFile(path, os.O_RDONLY|openNoFollow, 0)
	if err != nil {
		return "", err
	}
	defer file.Close()
	openInfo, err := file.Stat()
	if err != nil {
		return "", err
	}
	if !openInfo.Mode().IsRegular() {
		return "", fmt.Errorf("an untracked file changed while reading the working tree: %s", path)
	}
	digest := sha256.New()
	if _, err := io.Copy(digest, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}
