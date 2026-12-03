/**
 * Regression tests for the pre-release review: filesystem boundaries, merge
 * commits, the combined Check verdict, library names and brief commands.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitExtractor, MAX_UNTRACKED_FILES, MAX_UNTRACKED_FILE_BYTES } from '../src/git/extractor';
import { fitDiffsToBudget, formatOmittedSection } from '../src/git/budget';
import { combineCheckVerdict, type CheckSection } from '../src/skills/runner';
import { isLibraryFile, listArtifacts, readArtifact, reserveArtifactPath, resolveArtifact, saveSkillArtifact, uniqueArtifactPath } from '../src/skills';
import { buildSkillBrief, formatBriefCommand, formatBriefSummary } from '../src/harness/brief';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir: string): void {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
}

let root = '';
beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-review-'));
});
afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('untracked files stay inside the repository', () => {
    test('a symlink is shown as its target path, never the file it points to', async () => {
        const repo = path.join(root, 'links');
        fs.mkdirSync(repo);
        initRepo(repo);
        fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-qm', 'init');

        const secret = path.join(root, 'secret.txt');
        fs.writeFileSync(secret, 'TOP-SECRET-TOKEN\n');
        fs.symlinkSync(secret, path.join(repo, 'leak.txt'));

        const diffs = await new GitExtractor(repo).getUntrackedDiffs();
        const leak = diffs.find((d) => d.newFile === 'leak.txt')!;
        expect(leak.isSymlink).toBe(true);
        expect(leak.untracked).toBe(true);
        const text = leak.hunks.flatMap((h) => h.lines.map((l) => l.content)).join('\n');
        expect(text).toBe(secret);
        expect(text).not.toContain('TOP-SECRET-TOKEN');
    });

    test('files past the limit are listed as not read, and big files are never shown as empty', async () => {
        const repo = path.join(root, 'many');
        fs.mkdirSync(repo);
        initRepo(repo);
        fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-qm', 'init');
        fs.mkdirSync(path.join(repo, 'gen'));
        for (let i = 0; i < MAX_UNTRACKED_FILES + 2; i++) {
            fs.writeFileSync(path.join(repo, 'gen', `f${String(i).padStart(4, '0')}.txt`), `line ${i}\n`);
        }
        fs.writeFileSync(path.join(repo, 'big.log'), 'x'.repeat(MAX_UNTRACKED_FILE_BYTES + 1));

        const diffs = await new GitExtractor(repo).getUntrackedDiffs();
        expect(diffs).toHaveLength(MAX_UNTRACKED_FILES + 3);
        const notRead = diffs.filter((d) => d.contentOmitted === 'file-limit');
        expect(notRead).toHaveLength(3);
        const big = diffs.find((d) => d.newFile === 'big.log');
        // big.log sorts first, so it is read: too large, not a zero-line file.
        expect(big?.contentOmitted).toBe('too-large');

        const fitted = fitDiffsToBudget(diffs, 10_000);
        const section = formatOmittedSection(fitted.omitted, { heading: 'Files left out' });
        expect(section).toContain('so this input is incomplete');
        expect(section).not.toContain('git diff -- big.log');
    });
});

describe('merge commits', () => {
    test('a merge commit shows what it brought in (first-parent diff)', async () => {
        const repo = path.join(root, 'merge');
        fs.mkdirSync(repo);
        initRepo(repo);
        fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-qm', 'init');
        git(repo, 'checkout', '-qb', 'feature');
        fs.writeFileSync(path.join(repo, 'feature.txt'), 'feature\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-qm', 'feature');
        git(repo, 'checkout', '-q', 'main');
        fs.writeFileSync(path.join(repo, 'main.txt'), 'main\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-qm', 'main work');
        git(repo, 'merge', '-q', '--no-ff', '-m', 'merge feature', 'feature');

        const diffs = await new GitExtractor(repo).getCommitDiff('HEAD');
        expect(diffs.map((d) => d.newFile)).toEqual(['feature.txt']);
    });
});

describe('combined check verdict', () => {
    const section = (id: string, label: string, verdict?: string, error = false): CheckSection => ({
        id, label, icon: '', content: error ? 'Failed: boom' : 'ok', cached: false, ...(verdict ? { verdict } : {}), ...(error ? { error: true } : {}),
    });

    test('ready only when every part says ready', () => {
        const result = combineCheckVerdict([section('review', 'Code review', 'Ready to merge — fine'), section('security-audit', 'Security check', 'Ready to merge — nothing found')]);
        expect(result.verdictLevel).toBe('ready');
        expect(result.verdict).toBe('Ready to merge — fine');
    });

    test('the most severe part wins, with its name', () => {
        const result = combineCheckVerdict([section('review', 'Code review', 'Ready to merge — fine'), section('security-audit', 'Security check', 'Needs changes — injection')]);
        expect(result.verdictLevel).toBe('needs-changes');
        expect(result.verdict).toBe('Needs changes — injection (Security check)');
    });

    test('a failed or silent part makes it incomplete, never ready', () => {
        const failed = combineCheckVerdict([section('review', 'Code review', 'Ready to merge — fine'), section('security-audit', 'Security check', undefined, true)]);
        expect(failed.verdictLevel).toBe('incomplete');
        expect(failed.verdict).toContain('Security check failed');
        expect(failed.incomplete).toEqual(['Security check']);

        const silent = combineCheckVerdict([section('review', 'Code review', 'Merge after small fixes — names'), section('audit-state-machines', 'State & workflow check')]);
        expect(silent.verdictLevel).toBe('incomplete');
        expect(silent.verdict).toContain('State & workflow check gave no verdict');
    });

    test('a blocking part still blocks when another failed', () => {
        const result = combineCheckVerdict([section('review', 'Code review', 'Needs changes — broken'), section('security-audit', 'Security check', undefined, true)]);
        expect(result.verdictLevel).toBe('needs-changes');
        expect(result.verdict).toContain('Also: Security check failed.');
    });
});

describe('library boundary and names', () => {
    test('a symlink in the library is not a library file and cannot be read', () => {
        const dir = path.join(root, 'library');
        fs.mkdirSync(dir);
        const outside = path.join(root, 'outside.html');
        fs.writeFileSync(outside, '<p>private</p>');
        fs.symlinkSync(outside, path.join(dir, '2026-01-01-study-guide-evil.html'));
        const real = saveSkillArtifact({ skillId: 'explain-diff', html: '<p>ok</p>', label: 'real', dir });

        expect(isLibraryFile(real, dir)).toBe(true);
        expect(isLibraryFile(path.join(dir, '2026-01-01-study-guide-evil.html'), dir)).toBe(false);
        expect(listArtifacts({ limit: 0, dir }).map((e) => e.path)).toEqual([real]);

        const entry = resolveArtifact(path.basename(real), dir)!;
        expect(readArtifact(entry, dir)).toBe('<p>ok</p>');
        expect(resolveArtifact(`artifact://${path.basename(real)}`, dir)?.path).toBe(real);
        expect(resolveArtifact('1', dir)).toBeNull();
        expect(resolveArtifact('artifact://../outside.html', dir)).toBeNull();
    });

    test('reserved names are never handed out twice', () => {
        const dir = path.join(root, 'reserve');
        const target = path.join(dir, '2026-01-01-study-guide-app.html');
        const first = reserveArtifactPath(target, { skill: 'explain-diff' });
        const second = reserveArtifactPath(target, { skill: 'explain-diff' });
        expect(first).toBe(target);
        expect(second).toBe(path.join(dir, '2026-01-01-study-guide-app-2.html'));
        expect(uniqueArtifactPath(target)).toBe(path.join(dir, '2026-01-01-study-guide-app-3.html'));
    });
});

describe('brief commands', () => {
    const sample = {
        oldFile: 'a.ts', newFile: 'a.ts', isBinary: false, isNew: false, isDeleted: false, isRenamed: false, additions: 1, deletions: 0,
        hunks: [{ header: '@@ -1 +1,2 @@', oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [{ type: 'add' as const, content: 'x', newLineNumber: 2 }] }],
    };

    test('the retry command keeps -C, the forced audits and the options', () => {
        expect(formatBriefCommand('check', { kind: 'local' }, { repoArg: '/work/app', include: ['security-check', 'audit-state-machines'] }))
            .toBe('diffstudy -C /work/app brief check --all');
        expect(formatBriefCommand('check', { kind: 'staged' }, { include: ['state-check'] }))
            .toBe('diffstudy brief check --staged --include state-check');
        expect(formatBriefCommand('study', { kind: 'local' }, { repoArg: '/work/app', focus: 'cache keys', format: 'markdown' }))
            .toBe("diffstudy -C /work/app brief study --format markdown --focus 'cache keys'");
    });

    test('a forced audit stays in the check brief and its retry command', () => {
        const dir = path.join(root, 'briefs');
        const brief = buildSkillBrief({ skillId: 'check', repoDir: '/work/app', target: { kind: 'local' }, diffs: [sample], include: ['state-check'], artifactsDir: dir });
        expect(brief.include).toEqual(['audit-state-machines']);
        expect(brief.text).toContain('State & workflow check');
        const summary = formatBriefSummary(brief, '/tmp/brief.md', { kind: 'local' }, { repoArg: '/work/app' });
        expect(summary).toContain('To print it here instead: diffstudy -C /work/app brief check --include state-check --stdout');
    });

    test('two CLI briefs for the same subject get different destinations; Web briefs reserve nothing', () => {
        const dir = path.join(root, 'briefs-2');
        const options = { skillId: 'study', repoDir: '/work/app', target: { kind: 'local' as const }, diffs: [sample], artifactsDir: dir, date: new Date('2026-02-02T10:00:00Z') };
        const first = buildSkillBrief(options);
        const second = buildSkillBrief(options);
        expect(first.outputPath).not.toBe(second.outputPath);

        const web = buildSkillBrief({ ...options, reserve: false });
        expect(fs.existsSync(`${web.outputPath}.json`)).toBe(false);
        expect(web.text).toContain('instead of overwriting it');
    });
});
