//go:build windows

package git

// openNoFollow: Windows has no O_NOFOLLOW; the Lstat check before opening covers symlinks.
const openNoFollow = 0
