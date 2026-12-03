#!/usr/bin/env node
/**
 * Used to copy src/web/ into go-source/web/. The Go web UI is now frozen: the
 * current Web UI calls REST endpoints (/diff, /run, /brief, /artifacts, …) that
 * the Go server does not implement, so copying it would break the Go build's UI.
 */
console.error('sync-web is disabled: the Go web UI (go-source/web/) is frozen because the new Web UI needs REST endpoints the Go server does not implement.');
process.exit(1);
