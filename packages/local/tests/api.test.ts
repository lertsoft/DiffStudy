/**
 * REST API contract (docs/specs/api.md), exercised in-process against
 * throwaway repositories with a fake model.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createAPIApp } from '../src/api/server';
import type { Config } from '@diffstudy/shared/config';
import type { ChatMessage } from '@diffstudy/shared/llm/client';
import type { HarnessSnapshot } from '@diffstudy/shared/harness/registry';

const noProvider: Config = { provider: 'openai', model: 'gpt-4o', apiKey: '', useCLI: false, providerSource: 'default' };
const withProvider: Config = { provider: 'openai', model: 'gpt-test', apiKey: 'sk-test', useCLI: false, providerSource: 'chosen' };
const harnesses = async (): Promise<HarnessSnapshot[]> => [];

const HTML_REPLY = 'Here it is.\n```html\n<!DOCTYPE html><html><body>Guide</body></html>\n```\nVerdict: Ready to merge — small change';

function fakeLLM(reply: (messages: ChatMessage[]) => string = () => HTML_REPLY) {
    const calls: ChatMessage[][] = [];
    return {
        calls,
        chat: async (messages: ChatMessage[]) => {
            calls.push(messages);
            return { content: reply(messages), usage: { inputTokens: 1200, outputTokens: 300 } };
        },
    };
}

function online(reply?: (messages: ChatMessage[]) => string) {
    const llm = fakeLLM(reply);
    return { llm, app: createAPIApp({ config: () => withProvider, llm: () => llm, harnesses }) };
}

const offline = createAPIApp({ config: () => noProvider, harnesses });

type App = ReturnType<typeof createAPIApp>;

async function get(app: App, url: string) {
    const res = await app.request(url);
    return { res, json: await res.clone().json().catch(() => null) };
}

async function post(app: App, url: string, body: unknown) {
    const res = await app.request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    return { res, json: await res.json() };
}

let root = '';
let repo = '';
let cleanRepo = '';
let firstCommit = '';
let securityCommit = '';
let bigCommit = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['DIFFSTUDY_ALLOWED_REPO_ROOTS', 'DIFFSTUDY_ARTIFACTS_DIR', 'DIFFSTUDY_SKILLS_BACKGROUND'];

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(dir: string, file: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
}

function initRepo(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    write(dir, 'README.md', '# Fixture\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'Initial commit');
    write(dir, 'src/format.ts', 'export const pad = (s: string) => s;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'Add pad helper');
}

const q = (params: Record<string, string>) => new URLSearchParams({ repo, ...params }).toString();

beforeAll(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ds-api-')));
    process.env.DIFFSTUDY_ALLOWED_REPO_ROOTS = root;
    process.env.DIFFSTUDY_ARTIFACTS_DIR = path.join(root, 'artifacts');
    process.env.DIFFSTUDY_SKILLS_BACKGROUND = 'suggest';

    repo = path.join(root, 'repo');
    initRepo(repo);
    firstCommit = git(repo, 'rev-parse', 'HEAD');

    write(repo, 'src/api/handler.ts', 'export async function handle(c) {\n    const body = await c.req.json();\n    Bun.spawn([body.cmd]);\n}\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'Run commands from requests');
    securityCommit = git(repo, 'rev-parse', 'HEAD');

    write(repo, 'src/big.ts', Array.from({ length: 3500 }, (_, i) => `export const value${i} = ${i};`).join('\n') + '\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'Add a very large module');
    bigCommit = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'branch', 'feature');
    git(repo, 'checkout', '-q', 'feature');
    write(repo, 'src/feature.ts', 'export const feature = true;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'Add feature flag');
    git(repo, 'checkout', '-q', 'main');

    write(repo, 'src/format.ts', 'export const pad = (s: string) => s.padStart(2, "0");\n');
    write(repo, 'notes/untracked.ts', 'export const fresh = 1;\n');

    cleanRepo = path.join(root, 'clean');
    initRepo(cleanRepo);
    git(cleanRepo, 'branch', 'feature');
});

afterAll(() => {
    for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
});

describe('GET /status', () => {
    test('reports the repo, provider and the notice when no provider is set up', async () => {
        const { res, json } = await get(offline, `/status?${q({})}`);
        expect(res.status).toBe(200);
        expect(json.data.version).toBeString();
        expect(json.data.repo).toBe(repo);
        expect(json.data.repoName).toBe('repo');
        expect(json.data.llm).toEqual({ available: false, provider: 'openai', model: 'gpt-4o', providerSource: 'default' });
        expect(json.data.notice.title).toBe('No AI provider is set up yet.');
        expect(json.data.skillsBackground).toBe('suggest');
    });

    test('omits the notice when a provider is available', async () => {
        const { json } = await get(online().app, `/status?${q({})}`);
        expect(json.data.llm.available).toBe(true);
        expect(json.data.llm.providerSource).toBe('chosen');
        expect(json.data.notice).toBeUndefined();
    });
});

describe('GET /harnesses', () => {
    test('lists harness snapshots', async () => {
        const { json } = await get(offline, '/harnesses');
        expect(json.success).toBe(true);
        expect(json.data.harnesses).toEqual([]);
    });
});

describe('GET /diff', () => {
    test('local changes include untracked files', async () => {
        const { res, json } = await get(offline, `/diff?${q({})}`);
        expect(res.status).toBe(200);
        expect(json.data.target).toEqual({ kind: 'local' });
        expect(json.data.scope).toBe('Local changes');
        const files = json.data.files.map((f: { newFile: string }) => f.newFile);
        expect(files).toContain('src/format.ts');
        expect(files).toContain('notes/untracked.ts');
        expect(json.data.stats.files).toBe(files.length);
        expect(json.data.stats.additions).toBeGreaterThan(0);
    });

    test('one commit carries its subject', async () => {
        const { json } = await get(offline, `/diff?${q({ commit: securityCommit })}`);
        expect(json.data.target).toEqual({ kind: 'commit', commit: securityCommit });
        expect(json.data.commitSubject).toBe('Run commands from requests');
        expect(json.data.files[0].newFile).toBe('src/api/handler.ts');
    });

    test('two commits and a branch range', async () => {
        const compare = await get(offline, `/diff?${q({ commit: firstCommit, compare: securityCommit })}`);
        expect(compare.json.data.scope).toStartWith('Commits ');
        expect(compare.json.data.commitSubject).toBeUndefined();

        const branch = await get(offline, `/diff?${q({ base: 'main', head: 'feature' })}`);
        expect(branch.json.data.target).toEqual({ kind: 'branch', base: 'main', head: 'feature', direct: false });
        expect(branch.json.data.files.map((f: { newFile: string }) => f.newFile)).toEqual(['src/feature.ts']);
    });

    test('markdown format returns text', async () => {
        const res = await offline.request(`/diff?${q({ commit: securityCommit, format: 'markdown' })}`);
        expect(res.headers.get('Content-Type')).toContain('text/markdown');
        expect(await res.text()).toContain('src/api/handler.ts');
    });

    test('the whole project has no diff', async () => {
        const { json } = await get(offline, `/diff?${q({ project: '1' })}`);
        expect(json.data.scope).toBe('Whole project');
        expect(json.data.files).toEqual([]);
    });

    test('conflicting targets are a 400 with a hint', async () => {
        const { res, json } = await get(offline, `/diff?${q({ staged: '1', commit: 'HEAD' })}`);
        expect(res.status).toBe(400);
        expect(json.success).toBe(false);
        expect(json.code).toBe('target-conflict');
        expect(json.error).toBe('Choose one target, not staged and commit.');
        expect(json.hint).toContain('project');
    });

    test('half-specified targets are a 400', async () => {
        const compare = await get(offline, `/diff?${q({ compare: 'HEAD' })}`);
        expect(compare.res.status).toBe(400);
        expect(compare.json.code).toBe('target-incomplete');

        const head = await get(offline, `/diff?${q({ head: 'feature' })}`);
        expect(head.res.status).toBe(400);
        expect(head.json.error).toBe('head needs base.');
    });

    test('an unknown commit is a one-line 404 without git stderr', async () => {
        const { res, json } = await get(offline, `/diff?${q({ commit: 'deadbeef' })}`);
        expect(res.status).toBe(404);
        expect(json.code).toBe('ref-not-found');
        expect(json.error).toBe(`Commit or branch 'deadbeef' not found in ${repo}.`);
        expect(json.error).not.toContain('\n');
        expect(json.error).not.toContain('fatal');
        expect(json.hint).toContain('History');
    });

    test('a directory that is not a repository is a 400', async () => {
        const plain = path.join(root, 'plain');
        fs.mkdirSync(plain, { recursive: true });
        const { res, json } = await get(offline, `/diff?${new URLSearchParams({ repo: plain })}`);
        expect(res.status).toBe(400);
        expect(json.code).toBe('not-a-repo');
    });

    test('a repository outside the allowed roots is a 403', async () => {
        const { res, json } = await get(offline, `/diff?${new URLSearchParams({ repo: os.tmpdir() })}`);
        expect(res.status).toBe(403);
        expect(json.code).toBe('repo-not-allowed');
    });

    test('a missing repository path is a 400', async () => {
        const { res, json } = await get(offline, `/diff?${new URLSearchParams({ repo: path.join(root, 'nope') })}`);
        expect(res.status).toBe(400);
        expect(json.code).toBe('repo-not-found');
    });
});

describe('GET /history and /branches', () => {
    test('history respects the limit', async () => {
        const { json } = await get(offline, `/history?${q({ limit: '2' })}`);
        expect(json.success).toBe(true);
        expect(json.data).toHaveLength(2);
        expect(json.data[0]).toHaveProperty('hash', bigCommit);
        expect(json.data[0]).toHaveProperty('message');
        expect(json.data[0]).toHaveProperty('author');
        expect(json.data[0]).toHaveProperty('date');
    });

    test('branches lists detailed branches and the current one', async () => {
        const { json } = await get(offline, `/branches?${q({})}`);
        expect(json.data.currentBranch).toBe('main');
        expect(json.data.branches.map((b: { name: string }) => b.name)).toEqual(['feature', 'main']);
        expect(json.data.branches[0]).toHaveProperty('kind', 'local');
    });
});

describe('POST /branches/switch', () => {
    test('without confirm it previews and changes nothing', async () => {
        const { res, json } = await post(offline, '/branches/switch', { repo, branch: 'feature' });
        expect(res.status).toBe(409);
        expect(json.success).toBe(false);
        expect(json.code).toBe('confirm-required');
        expect(json.preview.wouldStash).toBe(true);
        expect(json.preview.changedFiles).toBe(2);
        expect(json.preview.willFetch).toBe(false);
        expect(json.preview.message).toContain('stash 2 changed files');
        expect(git(repo, 'branch', '--show-current')).toBe('main');
        expect(git(repo, 'stash', 'list')).toBe('');
    });

    test('confirming without the preview token changes nothing', async () => {
        const { res, json } = await post(offline, '/branches/switch', { repo, branch: 'feature', confirm: true });
        expect(res.status).toBe(409);
        expect(json.code).toBe('preview-changed');
        expect(json.preview.token).toBeTruthy();
        expect(git(repo, 'branch', '--show-current')).toBe('main');
        expect(git(repo, 'stash', 'list')).toBe('');
    });

    test('a stale preview is refused before anything is stashed', async () => {
        const preview = await post(offline, '/branches/switch', { repo, branch: 'feature' });
        fs.writeFileSync(path.join(repo, 'late-edit.txt'), 'written after the preview\n');
        try {
            const { res, json } = await post(offline, '/branches/switch', { repo, branch: 'feature', confirm: true, expect: preview.json.preview.token });
            expect(res.status).toBe(409);
            expect(json.code).toBe('preview-changed');
            expect(json.error).toContain('nothing was switched or stashed');
            expect(json.preview.changedFiles).toBe(3);
            expect(json.preview.token).not.toBe(preview.json.preview.token);
            expect(git(repo, 'branch', '--show-current')).toBe('main');
            expect(git(repo, 'stash', 'list')).toBe('');
        } finally {
            fs.rmSync(path.join(repo, 'late-edit.txt'), { force: true });
        }
    });

    test('a content-only change invalidates a preview without changing Git status', async () => {
        const target = 'src/format.ts';
        const original = fs.readFileSync(path.join(repo, target), 'utf-8');
        const status = git(repo, 'status', '--porcelain');
        const preview = await post(offline, '/branches/switch', { repo, branch: 'feature' });
        write(repo, target, original + '// edited after preview\n');
        try {
            expect(git(repo, 'status', '--porcelain')).toBe(status);
            const { res, json } = await post(offline, '/branches/switch', { repo, branch: 'feature', confirm: true, expect: preview.json.preview.token });
            expect(res.status).toBe(409);
            expect(json.code).toBe('preview-changed');
        } finally {
            write(repo, target, original);
        }
    });

    test('confirming the current branch preserves dirty files', async () => {
        const status = git(repo, 'status', '--porcelain');
        const preview = await post(offline, '/branches/switch', { repo, branch: 'main' });
        expect(preview.json.preview.wouldStash).toBe(false);
        const { res, json } = await post(offline, '/branches/switch', { repo, branch: 'main', confirm: true, expect: preview.json.preview.token });
        expect(res.status).toBe(200);
        expect(json.data.stashCreated).toBe(false);
        expect(git(repo, 'status', '--porcelain')).toBe(status);
    });

    test('with confirm and the preview token it switches', async () => {
        const preview = await post(offline, '/branches/switch', { repo: cleanRepo, branch: 'feature' });
        const { res, json } = await post(offline, '/branches/switch', { repo: cleanRepo, branch: 'feature', confirm: true, expect: preview.json.preview.token });
        expect(res.status).toBe(200);
        expect(json.data.previousBranch).toBe('main');
        expect(json.data.currentBranch).toBe('feature');
        expect(git(cleanRepo, 'branch', '--show-current')).toBe('feature');
    });

    test('an unknown branch is a 404', async () => {
        const { res, json } = await post(offline, '/branches/switch', { repo: cleanRepo, branch: 'nope' });
        expect(res.status).toBe(404);
        expect(json.error).toContain("'nope' not found");
    });

    test('requires a branch', async () => {
        const { res } = await post(offline, '/branches/switch', { repo: cleanRepo });
        expect(res.status).toBe(400);
    });
});

describe('GET /skills', () => {
    test('lists registry entries', async () => {
        const { json } = await get(offline, '/skills');
        const study = json.data.find((s: { id: string }) => s.id === 'explain-diff');
        expect(study).toMatchObject({ label: 'Study guide', name: 'study', command: '/study', goal: 'understand', output: 'html', artifactKind: 'study-guide' });
        expect(json.data).toHaveLength(5);
    });

    test('GET /skills/:id resolves commands and labels', async () => {
        const { json } = await get(offline, '/skills/security-check');
        expect(json.data.id).toBe('security-audit');
        expect(json.data.label).toBe('Security check');
        expect(json.data.body.length).toBeGreaterThan(100);
    });

    test('suggestions carry evidence and the CLI commands for the same target', async () => {
        const { json } = await get(offline, `/skills/suggest?${q({ commit: securityCommit })}`);
        expect(json.data.mode).toBe('suggest');
        expect(json.data.llmAvailable).toBe(false);
        const security = json.data.suggestions.find((s: { skillId: string }) => s.skillId === 'security-audit');
        expect(security.label).toBe('Security check');
        expect(security.evidence.some((e: string) => e.startsWith('src/api/handler.ts:'))).toBe(true);
        expect(security.command).toBe(`diffstudy -C ${repo} security-check --commit ${securityCommit}`);
        expect(security.briefCommand).toBe(`diffstudy -C ${repo} brief security-check --commit ${securityCommit}`);
    });
});

describe('model endpoints without a provider', () => {
    const expectNoRun = (data: Record<string, unknown>) => {
        expect(data.llmAvailable).toBe(false);
        expect((data.notice as { title: string }).title).toBe('No AI provider is set up yet.');
        expect(data).not.toHaveProperty('prompt');
        expect(data).not.toHaveProperty('systemPrompt');
        expect(data).not.toHaveProperty('content');
        expect(JSON.stringify(data)).not.toContain('Please explain the following code changes');
    };

    test('explain returns the notice and a study brief', async () => {
        const { res, json } = await post(offline, '/explain', { repo, commit: securityCommit });
        expect(res.status).toBe(200);
        expectNoRun(json.data);
        expect(json.data.brief.skillId).toBe('explain-diff');
        expect(json.data.brief.title).toBe('Study guide');
        expect(json.data.brief.command).toBe(`diffstudy -C ${repo} brief study --commit ${securityCommit}`);
        expect(json.data.brief.text).toContain('# DiffStudy brief: Study guide');
        expect(json.data.notice.briefCommand).toBe(json.data.brief.command);
    });

    test('briefs are budgeted, never the whole diff', async () => {
        const { json } = await post(offline, '/explain', { repo, commit: bigCommit });
        expectNoRun(json.data);
        expect(json.data.brief.text).toContain('Files left out of this brief');
        expect(json.data.brief.text).not.toContain('value3499');
    });

    test('run returns the brief for that skill', async () => {
        const { json } = await post(offline, '/run', { repo, commit: securityCommit, skill: 'Security check', focus: 'shell use' });
        expectNoRun(json.data);
        expect(json.data.brief.skillId).toBe('security-audit');
        expect(json.data.brief.command).toBe(`diffstudy -C ${repo} brief security-check --commit ${securityCommit} --focus 'shell use'`);
    });

    test('check and review return the check brief', async () => {
        const check = await post(offline, '/check', { repo, commit: securityCommit });
        expectNoRun(check.json.data);
        expect(check.json.data.brief.skillId).toBe('check');
        expect(check.json.data.brief.command).toContain('brief check');
        expect(check.json.data.plan.run).toContain('security-audit');

        const review = await post(offline, '/review', { repo, commit: securityCommit });
        expectNoRun(review.json.data);
        expect(review.json.data.brief.skillId).toBe('check');
    });

    test('summary returns the notice without a brief', async () => {
        const { json } = await post(offline, '/summary', { repo, commit: securityCommit });
        expectNoRun(json.data);
        expect(json.data.brief).toBeUndefined();
    });

    test('a routed question says which skill matched and that it did not run', async () => {
        const { json } = await post(offline, '/ask', { repo, commit: securityCommit, question: 'Is this safe?' });
        expectNoRun(json.data);
        expect(json.data.route).toEqual({ kind: 'skill', skillId: 'security-audit', label: 'Security check', matched: 'Is this safe' });
        expect(json.data.matched).toBe('Matched Security check, not run');
        expect(json.data.notice.matched).toBe('Matched Security check, not run');
        expect(json.data.brief.skillId).toBe('security-audit');
    });

    test('a merge question routes to the check brief', async () => {
        const { json } = await post(offline, '/ask', { repo, commit: securityCommit, question: 'Is this branch safe to merge?' });
        expect(json.data.route.kind).toBe('check');
        expect(json.data.matched).toBe('Matched Check, not run');
        expect(json.data.brief.skillId).toBe('check');
    });

    test('an explicit skill is not reported as matched', async () => {
        const { json } = await post(offline, '/ask', { repo, commit: securityCommit, question: 'Go on', skill: 'quiz' });
        expect(json.data.route).toEqual({ kind: 'skill', skillId: 'socratic-tutor', label: 'Quiz me', matched: null });
        expect(json.data.matched).toBeUndefined();
        expect(json.data.brief.skillId).toBe('socratic-tutor');
    });

    test('a plain question has no route', async () => {
        const { json } = await post(offline, '/ask', { repo, commit: securityCommit, question: 'What changed?' });
        expectNoRun(json.data);
        expect(json.data.route).toBeNull();
        expect(json.data.matched).toBeUndefined();
    });

    test('a whole-project request gets a project brief', async () => {
        const { json } = await post(offline, '/run', { repo, project: true, skill: 'diagram' });
        expect(json.data.brief.skillId).toBe('visualize-diff');
        expect(json.data.brief.command).toBe(`diffstudy -C ${repo} brief diagram --project`);
        expect(json.data.brief.text).toContain('There is no diff for this brief');
    });
});

describe('model endpoints with a provider', () => {
    test('explain returns content, provenance and follow-ups, then hits the cache', async () => {
        const { app, llm } = online(() => 'It pads strings.');
        const first = await post(app, '/explain', { repo, commit: firstCommit });
        expect(first.json.data.llmAvailable).toBe(true);
        expect(first.json.data.content).toBe('It pads strings.');
        expect(first.json.data.provenance).toMatchObject({ provider: 'openai', model: 'gpt-test', cached: false, usage: { inputTokens: 1200, outputTokens: 300 } });
        expect(first.json.data.provenance.text).toStartWith('openai/gpt-test · ');
        expect(first.json.data.provenance.text).toContain('1.2k in / 300 out');
        expect(first.json.data.followUps.map((f: { id: string }) => f.id)).toEqual(['explain-diff', 'visualize-diff', 'socratic-tutor']);
        expect(first.json.data.followUps[0]).toEqual({
            id: 'explain-diff', label: 'Study guide', icon: '📖', name: 'study', summary: expect.any(String),
        });

        const second = await post(app, '/explain', { repo, commit: firstCommit });
        expect(second.json.data.provenance.cached).toBe(true);
        expect(second.json.data.provenance.text).toBe('openai/gpt-test · cached');
        expect(llm.calls).toHaveLength(1);
    });

    test('the model gets a budgeted diff', async () => {
        const { app, llm } = online(() => 'Big.');
        await post(app, '/explain', { repo, commit: bigCommit, refresh: true });
        const prompt = llm.calls[0].map((m) => m.content).join('\n');
        expect(prompt).toContain('Files left out of this prompt');
        expect(prompt).not.toContain('value3499');
    });

    test('run saves HTML results to the library once', async () => {
        const { app, llm } = online();
        const { json } = await post(app, '/run', { repo, commit: securityCommit, skill: 'study', refresh: true });
        expect(json.data).toMatchObject({ llmAvailable: true, skillId: 'explain-diff', label: 'Study guide', cached: false });
        expect(json.data.html).toContain('<body>Guide</body>');
        const artifact = json.data.artifact;
        expect(artifact.name).toMatch(/^\d{4}-\d{2}-\d{2}-study-guide-repo-[0-9a-f]{7}\.html$/);
        expect(artifact.url).toBe(`/artifacts/${artifact.name}`);
        expect(artifact.label).toBe('Study guide');
        expect(fs.existsSync(artifact.path)).toBe(true);

        const meta = JSON.parse(fs.readFileSync(`${artifact.path}.json`, 'utf-8'));
        expect(meta).toMatchObject({ skill: 'explain-diff', source: 'diffstudy', model: 'openai/gpt-test', repo, project: 'repo' });

        const again = await post(app, '/run', { repo, commit: securityCommit, skill: 'study' });
        expect(again.json.data.cached).toBe(true);
        expect(again.json.data.artifact.name).toBe(artifact.name);
        expect(llm.calls).toHaveLength(1);
    });

    test('run rejects unknown skills', async () => {
        const { json, res } = await post(online().app, '/run', { repo, commit: securityCommit, skill: 'nope' });
        expect(res.status).toBe(400);
        expect(json.code).toBe('unknown-skill');
        expect(json.error).toContain('study, diagram, quiz, security-check, state-check');
    });

    test('cached results are listed for the same diff', async () => {
        const { app } = online(() => 'No issues found.');
        await post(app, '/run', { repo, commit: securityCommit, skill: 'security-check', refresh: true });
        const { json } = await get(app, `/skills/cached?${q({ commit: securityCommit })}`);
        const security = json.data.results.find((r: { skillId: string }) => r.skillId === 'security-audit');
        expect(security).toMatchObject({ label: 'Security check', name: 'security-check', format: 'markdown' });
        // The audit was saved to the library, so it is listed by its saved file.
        expect(security.artifact.name).toMatch(/\.md$/);
        expect(fs.readFileSync(security.artifact.path, 'utf-8')).toContain('No issues found.');
    });

    test('check returns the plan, verdict, sections and provenance', async () => {
        const { app } = online((messages) => messages[1].content.includes('Please review')
            ? 'Fine.\n\nVerdict: Ready to merge — small change'
            : 'No findings.\n\nVerdict: Ready to merge — nothing risky');
        const { json } = await post(app, '/check', { repo, commit: securityCommit, refresh: true });
        expect(json.data.llmAvailable).toBe(true);
        expect(json.data.plan.run).toEqual(['security-audit']);
        expect(json.data.plan.skipped.map((s: { id: string }) => s.id)).toEqual(['audit-state-machines']);
        expect(json.data.verdict).toBe('Ready to merge — small change');
        expect(json.data.verdictLevel).toBe('ready');
        expect(json.data.sections.map((s: { id: string }) => s.id)).toEqual(['review', 'security-audit']);
        expect(json.data.provenance.text).toStartWith('openai/gpt-test');
        // The report is kept in the shared library, like the terminal's.
        expect(json.data.artifact.name).toMatch(/\.md$/);
        expect(fs.readFileSync(json.data.artifact.path, 'utf-8')).toContain('**Verdict:** Ready to merge — small change');
    });

    test('an audit that blocks or stays silent keeps check from saying ready', async () => {
        const blocking = online((messages) => messages[1].content.includes('Please review')
            ? 'Fine.\n\nVerdict: Ready to merge — small change'
            : 'Shell injection.\n\nVerdict: Needs changes — user input reaches exec');
        const blocked = await post(blocking.app, '/check', { repo, commit: securityCommit, refresh: true });
        expect(blocked.json.data.verdictLevel).toBe('needs-changes');
        expect(blocked.json.data.verdict).toBe('Needs changes — user input reaches exec (Security check)');

        const silent = online((messages) => messages[1].content.includes('Please review')
            ? 'Fine.\n\nVerdict: Ready to merge — small change'
            : 'No findings.');
        const incomplete = await post(silent.app, '/check', { repo, commit: securityCommit, refresh: true });
        expect(incomplete.json.data.verdictLevel).toBe('incomplete');
        expect(incomplete.json.data.verdict).toStartWith('Incomplete: Security check gave no verdict');
    });

    test('review returns the shared model-result shape with a verdict', async () => {
        const { app } = online(() => 'Fine.\nVerdict: Merge after small fixes — rename a variable');
        const { json } = await post(app, '/review', { repo, commit: firstCommit, refresh: true });
        expect(json.data).toMatchObject({ llmAvailable: true, skillId: 'review', label: 'Code review', verdict: 'Merge after small fixes — rename a variable' });
        expect(json.data.provenance.cached).toBe(false);
    });

    test('summary returns content', async () => {
        const { app } = online(() => 'Adds a helper.');
        const { json } = await post(app, '/summary', { repo, commit: firstCommit, refresh: true });
        expect(json.data).toMatchObject({ llmAvailable: true, content: 'Adds a helper.' });
    });

    test('ask answers plain questions and routes skill questions', async () => {
        const { app, llm } = online(() => 'Answer.');
        const plain = await post(app, '/ask', { repo, commit: firstCommit, question: 'What changed?', refresh: true });
        expect(plain.json.data).toMatchObject({ llmAvailable: true, route: null, content: 'Answer.' });

        const routed = await post(app, '/ask', { repo, commit: securityCommit, question: 'Any security issues here?', refresh: true });
        expect(routed.json.data.route).toMatchObject({ kind: 'skill', skillId: 'security-audit', label: 'Security check' });
        expect(routed.json.data.skillId).toBe('security-audit');
        expect(llm.calls).toHaveLength(2);
    });

    test('ask with route: false skips routing', async () => {
        const { app } = online(() => 'Plain.');
        const { json } = await post(app, '/ask', { repo, commit: securityCommit, question: 'Is this safe?', route: false, refresh: true });
        expect(json.data.route).toBeNull();
    });

    test('a quiz is flagged and continues with history', async () => {
        const { app, llm } = online(() => 'What does pad return?');
        const first = await post(app, '/ask', { repo, commit: firstCommit, question: 'Quiz me on this' });
        expect(first.json.data.quiz).toBe(true);
        expect(first.json.data.route.skillId).toBe('socratic-tutor');

        const history = [
            { role: 'user', content: 'Quiz me on this' },
            { role: 'assistant', content: 'What does pad return?' },
        ];
        const next = await post(app, '/ask', { repo, commit: firstCommit, question: 'The same string', skill: 'quiz', history });
        expect(next.json.data.quiz).toBe(true);
        expect(next.json.data.route).toEqual({ kind: 'skill', skillId: 'socratic-tutor', label: 'Quiz me', matched: null });
        const sent = llm.calls[1];
        expect(sent.slice(-3).map((m) => m.content)).toEqual(['Quiz me on this', 'What does pad return?', 'The same string']);
    });

    test('a merge question runs the check', async () => {
        const { app } = online(() => 'Fine.\nVerdict: Ready to merge — ok');
        const { json } = await post(app, '/ask', { repo, commit: firstCommit, question: 'Can we merge this?', refresh: true });
        expect(json.data.route.kind).toBe('check');
        expect(json.data.check.verdict).toBe('Ready to merge — ok');
        expect(json.data.content).toContain('**Verdict:** Ready to merge — ok');
    });

    describe('Check as a stream of events', () => {
        type Event = { event: string; [key: string]: unknown };

        async function stream(app: App, url: string, body: unknown) {
            const res = await app.request(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson, application/json' },
                body: JSON.stringify(body),
            });
            const text = await res.text();
            const events = res.headers.get('Content-Type')?.includes('application/x-ndjson')
                ? text.trim().split('\n').map((line) => JSON.parse(line) as Event)
                : null;
            return { res, text, events };
        }

        test('check sends its parts, then each part as it finishes, then the usual answer', async () => {
            const { app } = online((messages) => messages[1].content.includes('Please review')
                ? 'Fine.\n\nVerdict: Ready to merge — small change'
                : 'No findings.\n\nVerdict: Ready to merge — nothing risky');
            const { res, events } = await stream(app, '/check', { repo, commit: securityCommit, refresh: true });
            expect(res.headers.get('Cache-Control')).toBe('no-store');
            expect(events!.map((e) => e.event)).toEqual(['start', 'section', 'section', 'done']);

            const [start, first, second, done] = events!;
            expect(start.parts).toEqual([
                { id: 'review', label: 'Code review', icon: '📋' },
                { id: 'security-audit', label: 'Security check', icon: '🛡️' },
            ]);
            expect((start.plan as { run: string[] }).run).toEqual(['security-audit']);
            expect([first.done, second.done, second.total]).toEqual([1, 2, 2]);
            const streamed = [first.section, second.section].map((s) => (s as { id: string }).id).sort();
            expect(streamed).toEqual(['review', 'security-audit']);

            // The last line is the same envelope a plain request gets.
            const data = done.data as { verdict: string; sections: Array<{ id: string }>; artifact: { name: string } };
            expect(done.success).toBe(true);
            expect(data.verdict).toBe('Ready to merge — small change');
            expect(data.sections.map((s) => s.id)).toEqual(['review', 'security-audit']);
            expect(data.artifact.name).toMatch(/\.md$/);
        });

        test('a merge question streams the check, with its route', async () => {
            const { app } = online(() => 'Fine.\nVerdict: Ready to merge — ok');
            const { events } = await stream(app, '/ask', { repo, commit: firstCommit, question: 'Can we merge this?', refresh: true });
            expect(events![0]).toMatchObject({ event: 'start', route: { kind: 'check' } });
            const done = events![events!.length - 1];
            expect(done).toMatchObject({ event: 'done', success: true, data: { route: { kind: 'check' }, check: { verdict: 'Ready to merge — ok' } } });
        });

        test('errors, missing providers and other answers stay plain JSON', async () => {
            const bad = await stream(online().app, '/check', { repo, commit: 'deadbeef' });
            expect(bad.events).toBeNull();
            expect(bad.res.status).toBe(404);

            const unavailable = await stream(offline, '/check', { repo, commit: securityCommit });
            expect(unavailable.events).toBeNull();
            expect(JSON.parse(unavailable.text).data.llmAvailable).toBe(false);

            const question = await stream(online(() => 'It adds a helper.').app, '/ask', { repo, commit: firstCommit, question: 'What changed?', refresh: true });
            expect(question.events).toBeNull();
            expect(JSON.parse(question.text).data.content).toBe('It adds a helper.');
        });
    });

    test('an empty diff is a 400 with a hint', async () => {
        const { res, json } = await post(online().app, '/explain', { repo: cleanRepo, staged: true });
        expect(res.status).toBe(400);
        expect(json.code).toBe('empty-diff');
        expect(json.error).toBe('No changes in staged changes.');
        expect(json.hint).toBeString();
    });

    test('a whole project cannot run on DiffStudy\'s model', async () => {
        const { res, json } = await post(online().app, '/explain', { repo, project: true });
        expect(res.status).toBe(400);
        expect(json.code).toBe('project-needs-agent');
    });

    test('target conflicts and bad refs fail the same way as GET', async () => {
        const conflict = await post(online().app, '/run', { repo, skill: 'study', staged: true, base: 'main' });
        expect(conflict.res.status).toBe(400);
        expect(conflict.json.hint).toBeString();

        const bad = await post(online().app, '/check', { repo, commit: 'deadbeef' });
        expect(bad.res.status).toBe(404);
        expect(bad.json.error).not.toContain('\n');
    });
});

describe('POST /brief', () => {
    test('returns a brief and the CLI command without calling a model', async () => {
        const { json } = await post(online().app, '/brief', { repo, base: 'main', head: 'feature', skill: 'state-check' });
        expect(json.data.skillId).toBe('audit-state-machines');
        expect(json.data.command).toBe(`diffstudy -C ${repo} brief state-check --base main --head feature`);
        expect(json.data.text).toContain('src/feature.ts');
    });

    test('check needs a diff', async () => {
        const { res } = await post(offline, '/brief', { repo, project: true, skill: 'check' });
        expect(res.status).toBe(400);
    });
});

describe('Library', () => {
    let name = '';

    beforeAll(async () => {
        const { app } = online();
        const { json } = await post(app, '/run', { repo, commit: firstCommit, skill: 'diagram', refresh: true });
        name = json.data.artifact.name;
        fs.writeFileSync(path.join(root, 'outside.html'), '<html>secret</html>');
        fs.symlinkSync(path.join(root, 'outside.html'), path.join(root, 'artifacts', '2026-01-01-diagram-link.html'));
    });

    test('GET /artifacts lists saved results with urls and filters', async () => {
        const { json } = await get(offline, '/artifacts?limit=0');
        const entry = json.data.find((e: { name: string }) => e.name === name);
        expect(entry).toMatchObject({ kind: 'diagram', skillId: 'visualize-diff', label: 'Visual diagram', project: 'repo', source: 'diffstudy', format: 'html' });
        expect(entry.url).toBe(`/artifacts/${name}`);
        expect(typeof entry.modifiedAt).toBe('string');

        const filtered = await get(offline, '/artifacts?skill=study&limit=0');
        expect(filtered.json.data.every((e: { kind: string }) => e.kind === 'study-guide')).toBe(true);

        const limited = await get(offline, '/artifacts?limit=1');
        expect(limited.json.data).toHaveLength(1);
    });

    test('GET /artifacts/:name serves HTML in a sandbox', async () => {
        const res = await offline.request(`/artifacts/${encodeURIComponent(name)}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toContain('text/html');
        const csp = res.headers.get('Content-Security-Policy') ?? '';
        expect(csp).toContain('sandbox allow-scripts');
        expect(csp).not.toContain('allow-same-origin');
        expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
        expect(await res.text()).toContain('<body>Guide</body>');
    });

    test('GET /artifacts/:name/meta returns metadata', async () => {
        const { json } = await get(offline, `/artifacts/${encodeURIComponent(name)}/meta`);
        expect(json.data.name).toBe(name);
        expect(json.data.metadata).toMatchObject({ skill: 'visualize-diff', source: 'diffstudy', model: 'openai/gpt-test' });
    });

    test('names cannot leave the library', async () => {
        for (const bad of ['..%2F..%2Fetc%2Fpasswd', '..%2Foutside.html', '%2E%2E%2Foutside.html', 'notes.txt', '.hidden.html']) {
            const res = await offline.request(`/artifacts/${bad}`);
            expect(res.status).toBe(400);
            expect(await res.text()).not.toContain('secret');
        }
        expect((await offline.request('/artifacts/2026-01-01-missing.html')).status).toBe(404);
        const link = await offline.request('/artifacts/2026-01-01-diagram-link.html');
        expect(link.status).toBe(403);
        expect(await link.text()).not.toContain('secret');
    });
});

describe('Static files', () => {
    test('serves the web UI and its assets', async () => {
        const html = await offline.request('/');
        expect(html.headers.get('Content-Type')).toContain('text/html');
        expect(await html.text()).toContain('DiffStudy');

        expect((await offline.request('/styles.css')).headers.get('Content-Type')).toContain('text/css');
        expect((await offline.request('/app.js')).headers.get('Content-Type')).toContain('javascript');
        expect((await offline.request('/guide')).headers.get('Content-Type')).toContain('text/html');
    });

    test('unknown paths and traversal are rejected', async () => {
        expect((await offline.request('/nope.js')).status).toBe(404);
        const traversal = await offline.request('/%2e%2e/package.json');
        expect([400, 403, 404]).toContain(traversal.status);
        expect(await traversal.text()).not.toContain('"diffstudy"');
        expect((await offline.request('/diff/local')).status).toBe(404);
    });
});


describe('model and repository cache boundaries', () => {
    test('Check and Review share results only for the same model settings', async () => {
        let config: Config = { ...withProvider, provider: 'codex', model: 'test-model-one', effort: 'high' };
        let calls = 0;
        const app = createAPIApp({ harnesses, config: () => config, llm: (cfg) => ({
            chat: async () => {
                calls += 1;
                return { content: `${cfg.model}/${cfg.effort}\nVerdict: Ready to merge` };
            },
        }) });
        const input = { repo, commit: firstCommit };
        await post(app, '/check', input);
        const { json: before } = await post(app, '/review', input);
        expect(before.data.cached).toBe(true);
        expect(calls).toBe(1);

        config = { ...config, model: 'test-model-two' };
        const { json: next } = await post(app, '/review', input);
        expect(next.data).toMatchObject({ cached: false, provenance: { model: 'test-model-two' } });
        expect(next.data.content).toContain('test-model-two/high');

        config = { ...config, effort: 'ultra' };
        const { json: deep } = await post(app, '/review', input);
        expect(deep.data.cached).toBe(false);
        expect(deep.data.content).toContain('test-model-two/ultra');
        expect(calls).toBe(3);
    });

    test('identical diffs get separate Library entries in separate repositories', async () => {
        const copies = ['artifact-first', 'artifact-second'].map((name) => path.join(root, name));
        for (const dir of copies) {
            initRepo(dir);
            write(dir, 'src/format.ts', 'export const pad = (s: string) => s.trim();\n');
        }
        const { app } = online(() => 'A shared answer');
        const first = await post(app, '/run', { repo: copies[0], skill: 'security-audit' });
        const second = await post(app, '/run', { repo: copies[1], skill: 'security-audit' });
        expect(first.json.data.artifact.name).toContain('artifact-first');
        expect(second.json.data.artifact.name).toContain('artifact-second');
        const cached = await get(app, `/skills/cached?repo=${encodeURIComponent(copies[1])}`);
        expect(cached.json.data.results[0].artifact.name).toBe(second.json.data.artifact.name);
    });
});
