import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import {
    ProtocolError,
    createMCPHandlers,
    createMCPServer,
    MODEL_TOOL_NOTICE,
    TOOL_DEFINITIONS,
    type MCPDependencies,
} from '../src/mcp/server';
import type { ParsedDiff, ParsedLine } from '@diffstudy/shared/git/parser';
import type { Config } from '@diffstudy/shared/config';
import type { ChatMessage, LLMResponse } from '@diffstudy/shared/llm/client';
import type { UnavailableNotice } from '@diffstudy/shared/llm/unavailable';
import { SkillResultCache } from '@diffstudy/shared/skills/cache';
import type { SkillRunResult } from '@diffstudy/shared/skills/runner';

function makeDiff(file: string, added: string[], options: Partial<ParsedDiff> = {}): ParsedDiff {
    const lines: ParsedLine[] = added.map((content, index) => ({ type: 'add', content, newLineNumber: index + 1 }));
    return {
        oldFile: file,
        newFile: file,
        hunks: lines.length > 0
            ? [{ header: `@@ -0,0 +1,${lines.length} @@`, oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines }]
            : [],
        isBinary: false,
        isNew: false,
        isDeleted: false,
        isRenamed: false,
        additions: lines.length,
        deletions: 0,
        ...options,
    };
}

const workflowDiff = makeDiff('src/jobs/runner.ts', [
    'export async function run(job: Job) {',
    "    if (job.status === 'pending') job.status = 'running';",
    '    await lock.acquire();',
    "    job.status = 'completed';",
    '}',
]);

const securityDiff = makeDiff('src/api/server.ts', [
    'app.use(cors({ origin: "*" }));',
    'const body = await c.req.json();',
]);

const REPO = '/work/demo';

function makeGit(diffs: ParsedDiff[] = [workflowDiff], extra: Record<string, unknown> = {}) {
    return {
        repoPath: REPO,
        getLocalDiff: async () => diffs,
        getCommitDiff: async () => diffs,
        getBranchDiff: async () => diffs,
        getCommitHistory: async (limit: number) => [
            { hash: 'abc1234def5678', date: '2026-12-01T10:00:00Z', message: 'Fix the job runner\n\nLonger body', author: 'Ada', files: [] },
            { hash: '0011223344556', date: '2026-11-30T10:00:00Z', message: 'Add jobs', author: 'Ada', files: [] },
        ].slice(0, limit),
        resolveShortRef: async (ref: string) => (ref === 'HEAD' ? 'abc1234' : ref.slice(0, 7)),
        getCommitSubject: async () => 'Fix the job runner',
        isRepo: async () => true,
        getCurrentBranch: async () => 'main',
        ...extra,
    } as any;
}

const codexConfig: Config = { provider: 'codex', model: 'codex', apiKey: 'local', useCLI: true, providerSource: 'chosen' };

const notice: UnavailableNotice = {
    title: 'No AI provider is set up yet.',
    found: [{ id: 'codex', name: 'Codex', status: 'signed in', usable: true }],
    foundLine: 'Found Codex (signed in).',
    fix: 'Use one of them: diffstudy config',
    fixCommand: 'diffstudy config',
};

class FakeLLM {
    static calls: ChatMessage[][] = [];
    static reply: (messages: ChatMessage[]) => string = () => 'An answer.';

    constructor(_config: Config) {}

    async chat(messages: ChatMessage[]): Promise<LLMResponse> {
        FakeLLM.calls.push(messages);
        return { content: FakeLLM.reply(messages), usage: { inputTokens: 1200, outputTokens: 300 } };
    }
}

const tmpDirs: string[] = [];
function tmpDir(prefix = 'diffstudy-mcp-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

let artifactsDir: string;
beforeEach(() => {
    artifactsDir = tmpDir('diffstudy-mcp-artifacts-');
    FakeLLM.calls = [];
    FakeLLM.reply = () => 'An answer.';
});

function handlersWith(overrides: MCPDependencies = {}) {
    return createMCPHandlers({
        git: makeGit(),
        artifactsDir,
        loadConfigFn: () => codexConfig,
        isLLMAvailableFn: () => true,
        LLMClientCtor: FakeLLM,
        buildNoticeFn: async () => notice,
        cache: new SkillResultCache<SkillRunResult>(10),
        ...overrides,
    });
}

const validator = new AjvJsonSchemaValidator();

/** Every successful result must match the tool's declared outputSchema, as SDK clients enforce. */
function expectConforms(name: string, result: { structuredContent?: Record<string, unknown>; isError?: boolean }) {
    expect(result.isError).toBeFalsy();
    const definition = TOOL_DEFINITIONS.find((t) => t.name === name)!;
    expect(result.structuredContent).toBeDefined();
    const outcome = validator.getValidator(definition.outputSchema as any)(result.structuredContent);
    if (!outcome.valid) throw new Error(`${name} structuredContent does not match its outputSchema: ${outcome.errorMessage}`);
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
    return result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
}

const MODEL_TOOLS = ['explain_changes', 'run_skill', 'run_check', 'ask_about_diff'];

describe('MCP catalog', () => {
    test('exposes exactly the 13 tools of the spec, each with a title and annotations', async () => {
        const { tools } = await handlersWith().listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([
            'ask_about_diff',
            'diffstudy_status',
            'explain_changes',
            'get_diff',
            'get_skill',
            'get_skill_brief',
            'list_artifacts',
            'list_commits',
            'open_artifact',
            'run_check',
            'run_skill',
            'save_artifact',
            'suggest_skills',
        ]);
        for (const tool of tools) {
            expect(tool.title.length).toBeGreaterThan(0);
            expect(tool.annotations.title).toBe(tool.title);
            for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
                expect(typeof tool.annotations[hint]).toBe('boolean');
            }
            expect(tool.annotations.destructiveHint).toBe(false);
            expect(tool.outputSchema?.type).toBe('object');
        }
    });

    test('model tools say so first; everything else is local', async () => {
        const { tools } = await handlersWith().listTools();
        for (const tool of tools) {
            if (MODEL_TOOLS.includes(tool.name)) {
                expect(tool.description.startsWith(MODEL_TOOL_NOTICE)).toBe(true);
                expect(tool.annotations.openWorldHint).toBe(true);
                // Tools that save results to the library say they write.
                expect(tool.annotations.readOnlyHint).toBe(!['run_skill', 'ask_about_diff'].includes(tool.name));
            } else {
                expect(tool.description).not.toContain(MODEL_TOOL_NOTICE);
                expect(tool.annotations.openWorldHint).toBe(false);
            }
        }
        const save = tools.find((t) => t.name === 'save_artifact')!;
        expect(save.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    });

    test('diff-reading tools take the shared target arguments', async () => {
        const { tools } = await handlersWith().listTools();
        for (const name of ['get_diff', 'suggest_skills', 'get_skill_brief', ...MODEL_TOOLS]) {
            const props = Object.keys(tools.find((t) => t.name === name)!.inputSchema.properties as object);
            for (const arg of ['repo', 'staged', 'commit', 'compare', 'base', 'head', 'direct']) expect(props).toContain(arg);
        }
        const briefProps = Object.keys(tools.find((t) => t.name === 'get_skill_brief')!.inputSchema.properties as object);
        expect(briefProps).toContain('project');
    });

    test('an unknown tool is a protocol error, not a result', async () => {
        const error = await handlersWith().callTool('get_local_diff', {}).catch((e) => e);
        expect(error).toBeInstanceOf(ProtocolError);
        expect(error.code).toBe(-32602);
    });

    test('old argument names are rejected with the new name', async () => {
        const result = await handlersWith().callTool('get_diff', { commit1: 'abc' });
        expect(result.isError).toBe(true);
        expect(text(result)).toContain("Unknown argument 'commit1'");
        expect(text(result)).toContain('Use commit instead');
    });
});

describe('no AI provider', () => {
    const noProvider = () => handlersWith({ isLLMAvailableFn: () => false });

    test.each([
        ['explain_changes', { commit: 'abc1234' }, '"skill":"study"'],
        ['run_skill', { skill: 'security-check', commit: 'abc1234' }, '"skill":"security-check"'],
        ['run_check', { commit: 'abc1234' }, '"skill":"check"'],
        ['ask_about_diff', { question: 'Is this safe?', commit: 'abc1234' }, '"skill":"security-check"'],
    ])('%s returns the notice and the get_skill_brief fallback', async (name, args, skillArg) => {
        const result = await noProvider().callTool(name, args);
        const body = text(result);
        expect(result.isError).toBe(true);
        expect(body.startsWith('No AI provider is set up yet.')).toBe(true);
        expect(body).toContain('Found Codex (signed in).');
        expect(body).toContain('Build it yourself instead: call get_skill_brief with {');
        expect(body).toContain(skillArg);
        expect(body).toContain('"commit":"abc1234"');
        expect(body).toContain(`"repo":"${REPO}"`);
        expect(body).not.toContain('job.status');
        expect(body).not.toContain('API key');
        expect(FakeLLM.calls).toHaveLength(0);
    });

    test('a routed question says what matched and that it did not run', async () => {
        const result = await noProvider().callTool('ask_about_diff', { question: 'Is this safe?' });
        expect(text(result)).toContain('Matched Security check, not run.');
        expect(text(result)).not.toContain('Answered with');
    });

    test('a plain question falls back to get_diff', async () => {
        const result = await noProvider().callTool('ask_about_diff', { question: 'What does run do?' });
        expect(result.isError).toBe(true);
        expect(text(result)).toContain('call get_diff with {');
    });
});

describe('get_diff', () => {
    test('returns budgeted markdown with structured file stats', async () => {
        const result = await handlersWith().callTool('get_diff', {});
        expectConforms('get_diff', result);
        expect(text(result)).toContain('# Local changes');
        expect(text(result)).toContain("job.status = 'completed'");
        expect(result.structuredContent).toMatchObject({ scope: 'Local changes', additions: 5, deletions: 0 });
    });

    test('stays under ~120 KB on a huge diff and lists what it left out', async () => {
        const longLine = 'const value = computeSomethingExpensive(input, options, context); // '.padEnd(160, 'x');
        const huge = Array.from({ length: 400 }, (_, i) => makeDiff(`src/module${i}.ts`, Array.from({ length: 300 }, () => longLine)));
        const handlers = handlersWith({ git: makeGit(huge) });

        for (const format of ['markdown', 'json', 'raw']) {
            const result = await handlers.callTool('get_diff', { format });
            expectConforms('get_diff', result);
            expect(JSON.stringify(result).length).toBeLessThan(120 * 1024);
        }
        const markdown = await handlers.callTool('get_diff', {});
        expect(text(markdown)).toContain('## Files left out');
        expect(text(markdown)).toContain('+300 -0');
        expect(text(markdown)).toContain('git diff -- <file>');
        expect((markdown.structuredContent as any).fileCount).toBe(400);
    });

    test('stat lists files only; files narrows the diff', async () => {
        const handlers = handlersWith({ git: makeGit([workflowDiff, securityDiff]) });
        const stat = await handlers.callTool('get_diff', { stat: true });
        expectConforms('get_diff', stat);
        expect(text(stat)).toContain('`src/api/server.ts` (modified) +2 -0');
        expect(text(stat)).not.toContain('cors(');

        const narrowed = await handlers.callTool('get_diff', { files: ['src/api'] });
        expect(text(narrowed)).toContain('cors(');
        expect(text(narrowed)).not.toContain('job.status');
    });

    test('rejects a project target and conflicting targets', async () => {
        const project = await handlersWith().callTool('get_diff', { project: true });
        expect(project.isError).toBe(true);
        expect(text(project)).toContain('get_skill_brief with project: true');

        const conflict = await handlersWith().callTool('get_diff', { staged: true, commit: 'abc' });
        expect(conflict.isError).toBe(true);
        expect(text(conflict)).toContain('Choose one target');
    });

    test('an empty diff asks the user which code they mean', async () => {
        const result = await handlersWith({ git: makeGit([]) }).callTool('get_diff', {});
        expect(result.isError).toBe(true);
        expect(text(result)).toContain('No changes in local changes.');
        expect(text(result)).toContain('Ask the user whether they mean a commit');
    });
});

describe('repository handling', () => {
    test('expands ~ in repo before resolving it', async () => {
        let seen: string | undefined;
        const handlers = handlersWith({
            git: undefined,
            resolveGitFn: (repo) => {
                seen = repo;
                return makeGit();
            },
        });
        await handlers.callTool('get_diff', { repo: '~/code/api' });
        expect(seen).toBe(path.join(os.homedir(), 'code/api'));
    });

    test('a missing folder is one line plus a hint', async () => {
        const handlers = createMCPHandlers({ artifactsDir });
        const result = await handlers.callTool('get_diff', { repo: '/definitely/not/here' });
        expect(result.isError).toBe(true);
        const lines = text(result).split('\n');
        expect(lines).toHaveLength(2);
        expect(lines[0]).toBe('/definitely/not/here is not a folder on this machine.');
        expect(lines[1]).toContain('ask the user');
    });

    test('an unknown commit is one line plus a hint, without a stack trace', async () => {
        const repo = tmpDir('diffstudy-mcp-repo-');
        const git = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
        git('init', '-q');
        fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
        git('add', '.');
        git('commit', '-qm', 'first');

        const handlers = createMCPHandlers({ artifactsDir });
        const result = await handlers.callTool('get_diff', { repo, commit: 'deadbeef' });
        expect(result.isError).toBe(true);
        const lines = text(result).split('\n');
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatch(/^Commit or branch 'deadbeef' not found in .+\.$/);
        expect(lines[1]).toBe('Call list_commits to see recent commits.');
        expect(text(result)).not.toMatch(/\n\s+at /);
    });
});

describe('local tools', () => {
    test('diffstudy_status reports provider, agents, repo and budgets', async () => {
        const result = await handlersWith({ isLLMAvailableFn: () => false }).callTool('diffstudy_status', {});
        expectConforms('diffstudy_status', result);
        expect(result.structuredContent).toMatchObject({
            provider: 'codex',
            available: false,
            providerSource: 'chosen',
            transport: 'stdio',
            repo: { path: REPO, isGitRepo: true, branch: 'main' },
            budgets: { mcp: 800, brief: 1500, model: 3000 },
            artifactsDir,
        });
        expect((result.structuredContent as any).codingAgents[0].name).toBe('Codex');
        expect(text(result)).toContain('use get_skill_brief');
    });

    test('list_commits returns short SHAs and subjects', async () => {
        const result = await handlersWith().callTool('list_commits', { limit: 1 });
        expectConforms('list_commits', result);
        expect(text(result)).toContain('`abc1234` 2026-12-01 Fix the job runner (Ada)');
        expect((result.structuredContent as any).commits).toHaveLength(1);
    });

    test('suggest_skills gives evidence and the exact get_skill_brief arguments', async () => {
        const handlers = handlersWith({ git: makeGit([securityDiff, workflowDiff]) });
        const result = await handlers.callTool('suggest_skills', { base: 'main' });
        expectConforms('suggest_skills', result);
        const suggestions = (result.structuredContent as any).suggestions;
        const security = suggestions.find((s: any) => s.id === 'security-audit');
        expect(security.briefArgs).toEqual({ skill: 'security-check', repo: REPO, base: 'main', head: 'HEAD' });
        expect(security.evidence.some((e: string) => e.startsWith('src/api/server.ts'))).toBe(true);
        expect(suggestions.some((s: any) => s.id === 'audit-state-machines')).toBe(true);
        expect(text(result)).toContain('get_skill_brief with {"skill":"security-check"');
        expect((result.structuredContent as any).checkArgs.skill).toBe('check');
    });

    test('get_skill lists skills by label and name, and reads one or a reference', async () => {
        const handlers = handlersWith();
        const list = await handlers.callTool('get_skill', {});
        expectConforms('get_skill', list);
        expect(text(list)).toContain('**Study guide** (`study`, id `explain-diff`)');
        expect((list.structuredContent as any).skills.map((s: any) => s.name)).toEqual(['study', 'diagram', 'quiz', 'security-check', 'state-check']);

        const skill = await handlers.callTool('get_skill', { skill: 'Quiz me' });
        expectConforms('get_skill', skill);
        expect(text(skill)).toContain('Skill map');

        const reference = await handlers.callTool('get_skill', { skill: 'state-check', reference: 'tla-and-state-machine-patterns.md' });
        expectConforms('get_skill', reference);
        expect(text(reference).length).toBeGreaterThan(100);

        const unknown = await handlers.callTool('get_skill', { skill: 'nope' });
        expect(unknown.isError).toBe(true);
        expect(text(unknown)).toContain('study, diagram, quiz, security-check, state-check');
    });
});

describe('get_skill_brief', () => {
    test('builds an MCP brief with the commit subject and structured metadata', async () => {
        const result = await handlersWith().callTool('get_skill_brief', { skill: 'diagram', commit: 'HEAD' });
        expectConforms('get_skill_brief', result);
        expect(text(result)).toContain('Subject: Commit abc1234');
        expect(text(result)).toContain('Commit message: Fix the job runner');
        expect(text(result)).toContain('save_artifact');
        expect(result.structuredContent).toMatchObject({ skill: 'diagram', title: 'Visual diagram', label: 'demo-abc1234', format: 'html', repo: REPO });
        expect((result.structuredContent as any).saveArgs).toMatchObject({ skill: 'visualize-diff', label: 'demo-abc1234' });
        expect(JSON.stringify(result.structuredContent)).not.toContain('# DiffStudy brief');
    });

    test('supports check and whole-project briefs', async () => {
        const handlers = handlersWith();
        const check = await handlers.callTool('get_skill_brief', { skill: 'check' });
        expectConforms('get_skill_brief', check);
        expect(text(check)).toContain('# DiffStudy brief: Check');

        const project = await handlers.callTool('get_skill_brief', { skill: 'study', project: true, focus: 'auth' });
        expectConforms('get_skill_brief', project);
        expect(text(project)).toContain('Project demo (whole codebase, no diff)');

        const checkProject = await handlers.callTool('get_skill_brief', { skill: 'check', project: true });
        expect(checkProject.isError).toBe(true);
        expect(text(checkProject)).toContain('Check needs a diff');
    });

    test('an empty diff asks whether the user means a commit, a branch, or the whole project', async () => {
        const result = await handlersWith({ git: makeGit([]) }).callTool('get_skill_brief', { skill: 'study' });
        expect(result.isError).toBe(true);
        expect(text(result)).toContain('No changes in local changes.');
        expect(text(result)).toContain('a commit (commit: "HEAD" for the last one), a branch (base: "main"), or the whole project (project: true)');
    });

    test('trims big diffs to the MCP budget', async () => {
        const big = Array.from({ length: 10 }, (_, i) => makeDiff(`src/f${i}.ts`, Array.from({ length: 200 }, (_, j) => `line ${j}`)));
        const result = await handlersWith({ git: makeGit(big) }).callTool('get_skill_brief', { skill: 'security-check' });
        expect((result.structuredContent as any).omittedFiles.length).toBeGreaterThan(0);
        expect(text(result)).toContain('Files left out of this brief');
    });
});

describe('library tools', () => {
    const html = '<!DOCTYPE html><html><body>machine</body></html>';

    test('save_artifact never overwrites and records who made it', async () => {
        const handlers = handlersWith();
        const args = { skill: 'diagram', content: `Here:\n\`\`\`html\n${html}\n\`\`\``, label: 'demo-local-changes', repo: REPO, scope: 'Local changes' };
        const first = await handlers.callTool('save_artifact', args);
        const second = await handlers.callTool('save_artifact', args);
        expectConforms('save_artifact', first);
        expectConforms('save_artifact', second);

        const firstPath = (first.structuredContent as any).path;
        const secondPath = (second.structuredContent as any).path;
        expect(firstPath).not.toBe(secondPath);
        expect(secondPath.endsWith('-diagram-demo-local-changes-2.html')).toBe(true);
        expect(fs.readFileSync(firstPath, 'utf-8')).toBe(html);
        expect(fs.readdirSync(artifactsDir).filter((f) => f.endsWith('.html'))).toHaveLength(2);

        const sidecar = JSON.parse(fs.readFileSync(`${firstPath}.json`, 'utf-8'));
        expect(sidecar).toMatchObject({ skill: 'visualize-diff', source: 'agent', repo: REPO, project: 'demo', scope: 'Local changes' });

        const link = first.content.find((c: any) => c.type === 'resource_link') as any;
        expect(link.uri).toBe(`artifact://${path.basename(firstPath)}`);
        expect(link.mimeType).toBe('text/html');
    });

    test('save_artifact validates its input', async () => {
        const handlers = handlersWith();
        const empty = await handlers.callTool('save_artifact', { skill: 'diagram', content: '  ' });
        expect(empty.isError).toBe(true);
        expect(text(empty)).toContain('content is required');

        const unknown = await handlers.callTool('save_artifact', { skill: 'poem', content: '# x' });
        expect(unknown.isError).toBe(true);
    });

    test('save_artifact opens the browser over stdio but not over HTTP', async () => {
        const opened: string[] = [];
        const stdio = await handlersWith({ openFn: (p) => opened.push(p) }).callTool('save_artifact', { skill: 'study', content: html, open: true });
        expect(opened).toEqual([(stdio.structuredContent as any).path]);

        const http = await handlersWith({ transport: 'http', openFn: (p) => opened.push(p) }).callTool('save_artifact', { skill: 'study', content: html, open: true });
        expect(http.isError).toBeFalsy();
        expect((http.structuredContent as any).opened).toBe(false);
        expect(text(http)).toContain('cannot open a browser');
        expect(opened).toHaveLength(1);
    });

    test('list_artifacts and open_artifact find the latest result', async () => {
        const opened: string[] = [];
        const handlers = handlersWith({ openFn: (p) => opened.push(p) });
        await handlers.callTool('save_artifact', { skill: 'security-check', content: '# Findings', label: 'demo-old' });
        await new Promise((resolve) => setTimeout(resolve, 15));
        const newest = await handlers.callTool('save_artifact', { skill: 'study', content: html, label: 'demo-new' });
        const newestName = (newest.structuredContent as any).name;

        const list = await handlers.callTool('list_artifacts', { limit: 0 });
        expectConforms('list_artifacts', list);
        expect((list.structuredContent as any).artifacts).toHaveLength(2);
        expect((list.structuredContent as any).artifacts[0].name).toBe(newestName);
        // Results are referred to by file name, never by a list position.
        expect(text(list)).not.toContain('| 1 |');
        expect(text(list)).toContain(`\`${newestName}\``);

        const filtered = await handlers.callTool('list_artifacts', { skill: 'security-check' });
        expect((filtered.structuredContent as any).artifacts).toHaveLength(1);

        const latest = await handlers.callTool('open_artifact', { ref: 'latest', read: true, open: true });
        expectConforms('open_artifact', latest);
        expect((latest.structuredContent as any).name).toBe(newestName);
        expect(opened).toEqual([(newest.structuredContent as any).path]);
        const embedded = latest.content.find((c: any) => c.type === 'resource') as any;
        expect(embedded.resource.text).toBe(html);
        expect(latest.content.some((c: any) => c.type === 'resource_link')).toBe(true);

        const byUri = await handlers.callTool('open_artifact', { ref: `artifact://${newestName}` });
        expect((byUri.structuredContent as any).name).toBe(newestName);

        const position = await handlers.callTool('open_artifact', { ref: '1' });
        expect(position.isError).toBe(true);
        expect(text(position)).toContain('is a list position');

        const missing = await handlers.callTool('open_artifact', { ref: 'nope.html' });
        expect(missing.isError).toBe(true);
        expect(text(missing)).toContain('list_artifacts');
    });

    test('open_artifact refuses to open a browser or read outside the library over HTTP', async () => {
        const handlers = handlersWith({ transport: 'http' });
        await handlers.callTool('save_artifact', { skill: 'study', content: html });
        const open = await handlers.callTool('open_artifact', { open: true });
        expect(open.isError).toBe(true);
        expect(text(open)).toContain('only works when DiffStudy runs locally over stdio');

        const outside = path.join(tmpDir(), 'secret.md');
        fs.writeFileSync(outside, 'secret');
        const read = await handlers.callTool('open_artifact', { ref: outside, read: true });
        expect(read.isError).toBe(true);
        expect(text(read)).not.toContain('secret\n');
    });
});

describe('model tools (fake LLM)', () => {
    test('explain_changes ends with Go-deeper follow-ups and the provenance footer', async () => {
        FakeLLM.reply = () => 'It moves jobs from pending to completed.';
        const result = await handlersWith().callTool('explain_changes', { commit: 'abc1234' });
        expectConforms('explain_changes', result);
        const body = text(result);
        expect(body).toContain('It moves jobs from pending to completed.');
        expect(body).toContain('## Go deeper');
        expect(body).toContain('- Study guide: run_skill with {"skill":"study","repo":"/work/demo","commit":"abc1234"}');
        expect(body).toContain('- Quiz me: run_skill with {"skill":"quiz"');
        expect(body).toContain('get_skill_brief with the same arguments');
        expect(body.trim().split('\n').at(-1)).toMatch(/^_DiffStudy · codex\/codex · \d+m?s · 1\.2k in \/ 300 out_$/);
        expect((result.structuredContent as any).provenance).toMatchObject({ provider: 'codex', model: 'codex', cached: false });

        const again = await handlersWith().callTool('explain_changes', { commit: 'abc1234' });
        expect(text(again)).toContain('_DiffStudy · codex/codex');
    });

    test('model prompts are budgeted on huge diffs', async () => {
        const huge = Array.from({ length: 50 }, (_, i) => makeDiff(`src/m${i}.ts`, Array.from({ length: 400 }, (_, j) => `const v${j} = ${j};`)));
        await handlersWith({ git: makeGit(huge) }).callTool('explain_changes', {});
        const prompt = FakeLLM.calls[0].map((m) => m.content).join('\n');
        expect(prompt.split('\n').length).toBeLessThan(4000);
        expect(prompt).toContain('Files left out of this prompt');
    });

    test('run_skill saves HTML results to the library and never returns raw HTML', async () => {
        FakeLLM.reply = () => '```html\n<!DOCTYPE html><html><body>guide</body></html>\n```';
        const handlers = handlersWith();
        const result = await handlers.callTool('run_skill', { skill: 'study', commit: 'abc1234' });
        expectConforms('run_skill', result);
        const body = text(result);
        expect(body).not.toContain('<!DOCTYPE');
        expect(body).toContain('Study guide for commit abc1234 is ready.');
        const savedPath = (result.structuredContent as any).path;
        expect(fs.readFileSync(savedPath, 'utf-8')).toContain('<body>guide</body>');
        expect(path.basename(savedPath)).toMatch(/^\d{4}-\d{2}-\d{2}-study-guide-demo-abc1234\.html$/);
        expect(JSON.parse(fs.readFileSync(`${savedPath}.json`, 'utf-8'))).toMatchObject({ skill: 'explain-diff', source: 'diffstudy', model: 'codex/codex', project: 'demo' });
        expect(result.content.some((c: any) => c.type === 'resource_link' && c.uri === `artifact://${path.basename(savedPath)}`)).toBe(true);
        expect(body.trim().split('\n').at(-1)).toMatch(/^_DiffStudy · codex\/codex/);

        const cached = await handlers.callTool('run_skill', { skill: 'study', commit: 'abc1234' });
        expect((cached.structuredContent as any).path).toBe(savedPath);
        expect(text(cached)).toContain('cached');
        expect(FakeLLM.calls).toHaveLength(1);
    });

    test('run_skill quiz returns the first question and how to continue', async () => {
        FakeLLM.reply = () => 'Question 1: what does `lock.acquire()` protect?';
        const result = await handlersWith().callTool('run_skill', { skill: 'quiz' });
        expectConforms('run_skill', result);
        expect(text(result)).toContain('Question 1');
        expect(text(result)).toContain('call ask_about_diff with skill: "quiz"');
    });

    test('run_skill rejects check and unknown skills with the accepted names', async () => {
        const check = await handlersWith().callTool('run_skill', { skill: 'check' });
        expect(text(check)).toContain('run_check');
        const unknown = await handlersWith().callTool('run_skill', { skill: 'poem' });
        expect(text(unknown)).toContain('study, diagram, quiz, security-check, state-check');
    });

    test('run_check puts the verdict first and reports progress per section', async () => {
        FakeLLM.reply = () => 'Looks fine.\nVerdict: Ready to merge — small, tested change';
        const progress: Array<[number, number, string]> = [];
        const result = await handlersWith({ git: makeGit([securityDiff, workflowDiff]) }).callTool(
            'run_check',
            {},
            { onProgress: (done, total, message) => { progress.push([done, total, message]); } },
        );
        expectConforms('run_check', result);
        const body = text(result);
        expect(body.split('\n')[0]).toBe('**Verdict:** Ready to merge — small, tested change');
        expect(body.match(/\*\*Verdict:\*\*/g)).toHaveLength(1);
        expect(body).toContain('## 🛡️ Security check');
        expect(body).toContain('## 🔄 State & workflow check');
        expect(result.structuredContent).toMatchObject({ verdict: 'Ready to merge — small, tested change' });
        expect(progress[0]).toEqual([0, 3, 'Running 3 part(s)']);
        expect(progress.slice(1).map(([done, total]) => [done, total])).toEqual([[1, 3], [2, 3], [3, 3]]);
        expect(body.trim().split('\n').at(-1)).toMatch(/^_DiffStudy · codex\/codex/);
    });

    test('ask_about_diff routes "Can this race?" to the state & workflow check', async () => {
        FakeLLM.reply = () => 'Two workers can both see pending.';
        const result = await handlersWith().callTool('ask_about_diff', { question: 'Can this race?' });
        expectConforms('ask_about_diff', result);
        expect(text(result)).toContain('Answered with State & workflow check (matched "race")');
        expect(result.structuredContent).toMatchObject({ answeredWith: 'State & workflow check', skill: 'state-check', matched: 'race' });
        expect(FakeLLM.calls[0][0].content).toContain('# Audit State Machines');
    });

    test('ask_about_diff runs the check for merge questions and answers plainly otherwise', async () => {
        FakeLLM.reply = () => 'Fine.\nVerdict: Ready to merge — ok';
        const handlers = handlersWith();
        const merge = await handlers.callTool('ask_about_diff', { question: 'Is this branch safe to merge?' });
        expectConforms('ask_about_diff', merge);
        expect(text(merge)).toContain('Answered with Check');
        expect((merge.structuredContent as any).verdict).toBe('Ready to merge — ok');

        FakeLLM.calls = [];
        FakeLLM.reply = () => 'It locks before running.';
        const plain = await handlers.callTool('ask_about_diff', { question: 'Is this safe?', route: false });
        expectConforms('ask_about_diff', plain);
        expect(text(plain)).not.toContain('Answered with');
        expect(text(plain)).toContain('It locks before running.');
        expect((plain.structuredContent as any).answeredWith).toBe('Plain answer');
    });

    test('ask_about_diff continues a quiz with history', async () => {
        FakeLLM.reply = () => 'Right. Next question: why release in finally?';
        const result = await handlersWith().callTool('ask_about_diff', {
            question: 'It prevents two runs at once',
            skill: 'quiz',
            history: [{ role: 'assistant', content: 'What does the lock protect?' }, { role: 'bogus', content: 'x' }],
        });
        expectConforms('ask_about_diff', result);
        expect(text(result)).toContain('Answered with Quiz me (asked for quiz)');
        const messages = FakeLLM.calls[0];
        expect(messages.at(-2)).toEqual({ role: 'assistant', content: 'What does the lock protect?' });
        expect(messages.at(-1)).toEqual({ role: 'user', content: 'It prevents two runs at once' });
        expect(messages.some((m) => m.content === 'x')).toBe(false);
    });
});

describe('SDK server (in-memory client)', () => {
    async function connect(overrides: MCPDependencies = {}) {
        const server = createMCPServer(handlersWith(overrides));
        const client = new Client({ name: 'test', version: '1.0.0' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
        return client;
    }

    test('run_check sends progress notifications and passes client-side output validation', async () => {
        FakeLLM.reply = () => 'Fine.\nVerdict: Merge after small fixes — add a test';
        const client = await connect({ git: makeGit([securityDiff, workflowDiff]) });
        await client.listTools();
        const progress: Array<{ progress: number; total?: number }> = [];
        const result: any = await client.callTool({ name: 'run_check', arguments: {} }, undefined, {
            onprogress: (p) => progress.push({ progress: p.progress, total: p.total }),
        });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent.verdict).toBe('Merge after small fixes — add a test');
        expect(progress.at(-1)).toEqual({ progress: 3, total: 3 });
        await client.close();
    });

    test('protocol errors keep their code and an unprefixed message', async () => {
        const client = await connect();
        const error: any = await client.readResource({ uri: 'artifact://missing.html' }).catch((e) => e);
        expect(error.code).toBe(-32002);
        expect(error.message).toBe('MCP error -32002: Resource not found: artifact://missing.html');
        await client.close();
    });
});

describe('resources and prompts', () => {
    test('lists diffs, skills, saved results and templates', async () => {
        const handlers = handlersWith();
        await handlers.callTool('save_artifact', { skill: 'study', content: '<!DOCTYPE html><html></html>', label: 'demo-x' });
        const { resources } = await handlers.listResources();
        const uris = resources.map((r) => r.uri);
        expect(uris).toContain('diff://local');
        expect(uris).toContain('diff://staged');
        expect(uris).toContain('skill://explain-diff');
        const artifact = resources.find((r) => r.uri.startsWith('artifact://'))!;
        expect(artifact.mimeType).toBe('text/html');

        const read = await handlers.readResource(artifact.uri);
        expect(read.contents[0].text).toBe('<!DOCTYPE html><html></html>');

        const { resourceTemplates } = await handlers.listResourceTemplates();
        expect(resourceTemplates.map((t) => t.uriTemplate)).toEqual(['skill://{id}/references/{name}', 'artifact://{name}']);
    });

    test('reads budgeted diffs and skill files', async () => {
        const handlers = handlersWith();
        const local = await handlers.readResource('diff://local');
        expect(local.contents[0].text).toContain('# Local changes');
        const skill = await handlers.readResource('skill://visualize-diff');
        expect(skill.contents[0].text).toContain('Play out scenarios');
        const legacy = await handlers.readResource('skill://anatomy');
        expect(legacy.contents[0].text).toContain('Play out scenarios');
        const reference = await handlers.readResource('skill://audit-state-machines/references/tla-and-state-machine-patterns.md');
        expect(reference.contents[0].text.length).toBeGreaterThan(100);
    });

    test('unknown resources are -32002', async () => {
        const handlers = handlersWith();
        for (const uri of ['diff://unknown', 'skill://nope', 'skill://visualize-diff/references/nope.md', 'artifact://missing.html']) {
            const error = await handlers.readResource(uri).catch((e) => e);
            expect(error).toBeInstanceOf(ProtocolError);
            expect(error.code).toBe(-32002);
        }
    });

    test('prompts are the skill commands plus check, titled by label', async () => {
        const handlers = handlersWith();
        const { prompts } = await handlers.listPrompts();
        expect(prompts.map((p) => p.name)).toEqual(['study', 'diagram', 'quiz', 'security-check', 'state-check', 'check']);
        const diagram = prompts.find((p) => p.name === 'diagram')!;
        expect(diagram.title).toBe('Visual diagram');
        expect(diagram.arguments.map((a) => a.name)).toEqual(expect.arrayContaining(['commit', 'base', 'project', 'focus', 'theme']));

        const brief = await handlers.getPrompt('security-check', { commit: 'abc1234' });
        expect(brief.messages[0].content.text).toContain('# DiffStudy brief: Security check');
        expect(brief.messages[0].content.text).toContain('save_artifact');

        const unknown = await handlers.getPrompt('explain-diff').catch((e) => e);
        expect(unknown).toBeInstanceOf(ProtocolError);
        expect(unknown.code).toBe(-32602);
    });
});
