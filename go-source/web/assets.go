package webassets

import "embed"

// Assets bundles the web UI files into the binary.
//
//go:embed index.html app.js styles.css docs
var Assets embed.FS
