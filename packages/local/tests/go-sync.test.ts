import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
// @ts-expect-error - plain ESM script without type declarations
import { findDrift, syncAll, EXECUTABLES_FILE } from '../../../scripts/sync-web.mjs';
import { catalogDrift, CATALOG_FILE } from '../../../scripts/sync-go-mcp';
import { helpDrift, HELP_FILE } from '../../../scripts/sync-go-help';

const ROOT = path.resolve(import.meta.dir, '../../..');

function writeFile(root: string, rel: string, content: string, mode = 0o644) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    fs.chmodSync(file, mode);
}

describe('Go copies of src/web and skills/', () => {
    test('go-source matches the sources (run `node scripts/sync-web.mjs` to fix)', () => {
        expect(findDrift(ROOT)).toEqual([]);
    });

    test(`${CATALOG_FILE} matches the TypeScript tool definitions (run \`bun scripts/sync-go-mcp.ts\` to fix)`, () => {
        expect(catalogDrift(ROOT)).toBe(false);
    });

    test(`${HELP_FILE} matches the TypeScript CLI's help (run \`bun scripts/sync-go-help.ts\` to fix)`, async () => {
        expect(await helpDrift(ROOT)).toBe(false);
    }, 60_000);

    test('drift is reported and sync repairs it, keeping Go files', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-sync-'));
        try {
            writeFile(root, 'packages/local/src/web/index.html', '<html></html>');
            writeFile(root, 'packages/local/src/web/js/app.js', 'new');
            writeFile(root, 'skills/demo/SKILL.md', '---\nname: demo\n---\n');
            writeFile(root, 'skills/demo/scripts/run.py', '#!/usr/bin/env python3\n', 0o755);
            writeFile(root, 'skills/demo/scripts/__pycache__/run.cpython-312.pyc', 'ignored');
            writeFile(root, 'go-source/web/assets.go', 'package webassets\n');
            writeFile(root, 'go-source/web/js/app.js', 'old');
            writeFile(root, 'go-source/web/stale.css', 'gone');

            expect(findDrift(root)).toEqual([
                'web: index.html is missing from go-source/web',
                'web: js/app.js differs',
                'web: stale.css is in go-source/web but not in packages/local/src/web',
                'skills: demo/SKILL.md is missing from go-source/internal/skills/bundled',
                'skills: demo/scripts/run.py is missing from go-source/internal/skills/bundled',
                `skills: ${EXECUTABLES_FILE} is out of date`,
            ]);

            expect(syncAll(root)).toBe(4);
            expect(findDrift(root)).toEqual([]);
            expect(fs.readFileSync(path.join(root, 'go-source/web/assets.go'), 'utf-8')).toBe('package webassets\n');
            expect(fs.existsSync(path.join(root, 'go-source/web/stale.css'))).toBe(false);
            expect(fs.existsSync(path.join(root, 'go-source/internal/skills/bundled/demo/scripts/__pycache__'))).toBe(false);
            expect(fs.readFileSync(path.join(root, EXECUTABLES_FILE), 'utf-8')).toBe('demo/scripts/run.py\n');
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
