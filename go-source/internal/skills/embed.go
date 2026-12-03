package skills

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"diffstudy-go/internal/config"
)

// bundled is a copy of the repository's skills/ tree, kept in sync by
// scripts/sync-web.mjs (go:embed cannot reach outside the module).
//
//go:embed all:bundled
var bundled embed.FS

// executablesList names the bundled files that must stay executable;
// embed.FS does not keep file modes.
//
//go:embed executables.txt
var executablesList string

// EmbeddedFile is one bundled skill file.
type EmbeddedFile struct {
	Path       string
	Content    []byte
	Executable bool
}

// EmbeddedSkills is the bundled tree plus a content hash, so each build
// unpacks into its own directory.
type EmbeddedSkills struct {
	Hash  string
	Files []EmbeddedFile
}

var (
	embeddedOnce sync.Once
	embedded     EmbeddedSkills
)

// ReadEmbeddedSkills returns the skills compiled into this binary.
func ReadEmbeddedSkills() EmbeddedSkills {
	embeddedOnce.Do(func() {
		executables := map[string]bool{}
		for _, line := range strings.Split(executablesList, "\n") {
			if line = strings.TrimSpace(line); line != "" {
				executables[line] = true
			}
		}
		files := make([]EmbeddedFile, 0)
		_ = fs.WalkDir(bundled, "bundled", func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			data, err := bundled.ReadFile(p)
			if err != nil {
				return err
			}
			rel := strings.TrimPrefix(p, "bundled/")
			files = append(files, EmbeddedFile{Path: rel, Content: data, Executable: executables[rel]})
			return nil
		})
		h := sha256.New()
		for _, f := range files {
			exec := "0"
			if f.Executable {
				exec = "1"
			}
			fmt.Fprintf(h, "%s\x00%s\x00", f.Path, exec)
			h.Write(f.Content)
			h.Write([]byte{0})
		}
		embedded = EmbeddedSkills{Hash: hex.EncodeToString(h.Sum(nil))[:12], Files: files}
	})
	return embedded
}

// UnpackEmbeddedSkills writes the skills to <baseDir>/<hash> once and returns
// that directory. Agents open kit, script and reference files by path, so they
// must exist on disk.
func UnpackEmbeddedSkills(skills EmbeddedSkills, baseDir string) (string, error) {
	base, err := filepath.Abs(baseDir)
	if err != nil {
		return "", err
	}
	target := filepath.Join(base, skills.Hash)
	marker := filepath.Join(target, ".complete")
	if _, err := os.Stat(marker); err == nil {
		return target, nil
	}

	staging := fmt.Sprintf("%s.tmp-%d-%s", target, os.Getpid(), strconv.FormatInt(time.Now().UnixNano(), 36))
	defer os.RemoveAll(staging)
	for _, f := range skills.Files {
		dest := filepath.Join(staging, filepath.FromSlash(f.Path))
		if !strings.HasPrefix(dest, staging+string(os.PathSeparator)) {
			return "", errors.New("Invalid embedded skill path: " + f.Path)
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return "", err
		}
		mode := os.FileMode(0o644)
		if f.Executable {
			mode = 0o755
		}
		if err := os.WriteFile(dest, f.Content, mode); err != nil {
			return "", err
		}
	}
	if err := os.WriteFile(filepath.Join(staging, ".complete"), []byte(skills.Hash), 0o644); err != nil {
		return "", err
	}
	if _, err := os.Stat(target); err == nil {
		_ = os.RemoveAll(target)
	}
	if err := os.Rename(staging, target); err != nil {
		// Another process unpacked the same build first.
		if _, statErr := os.Stat(marker); statErr != nil {
			return "", err
		}
	}
	return target, nil
}

var (
	unpackOnce  sync.Once
	unpackedDir string
)

func embeddedSkillsDir() string {
	unpackOnce.Do(func() {
		skills := ReadEmbeddedSkills()
		if len(skills.Files) == 0 {
			return
		}
		for _, base := range []string{filepath.Join(config.DiffStudyHome(), "skills"), filepath.Join(os.TempDir(), "diffstudy-skills")} {
			if dir, err := UnpackEmbeddedSkills(skills, base); err == nil {
				unpackedDir = dir
				return
			}
		}
	})
	return unpackedDir
}
