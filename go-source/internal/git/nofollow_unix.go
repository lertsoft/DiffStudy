//go:build !windows

package git

import "syscall"

// openNoFollow makes opening a path fail instead of following a final symlink.
const openNoFollow = syscall.O_NOFOLLOW
