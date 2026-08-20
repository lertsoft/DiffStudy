/**
 * Verify that repository paths named in the documentation still exist.
 *
 * A large file move can leave the README pointing at a deleted tree, which is
 * invisible to tests, typecheck, and lint but is the first thing a new user
 * follows. This check makes those paths a failing CI gate.
 */

import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const DOCS = ['README.md', 'go-source/README.md'];

/**
 * Prefixes that identify a repository path rather than prose, a command, or an
 * environment variable. Anything else in backticks is ignored: the README is
 * full of `diffstudy web`, `DIFFSTUDY_HOST`, and `~/.diffstudy`.
 */
const PATH_PREFIXES = ['packages/', 'go-source/', 'scripts/', 'src/', './packages/', './go-source/'];

/** Paths that are named but deliberately not in the repository. */
const IGNORED = new Set(['/path/to/DiffStudy/packages/local/src/mcp/server.ts']);

interface Finding {
    doc: string;
    path: string;
    kind: 'link' | 'code';
}

function isCandidate(value: string): boolean {
    if (IGNORED.has(value)) return false;
    if (value.includes('*') || value.includes(' ')) return false;
    return PATH_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function collect(doc: string, content: string): Finding[] {
    const findings: Finding[] = [];

    // Markdown links to relative paths, e.g. [`render.yaml`](render.yaml).
    for (const match of content.matchAll(/\]\(([^)#\s]+)\)/g)) {
        const target = match[1];
        if (/^[a-z]+:/i.test(target) || target.startsWith('#')) continue;
        findings.push({ doc, path: target, kind: 'link' });
    }

    // Backticked paths that clearly name a file in this repository.
    for (const match of content.matchAll(/`([^`\n]+)`/g)) {
        const value = match[1].trim();
        if (isCandidate(value)) findings.push({ doc, path: value, kind: 'code' });
    }

    return findings;
}

const failures: string[] = [];

for (const doc of DOCS) {
    const absolute = join(ROOT, doc);
    if (!existsSync(absolute)) {
        failures.push(`${doc}: documentation file is missing`);
        continue;
    }

    const content = await readFile(absolute, 'utf-8');
    const base = dirname(absolute);

    for (const finding of collect(doc, content)) {
        // Link targets are relative to their document; code paths are written
        // from the repository root.
        const candidate = finding.kind === 'link'
            ? resolve(base, finding.path)
            : resolve(ROOT, finding.path);

        if (!existsSync(candidate)) {
            failures.push(`${doc}: ${finding.kind} reference "${finding.path}" does not exist`);
        }
    }
}

if (failures.length > 0) {
    console.error('Documentation references paths that do not exist:\n');
    for (const failure of [...new Set(failures)]) console.error(`  ${failure}`);
    process.exit(1);
}

console.log('All documented repository paths exist.');
