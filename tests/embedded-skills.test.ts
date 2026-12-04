/**
 * Tests for the skills embedded in compiled binaries: the build-time reader and
 * the one-time unpack to disk.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readBundledSkills, type EmbeddedSkills } from '../src/skills/embed';
import { BUILTIN_SKILL_IDS, listSkills, unpackEmbeddedSkills } from '../src/skills/loader';

let tmp: string;
beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-embed-'));
});
afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Embedded skills', () => {
    const bundled = readBundledSkills();

    test('include every bundled skill and its toolkit, without Python caches', () => {
        const paths = bundled.files.map((f) => f.path);
        for (const id of BUILTIN_SKILL_IDS) expect(paths).toContain(`${id}/SKILL.md`);
        expect(paths.some((p) => p.startsWith('anatomy/'))).toBe(false);
        expect(paths.some((p) => p.endsWith('.pyc') || p.includes('__pycache__'))).toBe(false);
        expect(bundled.files.find((f) => f.path === 'audit-state-machines/scripts/verify_state_model.py')?.executable).toBe(true);
        expect(bundled.hash).toMatch(/^[0-9a-f]{12}$/);
    });

    test('the hash changes with the content', () => {
        const root = path.join(tmp, 'skills');
        fs.mkdirSync(path.join(root, 'demo'), { recursive: true });
        fs.writeFileSync(path.join(root, 'demo', 'SKILL.md'), 'one');
        const first = readBundledSkills(root).hash;
        fs.writeFileSync(path.join(root, 'demo', 'SKILL.md'), 'two');
        expect(readBundledSkills(root).hash).not.toBe(first);
    });

    test('unpack writes a loadable skills directory once', () => {
        const dir = unpackEmbeddedSkills(bundled, tmp);
        expect(dir).toBe(path.join(tmp, bundled.hash));
        expect(listSkills(dir).map((s) => s.id).sort()).toEqual([...BUILTIN_SKILL_IDS].sort());
        expect(fs.statSync(path.join(dir, 'audit-state-machines/scripts/verify_state_model.py')).mode & 0o111).not.toBe(0);

        fs.writeFileSync(path.join(dir, 'visualize-diff', 'SKILL.md'), 'edited');
        unpackEmbeddedSkills(bundled, tmp);
        expect(fs.readFileSync(path.join(dir, 'visualize-diff', 'SKILL.md'), 'utf-8')).toBe('edited');
        expect(fs.readdirSync(tmp)).toEqual([bundled.hash]);
    });

    test('unpack replaces a half-written directory', () => {
        const embedded: EmbeddedSkills = { hash: 'abc123', files: [{ path: 'demo/SKILL.md', content: '---\nname: demo\n---\nhi', executable: false }] };
        fs.mkdirSync(path.join(tmp, 'abc123', 'stale'), { recursive: true });
        const dir = unpackEmbeddedSkills(embedded, tmp);
        expect(fs.existsSync(path.join(dir, 'stale'))).toBe(false);
        expect(fs.readFileSync(path.join(dir, 'demo', 'SKILL.md'), 'utf-8')).toContain('name: demo');
    });

    test('unpack refuses paths that escape the target directory', () => {
        const evil: EmbeddedSkills = { hash: 'evil', files: [{ path: '../outside.txt', content: 'x', executable: false }] };
        expect(() => unpackEmbeddedSkills(evil, tmp)).toThrow(/Invalid embedded skill path/);
        expect(fs.existsSync(path.join(tmp, 'outside.txt'))).toBe(false);
        expect(fs.readdirSync(tmp)).toEqual([]);
    });
});
