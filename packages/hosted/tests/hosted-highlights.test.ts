import { describe, test, expect } from 'bun:test';
import { rankFiles } from '../src/highlights';
import type { ParsedDiff } from '@diffstudy/shared/git/parser';

function makeDiff(overrides: Partial<ParsedDiff> & { newFile: string }): ParsedDiff {
    const lines = overrides.hunks?.flatMap((h) => h.lines) ?? [];
    const additions = lines.filter((l) => l.type === 'add').length || (overrides.additions ?? 0);
    const deletions = lines.filter((l) => l.type === 'delete').length || (overrides.deletions ?? 0);

    return {
        oldFile: overrides.oldFile ?? overrides.newFile,
        newFile: overrides.newFile,
        hunks: overrides.hunks ?? [],
        isBinary: overrides.isBinary ?? false,
        isNew: overrides.isNew ?? false,
        isDeleted: overrides.isDeleted ?? false,
        isRenamed: overrides.isRenamed ?? false,
        additions,
        deletions,
    };
}

function hunkWithLines(changed: string[]): ParsedDiff['hunks'] {
    return [{
        oldStart: 1,
        oldLines: changed.length,
        newStart: 1,
        newLines: changed.length,
        header: '@@ -1,1 +1,1 @@',
        lines: changed.map((content, index) => ({
            type: 'add' as const,
            content,
            newLineNumber: index + 1,
        })),
    }];
}

describe('rankFiles', () => {
    test('ranks a source change above a lockfile', () => {
        const files = [
            makeDiff({ newFile: 'package-lock.json', additions: 500, deletions: 400 }),
            makeDiff({
                newFile: 'src/spawn.ts',
                hunks: hunkWithLines(['export function validateUid(uid: number) {']),
                additions: 3,
                deletions: 1,
            }),
        ];

        const result = rankFiles(files);

        expect(result.keyFiles[0].path).toBe('src/spawn.ts');
        expect(result.keyFiles[0].score).toBeGreaterThan(result.keyFiles.find((f) => f.path === 'package-lock.json')!.score);
        expect(result.order[0]).toBe(1);
    });

    test('detects security-sensitive changes', () => {
        const files = [
            makeDiff({
                newFile: 'src/auth/token.ts',
                hunks: hunkWithLines(['const api_key = process.env.SECRET_TOKEN;']),
                additions: 1,
            }),
        ];

        const result = rankFiles(files);

        expect(result.keyFiles[0].reasons).toContain('security-sensitive');
        expect(result.flags).toContain('Security-sensitive');
    });

    test('detects public API and signature changes', () => {
        const files = [
            makeDiff({
                newFile: 'src/api.ts',
                hunks: [{
                    oldStart: 1,
                    oldLines: 2,
                    newStart: 1,
                    newLines: 2,
                    header: '@@ -1,1 +1,1 @@',
                    lines: [
                        { type: 'delete', content: 'export function oldName() {}', oldLineNumber: 1 },
                        { type: 'add', content: 'export function newName() {}', newLineNumber: 1 },
                    ],
                }],
                additions: 1,
                deletions: 1,
            }),
        ];

        const result = rankFiles(files);

        expect(result.keyFiles[0].reasons).toContain('public API');
        expect(result.keyFiles[0].reasons).toContain('signature change');
        expect(result.flags).toContain('API surface changed');
    });

    test('recognises structural file changes', () => {
        const files = [
            makeDiff({ newFile: 'src/new.ts', isNew: true, additions: 10 }),
            makeDiff({ newFile: 'src/old.ts', isDeleted: true, deletions: 5 }),
            makeDiff({ newFile: 'src/renamed.ts', oldFile: 'src/was.ts', isRenamed: true, additions: 1, deletions: 1 }),
        ];

        const result = rankFiles(files);

        const reasons = result.keyFiles.flatMap((f) => f.reasons);
        expect(reasons).toContain('new file');
        expect(reasons).toContain('deleted');
        expect(reasons).toContain('renamed');
        expect(result.flags).toContain('New files added');
        expect(result.flags).toContain('Files removed');
    });

    test('flags missing test coverage when only source changes', () => {
        const files = [
            makeDiff({ newFile: 'src/main.ts', additions: 5, deletions: 2 }),
        ];

        const result = rankFiles(files);
        expect(result.flags).toContain('No tests changed');
    });

    test('handles empty and binary-only diffs', () => {
        const empty = rankFiles([]);
        expect(empty.headline).toContain('No file changes');
        expect(empty.keyFiles).toHaveLength(0);

        const binary = rankFiles([
            makeDiff({ newFile: 'assets/logo.png', isBinary: true, additions: 0, deletions: 0 }),
        ]);
        expect(binary.keyFiles).toHaveLength(0);
        expect(binary.order).toEqual([0]);
    });

    test('headline mentions top files', () => {
        const files = [
            makeDiff({ newFile: 'src/core.ts', additions: 20, deletions: 5 }),
            makeDiff({ newFile: 'README.md', additions: 2 }),
        ];

        const result = rankFiles(files);
        expect(result.headline).toContain('core.ts');
    });
});

/**
 * Real manifests and lockfiles are frequently capitalised. When the name lookup
 * missed them they were scored as ordinary source files and crowded out the
 * actual code changes.
 */
describe('manifest and lockfile classification', () => {
    const cases: Array<[string, string]> = [
        ['Cargo.toml', 'config'],
        ['Gemfile', 'config'],
        ['rust/Cargo.toml', 'config'],
        ['Cargo.lock', 'deps'],
        ['Gemfile.lock', 'deps'],
        ['app/Gemfile.lock', 'deps'],
        ['BUILD.gradle', 'config'],
        ['POM.xml', 'config'],
    ];

    for (const [path, expected] of cases) {
        test(`classifies ${path} as ${expected}`, () => {
            const result = rankFiles([makeDiff({ newFile: path, additions: 10, deletions: 2 })]);
            expect(result.keyFiles[0]?.category).toBe(expected);
        });
    }

    test('a capitalised lockfile ranks below the code it accompanies', () => {
        const files = [
            makeDiff({ newFile: 'Cargo.lock', additions: 800, deletions: 600 }),
            makeDiff({
                newFile: 'src/lib.rs',
                hunks: hunkWithLines(['pub fn parse_token(input: &str) -> Result<Token> {']),
                additions: 4,
                deletions: 1,
            }),
        ];

        const result = rankFiles(files);

        expect(result.keyFiles[0].path).toBe('src/lib.rs');
        expect(result.order[0]).toBe(1);
    });
});
