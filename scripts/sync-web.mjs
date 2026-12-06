#!/usr/bin/env node
/**
 * Copy what the Go port embeds from the TypeScript sources, so the two
 * builds serve the same Web UI and run the same skills:
 *
 *   src/web/  -> go-source/web/                    (Go files there are kept)
 *   skills/   -> go-source/internal/skills/bundled/ (plus executables.txt)
 *   harness/diffstudy/ -> go-source/internal/install/skill/ (the agent skill)
 *
 * `go:embed` cannot reach outside the Go module, so these are real copies.
 * `node scripts/sync-web.mjs --check` lists drift and exits 1 instead of
 * copying; tests/go-sync.test.ts runs the same check.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SKIPPED_NAMES = new Set(['__pycache__', '.DS_Store', 'node_modules']);
const SKIPPED_EXTENSIONS = new Set(['.pyc', '.pyo']);

/** Each copied tree, with files in the destination that sync never touches. */
export const SYNC_TARGETS = [
    { name: 'web', from: 'packages/local/src/web', to: 'go-source/web', keep: (rel) => rel.endsWith('.go') || rel.startsWith('docs/') },
    { name: 'skills', from: 'skills', to: 'go-source/internal/skills/bundled', keep: () => false },
    { name: 'harness-skill', from: 'harness/diffstudy', to: 'go-source/internal/install/skill', keep: () => false },
];

/** Paths (relative to skills/) that must stay executable after unpacking. */
export const EXECUTABLES_FILE = 'go-source/internal/skills/executables.txt';

function skipped(name) {
    return SKIPPED_NAMES.has(name) || SKIPPED_EXTENSIONS.has(path.extname(name));
}

/** Files under `dir`, relative, `/`-separated, sorted. */
function listFiles(dir, base = dir) {
    if (!fs.existsSync(dir)) return [];
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        if (skipped(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...listFiles(full, base));
        else if (entry.isFile()) files.push(path.relative(base, full).split(path.sep).join('/'));
    }
    return files;
}

function digest(file) {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isExecutable(file) {
    return (fs.statSync(file).mode & 0o111) !== 0;
}

/** The executables.txt content `skills/` calls for. */
export function expectedExecutables(root = ROOT) {
    const dir = path.join(root, 'skills');
    const list = listFiles(dir).filter((rel) => isExecutable(path.join(dir, rel)));
    return list.length > 0 ? `${list.join('\n')}\n` : '';
}

/**
 * Differences between the sources and the Go copies, as readable lines
 * (`web: app.js differs`). Empty when everything is in sync.
 */
export function findDrift(root = ROOT) {
    const drift = [];
    for (const target of SYNC_TARGETS) {
        const from = path.join(root, target.from);
        const to = path.join(root, target.to);
        const sourceFiles = listFiles(from);
        const copied = new Set(listFiles(to).filter((rel) => !target.keep(rel)));
        for (const rel of sourceFiles) {
            if (!copied.has(rel)) drift.push(`${target.name}: ${rel} is missing from ${target.to}`);
            else if (digest(path.join(from, rel)) !== digest(path.join(to, rel))) drift.push(`${target.name}: ${rel} differs`);
            copied.delete(rel);
        }
        for (const rel of copied) drift.push(`${target.name}: ${rel} is in ${target.to} but not in ${target.from}`);
    }
    const executables = path.join(root, EXECUTABLES_FILE);
    const actual = fs.existsSync(executables) ? fs.readFileSync(executables, 'utf-8') : null;
    if (actual !== expectedExecutables(root)) drift.push(`skills: ${EXECUTABLES_FILE} is out of date`);
    return drift;
}

/** Copy every target, removing stale copies. Returns the number of files written. */
export function syncAll(root = ROOT) {
    let written = 0;
    for (const target of SYNC_TARGETS) {
        const from = path.join(root, target.from);
        const to = path.join(root, target.to);
        const sourceFiles = new Set(listFiles(from));
        for (const rel of listFiles(to)) {
            if (!target.keep(rel) && !sourceFiles.has(rel)) fs.rmSync(path.join(to, rel));
        }
        for (const rel of sourceFiles) {
            const src = path.join(from, rel);
            const dest = path.join(to, rel);
            if (fs.existsSync(dest) && digest(src) === digest(dest)) continue;
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest);
            written += 1;
        }
        removeEmptyDirs(to);
    }
    fs.writeFileSync(path.join(root, EXECUTABLES_FILE), expectedExecutables(root));
    return written;
}

function removeEmptyDirs(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = path.join(dir, entry.name);
        removeEmptyDirs(full);
        if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
    }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    if (process.argv.includes('--check')) {
        const drift = findDrift();
        if (drift.length > 0) {
            console.error(`go-source is out of sync with src/web and skills/ (${drift.length}):\n${drift.map((line) => `  ${line}`).join('\n')}\nRun: node scripts/sync-web.mjs`);
            process.exit(1);
        }
        console.log('go-source is in sync with src/web and skills/.');
    } else {
        const written = syncAll();
        console.log(`Synced src/web and skills/ into go-source (${written} file(s) updated).`);
    }
}
