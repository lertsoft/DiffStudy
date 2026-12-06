package webassets

import "embed"

// Assets bundles the web UI files into the binary. scripts/sync-web.mjs keeps
// this directory a copy of packages/local/src/web.
//
//go:embed index.html app.js styles.css js guide docs
var Assets embed.FS
