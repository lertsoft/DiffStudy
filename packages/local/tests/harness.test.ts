/**
 * Tests for the harness integration: skill briefs that let other AI apps build
 * DiffStudy explainers, the installable `diffstudy` skill, MCP registration,
 * and the artifact library tools.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildSkillBrief, formatBriefSummary, writeBriefFile } from '@diffstudy/shared/harness/brief';
import {
    HARNESS_SKILL_NAME,
    defaultSkillTargets,
    getHarnessSkillSource,
    getSkillStatus,
    getSkillTargets,
    installHarnessSkill,
    isCompiledEntry,
    mergeMcpJsonConfig,
    packHarnessSkill,
    registerMcpServer,
    renderHarnessSkill,
    resolveCliCommand,
    resolveLaunchCommand,
    uninstallHarnessSkill,
    unregisterMcpServer,
    type McpEnvironment,
    type SkillTarget,
} from '@diffstudy/shared/harness/install';
import { createZip, crc32 } from '@diffstudy/shared/harness/zip';
import { listArtifacts, parseSkillFrontmatter, readArtifactMetadata } from '@diffstudy/shared/skills';
import { createMCPHandlers } from '../src/mcp/server';
import type { ParsedDiff } from '@diffstudy/shared/git/parser';
import type { DiffTarget } from '@diffstudy/shared/git/target';

const sampleDiff: ParsedDiff = {
    oldFile: 'src/cache.ts',
    newFile: 'src/cache.ts',
    isNew: false,
    isDeleted: false,
    isRenamed: false,
    isBinary: false,
    additions: 2,
    deletions: 1,
    hunks: [
        {
            header: '@@ -1,4 +1,5 @@',
            oldStart: 1,
            oldLines: 4,
            newStart: 1,
            newLines: 5,
            lines: [
                { type: 'context', content: 'export function cacheKey(id: string) {', oldLineNumber: 1, newLineNumber: 1 },
                { type: 'delete', content: '    return id;', oldLineNumber: 2 },
                { type: 'add', content: '    return `v2:${id}`;', newLineNumber: 2 },
                { type: 'add', content: '    // avoids stale collisions', newLineNumber: 3 },
                { type: 'context', content: '}', oldLineNumber: 3, newLineNumber: 4 },
            ],
        },
    ],
};

const bigDiff: ParsedDiff = { ...sampleDiff, oldFile: 'src/big.ts', newFile: 'src/big.ts', additions: 900, deletions: 200 };

let tmp: string;
beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-harness-'));
});
afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Skill briefs', () => {
    const date = new Date(2026, 11, 3);
    const local: DiffTarget = { kind: 'local' };

    test('a diff brief carries the skill, the diff, and where to save the HTML', () => {
        const brief = buildSkillBrief({
            skillId: 'diagram',
            repoDir: '/work/my-repo',
            target: { kind: 'staged' },
            diffs: [sampleDiff],
            theme: 'dark',
            focus: 'cache keys',
            artifactsDir: tmp,
            date,
            platform: 'darwin',
        });

        expect(brief.skillId).toBe('visualize-diff');
        expect(brief.format).toBe('html');
        expect(brief.label).toBe('my-repo-staged-changes-cache-keys');
        expect(brief.outputPath).toBe(path.join(tmp, '2026-12-03-diagram-my-repo-staged-changes-cache-keys.html'));
        expect(brief.text).toContain('# DiffStudy brief: Visual diagram (`visualize-diff`)');
        expect(brief.text).toContain('Subject: Staged changes: 1 file(s), +2 -1');
        expect(brief.text).toContain('dark theme');
        expect(brief.text).toContain(`open "${brief.outputPath}"`);
        expect(brief.text).toContain('system temp directory');
        expect(brief.text).toContain('return `v2:${id}`;');
        expect(brief.text.indexOf('## Deliver')).toBeLessThan(brief.text.indexOf('## Skill instructions'));
    });

    test('MCP briefs deliver through save_artifact and open_artifact instead of a file path', () => {
        const brief = buildSkillBrief({ skillId: 'study', repoDir: '/work/app', target: local, diffs: [sampleDiff], delivery: 'mcp', artifactsDir: tmp });
        expect(brief.text).toContain('Call `save_artifact` with skill: "explain-diff", label: "app-local-changes"');
        expect(brief.text).toContain('`open_artifact`');
        expect(brief.text).not.toContain('Write the complete HTML document to:');
    });

    test('project briefs need no diff and point the agent at the codebase', () => {
        const brief = buildSkillBrief({ skillId: 'explain-diff', repoDir: '/work/app', target: { kind: 'project' }, focus: 'request routing', artifactsDir: tmp });
        expect(brief.scope).toBe('Project app');
        expect(brief.label).toBe('app-project-request-routing');
        expect(brief.text).toContain('whole codebase, no diff');
        expect(brief.text).toContain('There is no diff for this brief.');
        expect(brief.text).toContain('Focus on: request routing');
        expect(brief.text).toContain('the README, the entry points');
        expect(brief.text).not.toContain('# Git Diff Summary');
    });

    test('reports reply in chat and the quiz never writes a file', () => {
        const audit = buildSkillBrief({ skillId: 'security-check', repoDir: '/r', target: local, diffs: [sampleDiff], artifactsDir: tmp });
        expect(audit.format).toBe('markdown');
        expect(audit.outputPath?.endsWith('.md')).toBe(true);
        expect(audit.text).toContain('Reply with the result in Markdown in this chat.');

        const quiz = buildSkillBrief({ skillId: 'Quiz me', repoDir: '/r', target: local, diffs: [sampleDiff], artifactsDir: tmp });
        expect(quiz.outputPath).toBeUndefined();
        expect(quiz.text).toContain('Ask exactly one question, then stop');
    });

    test('a check brief asks for the review, the audits the diff needs, and a verdict', () => {
        const brief = buildSkillBrief({ skillId: 'check', repoDir: '/r', target: { kind: 'commit', commit: 'abc1234' }, diffs: [sampleDiff], commitSubject: 'Version cache keys', artifactsDir: tmp });
        expect(brief.title).toBe('Check');
        expect(brief.text).toContain('# DiffStudy brief: Check (pre-merge)');
        expect(brief.text).toContain('Commit message: Version cache keys');
        expect(brief.text).toContain('Do a code review');
        expect(brief.text).toContain('Verdict: Ready to merge');
        expect(() => buildSkillBrief({ skillId: 'check', repoDir: '/r', target: { kind: 'project' }, artifactsDir: tmp })).toThrow(/needs a diff/);
    });

    test('large diffs keep file headers and list the trimmed files with a git command', () => {
        const brief = buildSkillBrief({
            skillId: 'study',
            repoDir: '/r',
            target: { kind: 'branch', base: 'main', head: 'feature', direct: false },
            diffs: [sampleDiff, bigDiff],
            maxDiffLines: 8,
            artifactsDir: tmp,
        });
        expect(brief.omittedFiles.map((omitted) => omitted.file)).toEqual(['src/big.ts']);
        expect(brief.text).toContain('## Files left out of this brief');
        expect(brief.text).toContain('git diff main...feature -- ');
        expect(brief.text).toContain('Subject: Branch main...feature: 2 file(s), +902 -201');
    });

    test('writeBriefFile writes the brief and reserves the library entry; the summary is short', () => {
        const brief = buildSkillBrief({ skillId: 'study', repoDir: '/work/app', target: { kind: 'staged' }, diffs: [sampleDiff], artifactsDir: tmp });
        const briefPath = writeBriefFile(brief, path.join(tmp, 'briefs'));
        expect(fs.readFileSync(briefPath, 'utf-8')).toBe(brief.text);
        expect(readArtifactMetadata(brief.outputPath!)).toMatchObject({ skill: 'explain-diff', project: 'app', source: 'agent' });

        const summary = formatBriefSummary(brief, briefPath, { kind: 'staged' });
        expect(summary).toContain(`Brief: ${briefPath}`);
        expect(summary).toContain(`Save to: ${brief.outputPath}`);
        expect(summary).toContain('diffstudy brief study --staged --stdout');
        expect(summary).not.toContain('return `v2');
    });

    test('unknown skills are rejected', () => {
        expect(() => buildSkillBrief({ skillId: 'nope', repoDir: '/r', target: local, diffs: [sampleDiff] })).toThrow(/Unknown skill/);
    });
});

describe('Harness skill', () => {
    test('the shipped SKILL.md has valid frontmatter and a trigger-rich description', () => {
        const { metadata, body } = parseSkillFrontmatter(getHarnessSkillSource());
        expect(metadata.name).toBe(HARNESS_SKILL_NAME);
        expect(metadata.description.length).toBeGreaterThan(100);
        expect(metadata.description.length).toBeLessThanOrEqual(1024);
        expect(body).toContain('diffstudy brief');
    });

    test('every MCP tool the skill names exists', async () => {
        const { tools } = await createMCPHandlers({ git: {} as never }).listTools();
        const names = new Set(tools.map((t) => t.name));
        const mentioned = [...getHarnessSkillSource().matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]);
        expect(mentioned.length).toBeGreaterThan(5);
        for (const name of mentioned) expect(names.has(name)).toBe(true);
    });

    test('the skill uses the current command names and picks quiz > check > diagram > security > state > study', () => {
        const source = getHarnessSkillSource();
        for (const removed of ['brief_skill', 'artifacts list', 'security-audit', 'audit-state-machines', 'socratic-tutor', '--branch', 'commit1']) {
            expect(source).not.toContain(removed);
        }
        const rows = ['`quiz`', '`check`', '`diagram`', '`security-check`', '`state-check`', '`study`'].map((name) => source.indexOf(`| ${name} |`));
        expect(rows.every((index) => index > 0)).toBe(true);
        expect([...rows].sort((a, b) => a - b)).toEqual(rows);
        expect(source).toContain('diffstudy brief check --base main');
        expect(source).toContain('ask them for its path');
        expect(source.length).toBeLessThan(7000);
    });

    test('the CLI variant writes briefs to a file; the MCP variant has no shell commands or machine paths', () => {
        const cli = renderHarnessSkill({ version: '9.9.9', cliCommand: 'diffstudy' });
        expect(cli).toContain('~/.diffstudy/briefs/');
        expect(cli).toContain('system temp directory');
        expect(cli).toContain('diffstudy library --open latest');
        expect(cli).not.toContain('<!--  cli-only');

        const mcp = renderHarnessSkill({ version: '9.9.9', variant: 'mcp' });
        for (const tool of ['get_skill_brief', 'save_artifact', 'open_artifact', 'list_artifacts']) expect(mcp).toContain(tool);
        expect(mcp).not.toContain('diffstudy brief');
        expect(mcp).not.toContain('-only -->');
        expect(mcp).not.toContain(os.homedir());
    });

    test('rendering adds the version and, off PATH, the command to use', () => {
        const onPath = renderHarnessSkill({ version: '9.9.9', cliCommand: 'diffstudy' });
        expect(onPath).toContain('Installed by DiffStudy v9.9.9');
        expect(onPath).not.toContain('Run it as');
        expect(parseSkillFrontmatter(onPath).metadata.name).toBe('diffstudy');

        const offPath = renderHarnessSkill({ version: '9.9.9', cliCommand: '/opt/bun run /src/cli/index.tsx' });
        expect(offPath).toContain('Run it as `/opt/bun run /src/cli/index.tsx`');
    });

    test('launch commands are absolute for source and compiled installs', () => {
        expect(isCompiledEntry('/$bunfs/root/diffstudy')).toBe(true);
        expect(isCompiledEntry('B:/~BUN/root/diffstudy.exe')).toBe(true);
        expect(isCompiledEntry('/src/cli/index.tsx')).toBe(false);
        expect(resolveLaunchCommand('/$bunfs/root/diffstudy', '/usr/local/bin/diffstudy')).toEqual(['/usr/local/bin/diffstudy']);
        expect(resolveLaunchCommand('/repo/src/cli/index.tsx', '/bin/bun')).toEqual(['/bin/bun', 'run', '/repo/src/cli/index.tsx']);
        expect(resolveCliCommand(['/bin/bun', 'run', '/my repo/x.tsx'], () => null)).toBe(`/bin/bun run '/my repo/x.tsx'`);
        expect(resolveCliCommand(['/bin/bun'], () => '/usr/local/bin/diffstudy')).toBe('diffstudy');
    });
});

describe('Skill install', () => {
    const content = renderHarnessSkill({ version: '1.0.0', cliCommand: 'diffstudy' });

    // No CLIs installed: these tests exercise app-folder detection only.
    const targetsIn = (home: string) => getSkillTargets(home, () => false);

    test('detects apps and skips Cursor when Claude Code is present', () => {
        fs.mkdirSync(path.join(tmp, '.claude'));
        fs.mkdirSync(path.join(tmp, '.codex'));
        fs.mkdirSync(path.join(tmp, '.cursor'));
        expect(defaultSkillTargets(targetsIn(tmp)).map((t) => t.id)).toEqual(['agents', 'claude-code']);

        const onlyCursor = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-cursor-'));
        fs.mkdirSync(path.join(onlyCursor, '.cursor'));
        expect(defaultSkillTargets(targetsIn(onlyCursor)).map((t) => t.id)).toEqual(['cursor']);
        fs.rmSync(onlyCursor, { recursive: true, force: true });

        expect(defaultSkillTargets(targetsIn(tmp + '-none')).map((t) => t.id)).toEqual(['agents']);
    });

    test('writes one copy, links the rest, and is idempotent', () => {
        const targets = targetsIn(tmp).filter((t) => t.id !== 'cursor');
        const first = installHarnessSkill({ targets, content });
        expect(first.map((r) => r.action)).toEqual(['installed', 'linked']);

        const claudeSkill = path.join(tmp, '.claude', 'skills', 'diffstudy');
        expect(fs.lstatSync(claudeSkill).isSymbolicLink()).toBe(true);
        expect(fs.readFileSync(path.join(claudeSkill, 'SKILL.md'), 'utf-8')).toBe(content);

        expect(installHarnessSkill({ targets, content }).map((r) => r.action)).toEqual(['unchanged', 'unchanged']);

        const updated = renderHarnessSkill({ version: '1.1.0', cliCommand: 'diffstudy' });
        expect(getSkillStatus(targets[1].skillsDir, updated)).toBe('outdated');
        expect(installHarnessSkill({ targets, content: updated }).map((r) => r.action)).toEqual(['updated', 'unchanged']);
        expect(getSkillStatus(targets[1].skillsDir, updated)).toBe('current');
    });

    test('copy mode and custom directories write real files', () => {
        const custom: SkillTarget = { id: 'custom', label: 'Custom', skillsDir: path.join(tmp, 'proj', '.claude', 'skills'), detected: true };
        const results = installHarnessSkill({ targets: [...targetsIn(tmp).slice(0, 2), custom], content, copy: true });
        expect(results.map((r) => r.action)).toEqual(['installed', 'installed', 'installed']);
        for (const r of results) expect(fs.lstatSync(r.path).isSymbolicLink()).toBe(false);
    });

    test('leaves a different skill named diffstudy alone unless forced', () => {
        const [agents] = targetsIn(tmp);
        const foreign = path.join(agents.skillsDir, 'diffstudy');
        fs.mkdirSync(foreign, { recursive: true });
        fs.writeFileSync(path.join(foreign, 'SKILL.md'), '---\nname: something-else\n---\nhi');

        expect(installHarnessSkill({ targets: [agents], content })[0].action).toBe('skipped');
        expect(uninstallHarnessSkill([agents])[0].action).toBe('skipped');
        expect(installHarnessSkill({ targets: [agents], content, force: true })[0].action).toBe('updated');
        expect(getSkillStatus(agents.skillsDir, content)).toBe('current');
    });

    test('dry runs write nothing', () => {
        const results = installHarnessSkill({ targets: targetsIn(tmp).slice(0, 2), content, dryRun: true });
        expect(results.map((r) => r.action)).toEqual(['installed', 'linked']);
        expect(fs.existsSync(path.join(tmp, '.agents'))).toBe(false);
    });

    test('uninstall removes links and copies', () => {
        const targets = targetsIn(tmp).slice(0, 2);
        installHarnessSkill({ targets, content });
        const results = uninstallHarnessSkill(targetsIn(tmp));
        expect(results.filter((r) => r.action === 'removed')).toHaveLength(2);
        for (const t of targets) expect(fs.existsSync(path.join(t.skillsDir, 'diffstudy'))).toBe(false);
    });

    test('pack writes a valid zip with diffstudy/SKILL.md', () => {
        const zip = packHarnessSkill(path.join(tmp, 'out', 'skill.zip'), content);
        const bytes = fs.readFileSync(zip);
        expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
        expect(bytes.subarray(30, 30 + 'diffstudy/SKILL.md'.length).toString()).toBe('diffstudy/SKILL.md');

        if (Bun.which('unzip')) {
            const check = Bun.spawnSync(['unzip', '-p', zip, 'diffstudy/SKILL.md']);
            expect(check.exitCode).toBe(0);
            expect(check.stdout.toString()).toBe(content);
        }
    });
});

describe('Zip writer', () => {
    test('crc32 matches the standard check value', () => {
        expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    });

    test('end of central directory records every entry', () => {
        const zip = createZip([{ name: 'a.txt', data: 'a' }, { name: 'b/c.txt', data: 'bc' }]);
        const eocd = zip.subarray(zip.length - 22);
        expect(eocd.readUInt32LE(0)).toBe(0x06054b50);
        expect(eocd.readUInt16LE(10)).toBe(2);
    });
});

describe('MCP registration', () => {
    const launch = ['/bin/bun', 'run', '/repo/src/cli/index.tsx'];

    function fakeEnv(registered: Set<string>, calls: string[][]): McpEnvironment {
        return {
            home: tmp,
            platform: 'darwin',
            which: (bin) => (bin === 'claude' || bin === 'codex' ? `/usr/bin/${bin}` : null),
            run: (argv) => {
                calls.push(argv);
                const [bin, , verb] = argv;
                if (verb === 'get') return { exitCode: registered.has(bin) ? 0 : 1, stdout: '', stderr: '' };
                if (verb === 'add') registered.add(bin);
                if (verb === 'remove') registered.delete(bin);
                return { exitCode: 0, stdout: '', stderr: '' };
            },
        };
    }

    test('uses each CLI and merges JSON configs without touching other servers', () => {
        fs.mkdirSync(path.join(tmp, '.cursor'));
        fs.writeFileSync(path.join(tmp, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } }, theme: 'dark' }));
        const calls: string[][] = [];
        const results = registerMcpServer({ launch, env: fakeEnv(new Set(), calls) });

        expect(results.map((r) => [r.id, r.action])).toEqual([
            ['claude-code', 'registered'],
            ['codex', 'registered'],
            ['cursor', 'registered'],
            ['claude-desktop', 'not-found'],
        ]);
        expect(calls).toContainEqual(['claude', 'mcp', 'add', '--scope', 'user', 'diffstudy', '--', ...launch, 'serve', '--mcp']);
        expect(calls).toContainEqual(['codex', 'mcp', 'add', 'diffstudy', '--', ...launch, 'serve', '--mcp']);

        const cursor = JSON.parse(fs.readFileSync(path.join(tmp, '.cursor', 'mcp.json'), 'utf-8'));
        expect(cursor.theme).toBe('dark');
        expect(cursor.mcpServers.other).toEqual({ command: 'x' });
        expect(cursor.mcpServers.diffstudy).toEqual({ command: '/bin/bun', args: ['run', '/repo/src/cli/index.tsx', 'serve', '--mcp'] });
    });

    test('keeps existing registrations unless forced', () => {
        const registered = new Set(['claude']);
        const calls: string[][] = [];
        const kept = registerMcpServer({ launch, targets: ['claude-code'], env: fakeEnv(registered, calls) });
        expect(kept[0].action).toBe('unchanged');
        expect(calls.some((c) => c[2] === 'add')).toBe(false);

        const forced = registerMcpServer({ launch, targets: ['claude-code'], force: true, env: fakeEnv(registered, calls) });
        expect(forced[0].action).toBe('updated');
        expect(calls).toContainEqual(['claude', 'mcp', 'remove', '--scope', 'user', 'diffstudy']);
    });

    test('Claude Desktop config is created inside its existing app folder and can be removed', () => {
        const dir = path.join(tmp, 'Library', 'Application Support', 'Claude');
        fs.mkdirSync(dir, { recursive: true });
        const env = fakeEnv(new Set(), []);
        expect(registerMcpServer({ launch, targets: ['claude-desktop'], env })[0].action).toBe('registered');
        const file = path.join(dir, 'claude_desktop_config.json');
        expect(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers.diffstudy.command).toBe('/bin/bun');

        expect(unregisterMcpServer({ targets: ['claude-desktop'], env })[0].action).toBe('removed');
        expect(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers).toEqual({});
    });

    test('refuses to rewrite a config file that is not a JSON object', () => {
        const file = path.join(tmp, 'mcp.json');
        fs.writeFileSync(file, '[1, 2]');
        expect(() => mergeMcpJsonConfig(file, { command: 'x', args: [] })).toThrow(/not a JSON object/);
        expect(fs.readFileSync(file, 'utf-8')).toBe('[1, 2]');
    });
});

describe('MCP harness tools', () => {
    const git = {
        repoPath: '/work/demo',
        getLocalDiff: async () => [sampleDiff],
        getCommitDiff: async () => [sampleDiff],
        getBranchDiff: async () => [sampleDiff],
        resolveShortRef: async (ref: string) => ref.slice(0, 7),
        getCommitSubject: async () => 'Version cache keys',
    } as never;

    test('a brief from get_skill_brief saves through save_artifact into the library', async () => {
        const opened: string[] = [];
        const handlers = createMCPHandlers({ git, artifactsDir: tmp, openFn: (p) => opened.push(p) });

        const brief = await handlers.callTool('get_skill_brief', { skill: 'diagram', commit: 'abc1234' });
        expect(brief.isError).toBeFalsy();
        const saveArgs = (brief.structuredContent as { saveArgs: Record<string, unknown> }).saveArgs;
        expect(saveArgs).toMatchObject({ skill: 'visualize-diff', label: 'demo-abc1234' });

        const html = '<!DOCTYPE html><html><body>machine</body></html>';
        const saved = await handlers.callTool('save_artifact', { ...saveArgs, content: `Here it is:\n\`\`\`html\n${html}\n\`\`\``, open: true });
        const savedPath = (saved.structuredContent as { path: string }).path;
        expect(path.dirname(savedPath)).toBe(tmp);
        expect(savedPath.endsWith('-diagram-demo-abc1234.html')).toBe(true);
        expect(fs.readFileSync(savedPath, 'utf-8')).toBe(html);
        expect(opened).toEqual([savedPath]);

        const [entry] = listArtifacts({ limit: 0, dir: tmp, skill: 'diagram' });
        expect(entry.path).toBe(savedPath);
        expect(readArtifactMetadata(savedPath)).toMatchObject({ skill: 'visualize-diff', project: 'demo' });
    });
});
