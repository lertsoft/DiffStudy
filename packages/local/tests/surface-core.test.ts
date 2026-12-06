import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    ADVERTISED_ROUTES,
    SKILL_REGISTRY,
    listArtifacts,
    resolveArtifact,
    resolveSkill,
    routeQuestion,
    saveSkillArtifact,
} from '@diffstudy/shared/skills';
import {
    DiffStudyError,
    GitExtractor,
    fitDiffsToBudget,
    formatCliCommand,
    getTargetDiffs,
    parseTarget,
    toUserError,
    type ParsedDiff,
} from '@diffstudy/shared/git';
import { formatUnavailable, noticeFromSnapshots } from '@diffstudy/shared/llm/unavailable';
import { formatProvenance } from '@diffstudy/shared/llm/provenance';
import { buildSkillBrief, formatBriefSummary, writeBriefFile } from '@diffstudy/shared/harness/brief';
import { extractVerdict } from '@diffstudy/shared/skills/runner';
import { SYSTEM_PROMPT } from '@diffstudy/shared/llm/prompts';
import type { HarnessSnapshot } from '@diffstudy/shared/harness/registry';
// @ts-expect-error - plain browser ESM module without TypeScript declarations
import { readUrl, traceCommitStack } from '../src/web/js/targets.js';

function fileDiff(file: string, lines: number, extra: Partial<ParsedDiff> = {}): ParsedDiff {
    return {
        oldFile: file,
        newFile: file,
        hunks: [{
            oldStart: 1, oldLines: 0, newStart: 1, newLines: lines, header: `@@ -1,0 +1,${lines} @@`,
            lines: Array.from({ length: lines }, (_, i) => ({ type: 'add' as const, content: `line ${i}`, newLineNumber: i + 1 })),
        }],
        isBinary: false, isNew: true, isDeleted: false, isRenamed: false, additions: lines, deletions: 0,
        ...extra,
    };
}

describe('resolveSkill', () => {
    test('accepts ids, commands with or without a slash, and labels', () => {
        expect(resolveSkill('security-audit')?.id).toBe('security-audit');
        expect(resolveSkill('security-check')?.id).toBe('security-audit');
        expect(resolveSkill('/study')?.id).toBe('explain-diff');
        expect(resolveSkill('Quiz me')?.id).toBe('socratic-tutor');
        expect(resolveSkill('diagram')?.id).toBe('visualize-diff');
        expect(resolveSkill('anatomy')?.id).toBe('visualize-diff');
        expect(resolveSkill('nope')).toBeUndefined();
    });

    test('every skill has one command word used for both the CLI and the slash command', () => {
        for (const entry of SKILL_REGISTRY) {
            expect(entry.command).toBe(`/${entry.name}`);
        }
    });
});

describe('routeQuestion', () => {
    test.each(ADVERTISED_ROUTES.map((route) => [route.phrase, route.target] as const))('"%s" routes to %s', (phrase, target) => {
        const route = routeQuestion(phrase);
        expect(route).not.toBeNull();
        expect(route!.kind === 'check' ? 'check' : route!.skillId).toBe(target);
    });

    test('topic words alone do not trigger an audit', () => {
        expect(routeQuestion('explain the state machine change')).toBeNull();
        expect(routeQuestion('why did they rename the attack command?')).toBeNull();
        expect(routeQuestion('any security issues in this?')?.kind).toBe('skill');
    });
});

describe('parseTarget', () => {
    test('defaults to local changes and parses each target', () => {
        expect(parseTarget({})).toEqual({ kind: 'local' });
        expect(parseTarget({ staged: true })).toEqual({ kind: 'staged' });
        expect(parseTarget({ commit: 'abc', compare: 'def' })).toEqual({ kind: 'commit', commit: 'abc', compare: 'def' });
        expect(parseTarget({ base: 'main' })).toEqual({ kind: 'branch', base: 'main', head: 'HEAD', direct: false });
        expect(parseTarget({ project: 'true' }, 'web')).toEqual({ kind: 'project' });
    });

    test('conflicts and half targets are errors, not fallbacks', () => {
        expect(() => parseTarget({ staged: true, commit: 'abc' })).toThrow('Choose one target');
        expect(() => parseTarget({ compare: 'abc' })).toThrow('--compare needs --commit');
        expect(() => parseTarget({ head: 'feature' }, 'mcp')).toThrow('head needs base');
    });

    test('follow-up commands keep the target and repo', () => {
        expect(formatCliCommand('brief security-check', parseTarget({ base: 'main' }), '/tmp/my repo'))
            .toBe("diffstudy -C '/tmp/my repo' brief security-check --base main");
    });
});

describe('toUserError', () => {
    test('maps unknown revisions to one line with a surface hint', () => {
        const error = toUserError(new Error("fatal: ambiguous argument 'deadbeef^..deadbeef': unknown revision"), {
            target: { kind: 'commit', commit: 'deadbeef' }, repo: '/r', surface: 'mcp',
        }) as DiffStudyError;
        expect(error.message).toBe("Commit or branch 'deadbeef' not found in /r.");
        expect(error.hint).toContain('list_commits');
    });

    test('maps not-a-repository failures', () => {
        const error = toUserError(new Error('warning: Not a git repository. Use --no-index...'), { repo: '/tmp', surface: 'cli' }) as DiffStudyError;
        expect(error.code).toBe('not-a-repo');
        expect(error.message).toBe('/tmp is not a git repository.');
    });
});

describe('fitDiffsToBudget', () => {
    test('inlines source before docs and never inlines lockfiles', () => {
        const diffs = [fileDiff('README.md', 50), fileDiff('bun.lock', 5), fileDiff('src/a.ts', 50), fileDiff('tests/a.test.ts', 50)];
        const fitted = fitDiffsToBudget(diffs, 110);
        const kept = fitted.diffs.filter((d) => d.hunks.length > 0).map((d) => d.newFile);
        expect(kept).toEqual(['src/a.ts', 'tests/a.test.ts']);
        expect(fitted.omitted.map((o) => [o.file, o.reason])).toEqual([['README.md', 'budget'], ['bun.lock', 'generated']]);
        expect(fitted.diffs.map((d) => d.newFile)).toEqual(diffs.map((d) => d.newFile));
    });
});

describe('library', () => {
    let dir: string;
    const previous = process.env.DIFFSTUDY_ARTIFACTS_DIR;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-lib-'));
        process.env.DIFFSTUDY_ARTIFACTS_DIR = dir;
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
        if (previous === undefined) delete process.env.DIFFSTUDY_ARTIFACTS_DIR;
        else process.env.DIFFSTUDY_ARTIFACTS_DIR = previous;
    });

    test('never overwrites and records metadata', () => {
        const date = new Date(2026, 11, 3);
        const first = saveSkillArtifact({ skillId: 'security-audit', label: 'api-head', content: '# one', extension: 'md', date, metadata: { project: 'api' } });
        const second = saveSkillArtifact({ skillId: 'security-audit', label: 'api-head', content: '# two', extension: 'md', date, metadata: { project: 'web' } });
        expect(path.basename(first)).toBe('2026-12-03-security-check-api-head.md');
        expect(path.basename(second)).toBe('2026-12-03-security-check-api-head-2.md');
        expect(fs.readFileSync(first, 'utf-8')).toBe('# one');

        const listed = listArtifacts({ skill: 'Security check', limit: 0 });
        expect(listed).toHaveLength(2);
        expect(listed.every((entry) => entry.label === 'Security check')).toBe(true);
        expect(listArtifacts({ project: 'api' })).toHaveLength(1);
        expect(resolveArtifact('latest')).not.toBeNull();
        expect(resolveArtifact('9')).toBeNull();
    });

    test('reads names from older releases', () => {
        fs.writeFileSync(path.join(dir, '2026-01-01-explanation-x.html'), '<html></html>');
        expect(listArtifacts()[0]).toMatchObject({ kind: 'study-guide', label: 'Study guide', skillId: 'explain-diff' });
    });
});

describe('no-provider notice', () => {
    const snapshot = (id: HarnessSnapshot['id'], displayName: string, status: 'authenticated' | 'unauthenticated'): HarnessSnapshot => ({
        id, displayName, command: id, binaryPath: `/bin/${id}`, installed: true, version: '1.0.0',
        status: status === 'authenticated' ? 'ready' : 'warning', auth: { status }, compatibility: 'supported', checkedAt: new Date().toISOString(),
    });

    test('lists usable CLIs first and never mentions API keys when nothing was chosen', () => {
        const notice = noticeFromSnapshots([snapshot('claude-code', 'Claude Code', 'unauthenticated'), snapshot('codex', 'Codex', 'authenticated')], {
            provider: 'openai', model: 'gpt-4o', apiKey: '', useCLI: false, providerSource: 'default',
        });
        const text = formatUnavailable(notice, { surface: 'cli', fallback: 'diffstudy brief security-check' });
        expect(text).toBe([
            'No AI provider is set up yet.',
            'Found Codex (signed in) and Claude Code (signed out).',
            'Use one of them: diffstudy config',
            'Or let your AI app do it: diffstudy brief security-check',
        ].join('\n'));
        expect(text).not.toMatch(/API key/i);
    });

    test('names the missing key only for a chosen API provider', () => {
        const notice = noticeFromSnapshots([], { provider: 'anthropic', model: 'x', apiKey: '', useCLI: false, providerSource: 'chosen' });
        expect(notice.reason).toBe('anthropic is selected, but ANTHROPIC_API_KEY is not set.');
    });
});

describe('provenance and verdict', () => {
    test('formats the footer', () => {
        expect(formatProvenance({ provider: 'codex', model: 'codex', durationMs: 41_000, cached: false, usage: { inputTokens: 12_300, outputTokens: 3_100 } }))
            .toBe('codex/codex · 41s · 12.3k in / 3.1k out');
        expect(formatProvenance({ provider: 'a', model: 'b', cached: true })).toBe('a/b · cached');
    });

    test('reads the verdict line', () => {
        expect(extractVerdict('Looks fine.\n\n**Verdict: Ready to merge** - tests cover it')).toBe('Ready to merge - tests cover it');
    });
});

describe('briefs', () => {
    let home: string;
    beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-brief-')); });
    afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

    test('agent briefs drop the DiffStudy chat persona and accept command names', () => {
        const brief = buildSkillBrief({
            skillId: 'study', repoDir: '/tmp/api', target: { kind: 'commit', commit: 'a1b2c3d' }, diffs: [fileDiff('src/a.ts', 3)],
            artifactsDir: home, date: new Date(2026, 11, 3), commitSubject: 'Refresh expired tokens',
        });
        expect(brief.skillId).toBe('explain-diff');
        expect(brief.text).not.toContain(SYSTEM_PROMPT.slice(0, 40));
        expect(brief.text).toContain('- Commit message: Refresh expired tokens');
        expect(brief.outputPath).toBe(path.join(home, '2026-12-03-study-guide-api-a1b2c3d.html'));
    });

    test('check brief runs the review plus signalled audits and asks for a verdict', () => {
        const risky = fileDiff('src/auth/session.ts', 2);
        risky.hunks[0].lines = [
            { type: 'add', content: 'const token = req.body.password;', newLineNumber: 1 },
            { type: 'add', content: 'execSync(token);', newLineNumber: 2 },
        ];
        const brief = buildSkillBrief({ skillId: 'check', repoDir: '/tmp/api', target: { kind: 'branch', base: 'main', head: 'HEAD', direct: false }, diffs: [risky], artifactsDir: home });
        expect(brief.title).toBe('Check');
        expect(brief.text).toContain('## Security check instructions');
        expect(brief.text).toContain('Verdict: Ready to merge');
        expect(() => buildSkillBrief({ skillId: 'check', repoDir: '/tmp/api', target: { kind: 'project' }, artifactsDir: home })).toThrow('Check needs a diff');
    });

    test('CLI briefs are written to a file with a short summary', () => {
        const target = { kind: 'staged' } as const;
        const brief = buildSkillBrief({ skillId: 'security-check', repoDir: '/tmp/api', target, diffs: [fileDiff('src/a.ts', 3)], artifactsDir: home });
        const briefPath = writeBriefFile(brief, path.join(home, 'briefs'));
        expect(fs.readFileSync(briefPath, 'utf-8')).toBe(brief.text);
        const summary = formatBriefSummary(brief, briefPath, target);
        expect(summary).toContain(`Brief: ${briefPath}`);
        expect(summary).toContain('diffstudy brief security-check --staged --stdout');
        expect(summary.length).toBeLessThan(1200);
    });
});

describe('local changes include untracked files', () => {
    let repo: string;
    beforeEach(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-untracked-'));
        const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
        git('init', '-q');
        git('config', 'user.email', 't@t');
        git('config', 'user.name', 't');
        fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
        git('add', '.');
        git('commit', '-qm', 'init');
        fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
        fs.writeFileSync(path.join(repo, 'new.ts'), 'export const x = 1;\nexport const y = 2;\n');
        fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0, 1, 2]));
    });
    afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

    test('untracked text files become new-file diffs; binaries keep a header', async () => {
        const diffs = await getTargetDiffs(new GitExtractor(repo), { kind: 'local' });
        const byFile = Object.fromEntries(diffs.map((d) => [d.newFile, d]));
        expect(Object.keys(byFile).sort()).toEqual(['a.txt', 'blob.bin', 'new.ts']);
        expect(byFile['new.ts']).toMatchObject({ isNew: true, additions: 2 });
        expect(byFile['blob.bin'].isBinary).toBe(true);
    });

    test('unknown commits become a DiffStudyError', async () => {
        await expect(getTargetDiffs(new GitExtractor(repo), { kind: 'commit', commit: 'deadbeef' })).rejects.toThrow("Commit or branch 'deadbeef' not found");
    });
});


describe('web commit stack', () => {
    test('follows first parents across interleaved history rows', () => {
        const merge = { hash: '1444a1534', parent: '6c1b81d02' };
        const side = { hash: '29f102c0a', parent: 'root' };
        const main = { hash: '6c1b81d02', parent: 'root' };
        const byHash = new Map([merge, side, main].map((commit) => [commit.hash, commit]));
        expect(traceCommitStack(byHash, merge.hash, main.hash)).toEqual([merge, main]);
        expect(traceCommitStack(byHash, merge.hash, side.hash)).toBeNull();
    });

    test('only integer spans switch a deep link from Compare to Commit', () => {
        const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
        try {
            Object.defineProperty(globalThis, 'location', { configurable: true, value: { search: '?commit=base&compare=head&span=2.5' } });
            expect(readUrl().view).toBe('compare');
            Object.defineProperty(globalThis, 'location', { configurable: true, value: { search: '?commit=base&compare=head&span=2' } });
            expect(readUrl().target.span).toBe(2);
        } finally {
            if (previous) Object.defineProperty(globalThis, 'location', previous);
            else Reflect.deleteProperty(globalThis, 'location');
        }
    });
});
