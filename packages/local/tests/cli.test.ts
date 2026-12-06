/**
 * Tests for the one-shot CLI, run as a subprocess against a throwaway fixture repository.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readArtifactMetadata } from '@diffstudy/shared/skills/artifacts';

const CLI = path.resolve(import.meta.dir, '../src/cli/index.tsx');
const EXIT_NOT_CONFIGURED = 78;

let root: string;
let repo: string;
let home: string;

function git(...args: string[]) {
    const proc = Bun.spawnSync(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
}

function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
}

beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-cli-')));
    repo = path.join(root, 'fixture');
    home = path.join(root, 'home');
    fs.mkdirSync(repo);
    fs.mkdirSync(home);
    git('init', '-q', '-b', 'main');
    write('src/cache.ts', 'export function cacheKey(id: string) {\n    return id;\n}\n');
    git('add', '.');
    git('commit', '-q', '-m', 'Add the cache');
    git('checkout', '-q', '-b', 'feature');
    write('src/server.ts', [
        "import { exec } from 'child_process';",
        "app.use(cors({ origin: '*' }));",
        "app.post('/run', (req, res) => exec(req.body.cmd));",
        '',
    ].join('\n'));
    write('src/cache.ts', 'export function cacheKey(id: string) {\n    return `v2:${id}`;\n}\n');
    git('add', '.');
    git('commit', '-q', '-m', 'Version cache keys and add a run endpoint');
});

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

async function runCLI(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
    const proc = Bun.spawn(['bun', 'run', CLI, ...args], {
        cwd: options.cwd ?? repo,
        env: {
            ...process.env,
            HOME: home,
            DIFFSTUDY_REPO: '',
            DIFFSTUDY_LLM_PROVIDER: 'openai',
            OPENAI_API_KEY: '',
            ANTHROPIC_API_KEY: '',
            GOOGLE_AI_API_KEY: '',
            ...options.env,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, exitCode };
}

function expectOneLineError(result: { stdout: string; stderr: string; exitCode: number }, message: string) {
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain('    at ');
    expect(result.stderr.trim().split('\n').length).toBeLessThanOrEqual(2);
}

describe('help and command names', () => {
    test('groups the commands and shows target flags and examples', async () => {
        const { stdout, exitCode } = await runCLI(['--help']);
        expect(exitCode).toBe(0);
        for (const heading of ['View:', 'Understand:', 'Check:', 'Library:', 'AI apps:', 'Setup:', 'Targets', 'Examples:']) {
            expect(stdout).toContain(heading);
        }
        for (const name of ['view', 'explain', 'study', 'diagram', 'quiz', 'ask', 'summary', 'check', 'review', 'security-check', 'state-check',
            'library', 'save', 'brief', 'suggest', 'skills', 'serve', 'history', 'export', 'web', 'config', 'update', 'harness']) {
            expect(stdout).toMatch(new RegExp(`^  ${name} `, 'm'));
        }
        expect(stdout).not.toContain('Other:');
    });

    test('help <command> shows that command\'s help, and help is listed under Setup', async () => {
        const check = await runCLI(['help', 'check']);
        expect(check.exitCode).toBe(0);
        expect(check.stdout).toStartWith('Usage: diffstudy check [options]');

        const install = await runCLI(['harness', 'help', 'install']);
        expect(install.exitCode).toBe(0);
        expect(install.stdout).toStartWith('Usage: diffstudy harness install [options]');

        const root = await runCLI(['--help']);
        expect(root.stdout).toMatch(/^Setup:\n(?:  .*\n)*  help \[command\] +display help for command$/m);
    });

    test('parse errors point at the command\'s help, and extra words are refused', async () => {
        const option = await runCLI(['explain', '--stagd']);
        expect(option.exitCode).toBe(1);
        expect(option.stderr).toBe("error: unknown option '--stagd'\n(Did you mean --staged?)\nSee the options: diffstudy explain --help\n");

        const extra = await runCLI(['history', 'extra']);
        expect(extra.exitCode).toBe(1);
        expect(extra.stdout).toBe('');
        expect(extra.stderr).toBe("error: too many arguments for 'history'. Expected 0 arguments but got 1.\nSee the options: diffstudy history --help\n");

        const question = await runCLI(['ask', 'is', 'this', 'safe?', '--print-prompt']);
        expect(question.stderr).not.toContain('too many arguments');
    });

    test('NO_COLOR turns color off, even with FORCE_COLOR (as in the Go build)', async () => {
        const colored = await runCLI(['history', 'extra'], { env: { FORCE_COLOR: '1', NO_COLOR: '' } });
        expect(colored.stderr).toContain('\x1b[');
        const plain = await runCLI(['history', 'extra'], { env: { FORCE_COLOR: '1', NO_COLOR: '1' } });
        expect(plain.stderr).not.toContain('\x1b[');
    });

    test('--version prints the version', async () => {
        const { stdout, exitCode } = await runCLI(['--version']);
        expect(exitCode).toBe(0);
        expect(stdout).toMatch(/\d+\.\d+\.\d+/);
    });

    test.each([
        ['local', 'diffstudy view'],
        ['commit', 'diffstudy view --commit <sha>'],
        ['branch', 'diffstudy view --base <ref>'],
        ['anatomy', 'diffstudy diagram'],
        ['tutor', 'diffstudy quiz'],
        ['security-audit', 'diffstudy security-check'],
        ['audit-state-machines', 'diffstudy state-check'],
        ['artifacts', 'diffstudy library'],
    ])('the old command %s is gone and names its replacement', async (old, replacement) => {
        const result = await runCLI([old]);
        expectOneLineError(result, `Unknown command '${old}'. Use \`${replacement}\` instead.`);
    });

    test('an unknown word is an error with a suggestion, never the dashboard', async () => {
        const typo = await runCLI(['explian']);
        expectOneLineError(typo, "Unknown command 'explian'.");
        expect(typo.stderr).toContain('Did you mean `diffstudy explain`?');

        const question = await runCLI(['is', 'this', 'safe?']);
        expectOneLineError(question, "Unknown command 'is'.");
        expect(question.stderr).toContain("diffstudy ask 'is this safe?'");

        const other = await runCLI(['zzz']);
        expectOneLineError(other, 'See every command: diffstudy --help');
    });

    test('bare diffstudy and view explain that they need a terminal', async () => {
        const bare = await runCLI([]);
        expect(bare.exitCode).toBe(1);
        expect(bare.stderr).toContain('needs a terminal');
        expect(bare.stderr).not.toContain('Raw mode');

        const view = await runCLI(['view', '--staged']);
        expect(view.exitCode).toBe(1);
        expect(view.stderr).toContain('diffstudy export --format terminal --staged');
    });

    test('config without --status needs a terminal; --status works without one', async () => {
        const wizard = await runCLI(['config']);
        expect(wizard.exitCode).toBe(1);
        expect(wizard.stderr).toContain('diffstudy config --status');
        expect(wizard.stderr).not.toContain('Raw mode');

        const status = await runCLI(['config', '--status', '--json']);
        expect(status.exitCode).toBe(0);
        expect(JSON.parse(status.stdout)).toMatchObject({ provider: 'openai', llmAvailable: false });
    });
});

describe('targets and errors', () => {
    test.each([
        [['explain', '--staged', '--commit', 'HEAD'], 'Choose one target'],
        [['export', '--commit', 'HEAD', '--base', 'main'], 'Choose one target'],
        [['suggest', '--compare', 'HEAD'], '--compare needs --commit'],
        [['brief', 'study', '--head', 'feature'], '--head needs --base'],
        [['check', '--direct'], '--direct needs --base'],
    ])('%j is rejected', async (args, message) => {
        expectOneLineError(await runCLI(args), message);
    });

    test('--project is only for brief', async () => {
        const result = await runCLI(['explain', '--project']);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("unknown option '--project'");
    });

    test('a bad sha is one line with a next step', async () => {
        const result = await runCLI(['export', '--commit', 'deadbeef']);
        expectOneLineError(result, `Commit or branch 'deadbeef' not found in ${repo}.`);
        expect(result.stderr).toContain('diffstudy history');
    });

    test('a clean tree is an empty-diff error that suggests other targets', async () => {
        const result = await runCLI(['explain']);
        expectOneLineError(result, 'No changes in local changes.');
        expect(result.stderr).toContain('--commit HEAD');
    });

    test('a missing or non-git --repo is one line, checked up front', async () => {
        const missing = await runCLI(['-C', path.join(root, 'nope'), 'history']);
        expectOneLineError(missing, path.join(root, 'nope'));

        const notGit = await runCLI(['-C', home, 'history']);
        expectOneLineError(notGit, `${home} is not a git repository.`);

        const env = await runCLI(['history'], { env: { DIFFSTUDY_REPO: path.join(root, 'nope') } });
        expectOneLineError(env, path.join(root, 'nope'));
    });

    test('commands that need no repository work outside one', async () => {
        for (const args of [['skills'], ['library'], ['-C', path.join(root, 'nope'), 'library']]) {
            const result = await runCLI(args, { cwd: home });
            expect(result.exitCode).toBe(0);
        }
    });
});

describe('diff commands', () => {
    test('history lists commits, honors -n, and prints JSON', async () => {
        const one = await runCLI(['history', '-n', '1']);
        expect(one.exitCode).toBe(0);
        expect(one.stdout.trim().split('\n')).toHaveLength(1);
        expect(one.stdout).toContain('Version cache keys');

        const json = JSON.parse((await runCLI(['history', '--json'])).stdout);
        expect(json).toHaveLength(2);

        expect((await runCLI(['history', '-n', '0'])).exitCode).toBe(1);
    });

    test('export prints each format for any target and validates --format', async () => {
        const markdown = await runCLI(['export', '--commit', 'HEAD']);
        expect(markdown.exitCode).toBe(0);
        expect(markdown.stdout).toContain('src/server.ts');

        const json = JSON.parse((await runCLI(['export', '--format', 'json', '--base', 'main'])).stdout);
        expect(json.files.length).toBe(2);
        expect(json).toHaveProperty('summary');

        const bad = await runCLI(['export', '--format', 'xml']);
        expect(bad.exitCode).toBe(1);
        expect(bad.stderr).toContain('Allowed choices are markdown, json, terminal');
    });

    test('bare serve prints usage and exits non-zero', async () => {
        const { stderr, exitCode } = await runCLI(['serve']);
        expect(exitCode).toBe(1);
        expect(stderr).toContain('--mcp');
        expect(stderr).toContain('--api');
    });

    test.each([['--api'], ['--mcp-http']])('serve %s rejects a non-numeric port', async (flag) => {
        const { stderr, exitCode } = await runCLI(['serve', flag, '--port', 'abc']);
        expect(exitCode).toBe(1);
        expect(stderr).toContain('Invalid port');
    });

    test('web rejects an out-of-range port', async () => {
        const { stderr, exitCode } = await runCLI(['web', '--port', '99999']);
        expect(exitCode).toBe(1);
        expect(stderr).toContain('Invalid port');
    });
});

describe('model commands without a provider', () => {
    test.each([
        [['explain', '--commit', 'HEAD'], 'diffstudy brief study --commit HEAD'],
        [['study', '--base', 'main'], 'diffstudy brief study --base main'],
        [['diagram', '--commit', 'HEAD'], 'diffstudy brief diagram --commit HEAD'],
        [['quiz', '--commit', 'HEAD'], 'diffstudy brief quiz --commit HEAD'],
        [['check', '--base', 'main'], 'diffstudy brief check --base main'],
        [['security-check', '--commit', 'HEAD'], 'diffstudy brief security-check --commit HEAD'],
        [['review', '--commit', 'HEAD'], 'diffstudy brief check --commit HEAD'],
    ])('%j exits 78 with the notice on stderr and nothing on stdout', async (args, fallback) => {
        const { stdout, stderr, exitCode } = await runCLI(args);
        expect(exitCode).toBe(EXIT_NOT_CONFIGURED);
        expect(stdout).toBe('');
        expect(stderr).toContain('No AI provider is set up yet.');
        expect(stderr).toMatch(/(Set one up|Use one of them): diffstudy config/);
        expect(stderr).toContain(`Or let your AI app do it: ${fallback}`);
    });

    test('ask routes the question and says the match was not run', async () => {
        const security = await runCLI(['ask', 'is this secure?', '--commit', 'HEAD']);
        expect(security.exitCode).toBe(EXIT_NOT_CONFIGURED);
        expect(security.stderr).toContain('Matched Security check, not run.');
        expect(security.stderr).toContain("diffstudy brief security-check --commit HEAD --focus 'is this secure?'");
        expect(security.stderr).not.toContain('Answered with');

        const check = await runCLI(['ask', 'is this safe to merge?', '--base', 'main']);
        expect(check.stderr).toContain('Matched Check, not run.');
        expect(check.stderr).toContain('diffstudy brief check --base main');
    });

    test('the fallback carries -C when the repository was passed', async () => {
        const { stderr } = await runCLI(['-C', repo, 'explain', '--commit', 'HEAD'], { cwd: home });
        expect(stderr).toContain(`diffstudy -C ${repo} brief study --commit HEAD`);
    });

    test('--print-prompt prints the prompt to stdout and exits 0', async () => {
        const explain = await runCLI(['explain', '--commit', 'HEAD', '--print-prompt']);
        expect(explain.exitCode).toBe(0);
        expect(explain.stderr).toBe('');
        expect(explain.stdout).toContain('return `v2:${id}`;');

        const study = await runCLI(['study', '--commit', 'HEAD', '--print-prompt']);
        expect(study.exitCode).toBe(0);
        expect(study.stdout).toContain('src/server.ts');

        const check = await runCLI(['check', '--base', 'main', '--print-prompt']);
        expect(check.exitCode).toBe(0);
        expect(check.stdout).toContain('# Code review');
        expect(check.stdout).toContain('# Security check');
    });
});

describe('model commands with a provider (fake OpenAI-compatible server)', () => {
    let server: ReturnType<typeof Bun.serve>;
    const prompts: string[] = [];
    const html = '<!DOCTYPE html><html><body>guide</body></html>';

    function reply(prompt: string): string {
        if (/skill "(explain-diff|visualize-diff)"/.test(prompt) && !prompt.includes('format: markdown')) return `Here it is:\n\`\`\`html\n${html}\n\`\`\``;
        if (prompt.includes('skill "socratic-tutor"')) return 'Question 1: what does cacheKey return now?';
        if (prompt.includes('Verdict: Ready to merge')) return 'The run endpoint executes user input.\n\nVerdict: Needs changes before merge, the run endpoint executes user input.';
        return 'It versions the cache keys.';
    }

    beforeAll(() => {
        server = Bun.serve({
            port: 0,
            async fetch(request) {
                const body = await request.json() as { messages: Array<{ content: string }> };
                const prompt = body.messages.map((message) => message.content).join('\n');
                prompts.push(prompt);
                return Response.json({
                    id: 'fake',
                    object: 'chat.completion',
                    created: 0,
                    model: 'fake-model',
                    choices: [{ index: 0, message: { role: 'assistant', content: reply(prompt) }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
                });
            },
        });
    });

    afterAll(async () => {
        await server.stop(true);
    });

    const withModel = (args: string[], home = 'model-home') => runCLI(args, {
        env: {
            DIFFSTUDY_LLM_PROVIDER: 'ollama',
            DIFFSTUDY_MODEL: 'fake-model',
            DIFFSTUDY_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
            DIFFSTUDY_HOME: path.join(root, home),
        },
    });

    test('explain prints the answer, the provenance footer, and Go-deeper hints with the same target', async () => {
        const { stdout, stderr, exitCode } = await withModel(['explain', '--base', 'main']);
        expect(exitCode).toBe(0);
        expect(stdout.trim()).toBe('It versions the cache keys.');
        expect(stderr).toMatch(/ollama\/fake-model · /);
        expect(stderr).toContain('Go deeper: diffstudy study --base main');
        expect(stderr).toContain('diffstudy quiz --base main');
    });

    test('study saves the HTML to the library with metadata', async () => {
        const { stdout, exitCode } = await withModel(['study', '--commit', 'HEAD'], 'study-home');
        expect(exitCode).toBe(0);
        const saved = /^Saved to library: (.+\.html)$/m.exec(stdout)![1];
        expect(stdout).toContain('Open it: diffstudy library --open latest');
        expect(fs.readFileSync(saved, 'utf-8')).toBe(html);
        expect(readArtifactMetadata(saved)).toMatchObject({ skill: 'explain-diff', project: 'fixture', model: 'ollama/fake-model' });

        const library = await runCLI(['library', '--json'], { env: { DIFFSTUDY_HOME: path.join(root, 'study-home') } });
        expect(JSON.parse(library.stdout)[0].path).toBe(saved);
    });

    test('check prints the verdict first and a line per section on stderr', async () => {
        const { stdout, stderr, exitCode } = await withModel(['check', '--base', 'main']);
        expect(exitCode).toBe(0);
        expect(stdout.startsWith('**Verdict:** Needs changes before merge')).toBe(true);
        expect(stderr).toMatch(/✓ Code review/);
        expect(stderr).toMatch(/✓ Security check/);

        const json = JSON.parse((await withModel(['check', '--base', 'main', '--json'])).stdout);
        expect(json.verdict).toContain('Needs changes before merge');
        expect(json.sections.map((section: { label: string }) => section.label)).toContain('Code review');
    });

    test('markdown reports are saved only with --save', async () => {
        const plain = await withModel(['review', '--commit', 'HEAD'], 'review-home');
        expect(plain.stdout).not.toContain('Saved to library');

        const saved = await withModel(['review', '--commit', 'HEAD', '--save'], 'review-home');
        expect(saved.exitCode).toBe(0);
        expect(saved.stderr).toMatch(/Saved to library: .+\.md/);
    });

    test('quiz without a terminal runs one turn and says so', async () => {
        const { stdout, stderr, exitCode } = await withModel(['quiz', '--commit', 'HEAD']);
        expect(exitCode).toBe(0);
        expect(stdout).toContain('Question 1');
        expect(stderr).toContain('Ran one turn');
        expect(stderr).toContain('diffstudy quiz --commit HEAD');
    });

    test('ask runs the matched skill and says which one', async () => {
        const { stdout, stderr, exitCode } = await withModel(['ask', 'draw how this works', '--commit', 'HEAD']);
        expect(exitCode).toBe(0);
        expect(stderr).toMatch(/↳ Answered with Visual diagram \(matched ".+"\)/);
        expect(stdout).toMatch(/Saved to library: .+-diagram-.+\.html/);
    });
});

describe('check when every part fails', () => {
    let server: ReturnType<typeof Bun.serve>;

    beforeAll(() => {
        // 400 is not retried by the SDK, so the test stays fast.
        server = Bun.serve({ port: 0, fetch: () => Response.json({ error: { message: 'Model not loaded' } }, { status: 400 }) });
    });

    afterAll(async () => {
        await server.stop(true);
    });

    test('is not saved to the library, says so, and exits 1', async () => {
        const home = path.join(root, 'failed-check-home');
        const { stderr, exitCode } = await runCLI(['check', '--base', 'main', '--save'], {
            env: {
                DIFFSTUDY_LLM_PROVIDER: 'ollama',
                DIFFSTUDY_MODEL: 'fake-model',
                DIFFSTUDY_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
                DIFFSTUDY_HOME: home,
            },
        });
        expect(exitCode).toBe(1);
        expect(stderr).toContain('Not saved: every part of the check failed.');
        expect(stderr).not.toContain('Saved to library');
        const library = await runCLI(['library', '--json'], { env: { DIFFSTUDY_HOME: home } });
        expect(JSON.parse(library.stdout)).toEqual([]);
    });
});

describe('brief', () => {
    test('writes the brief to a file by default and prints a short summary', async () => {
        const { stdout, exitCode } = await runCLI(['brief', 'diagram', '--commit', 'HEAD']);
        expect(exitCode).toBe(0);
        expect(stdout).toContain('DiffStudy brief: Visual diagram (visualize-diff)');
        expect(stdout).toContain('diffstudy brief diagram --commit HEAD --stdout');
        expect(stdout).not.toContain('## Skill instructions');

        const briefPath = /^Brief: (.+\.brief\.md) \(/m.exec(stdout)![1];
        expect(briefPath.startsWith(path.join(process.env.DIFFSTUDY_HOME!, 'briefs'))).toBe(true);
        const brief = fs.readFileSync(briefPath, 'utf-8');
        expect(brief).toContain('## Deliver');
        expect(brief).toContain('Commit message: Version cache keys and add a run endpoint');
        expect(stdout).toMatch(/^Save to: .+-diagram-fixture-[0-9a-f]{7}\.html$/m);
    });

    test('--stdout prints the whole brief; check briefs ask for a verdict', async () => {
        const { stdout, exitCode } = await runCLI(['brief', 'check', '--base', 'main', '--stdout']);
        expect(exitCode).toBe(0);
        expect(stdout).toContain('# DiffStudy brief: Check (pre-merge)');
        expect(stdout).toContain('Verdict: Ready to merge');
        expect(stdout).toContain('src/server.ts');
    });

    test('accepts ids and labels, takes --project, and rejects unknown skills and empty diffs', async () => {
        expect((await runCLI(['brief', 'security-audit', '--commit', 'HEAD', '--stdout'])).stdout).toContain('Security check');

        const project = await runCLI(['brief', 'Visual diagram', '--project', '--focus', 'caching']);
        expect(project.exitCode).toBe(0);
        expect(project.stdout).toContain('Subject: Project fixture');

        expectOneLineError(await runCLI(['brief', 'poem']), "Unknown skill 'poem'.");
        expectOneLineError(await runCLI(['brief', 'study']), 'No changes in local changes.');
    });
});

describe('suggest and skills', () => {
    test('suggest rebuilds Run and brief commands from the real target', async () => {
        const { stdout, exitCode } = await runCLI(['suggest', '--base', 'main']);
        expect(exitCode).toBe(0);
        expect(stdout).toContain('Security check');
        expect(stdout).toContain('Run: diffstudy security-check --base main');
        expect(stdout).toContain('For your AI app: diffstudy brief security-check --base main');
    });

    test('suggest keeps -C and prints JSON', async () => {
        const { stdout } = await runCLI(['-C', repo, 'suggest', '--commit', 'HEAD', '--json'], { cwd: home });
        const data = JSON.parse(stdout);
        const security = data.suggestions.find((s: { name: string }) => s.name === 'security-check');
        expect(security.brief).toBe(`diffstudy -C ${repo} brief security-check --commit HEAD`);
    });

    test('skills lists label, command, id and summary, and shows one by any name', async () => {
        const list = await runCLI(['skills']);
        expect(list.exitCode).toBe(0);
        expect(list.stdout).toMatch(/Visual diagram\s+diffstudy diagram\s+visualize-diff\s+\S/);
        expect(list.stdout).toMatch(/Quiz me\s+diffstudy quiz\s+socratic-tutor/);

        for (const name of ['quiz', '/quiz', 'socratic-tutor', 'Quiz me']) {
            const one = await runCLI(['skills', name]);
            expect(one.exitCode).toBe(0);
            expect(one.stdout).toContain('For your AI app: diffstudy brief quiz');
        }

        expect(JSON.parse((await runCLI(['skills', '--json'])).stdout)).toHaveLength(5);
        expect((await runCLI(['skills', 'poem'])).exitCode).toBe(1);
    });
});

describe('library and save', () => {
    const libraryEnv = () => ({ DIFFSTUDY_HOME: path.join(root, 'library-home') });

    beforeAll(async () => {
        fs.writeFileSync(path.join(root, 'report.md'), '# Findings\n');
        fs.writeFileSync(path.join(root, 'guide.html'), '<!DOCTYPE html><html><body>guide</body></html>');
        const saveReport = await runCLI(['save', path.join(root, 'report.md'), '--skill', 'security-check'], { env: libraryEnv() });
        expect(saveReport.exitCode).toBe(0);
        expect(saveReport.stdout).toContain('Saved to library: ');
        expect(saveReport.stdout).toContain('Open it: diffstudy library --open latest');
        await Bun.sleep(20);
        const saveGuide = await runCLI(['save', path.join(root, 'guide.html'), '--skill', 'diagram'], { cwd: home, env: libraryEnv() });
        expect(saveGuide.exitCode).toBe(0);
    });

    test('save validates --skill', async () => {
        const missing = await runCLI(['save', path.join(root, 'report.md')], { env: libraryEnv() });
        expectOneLineError(missing, 'Pass --skill');
        expectOneLineError(await runCLI(['save', path.join(root, 'report.md'), '--skill', 'poem'], { env: libraryEnv() }), "Unknown skill 'poem'.");
    });

    test('lists newest first with date, label, project and file (no position numbers)', async () => {
        const { stdout, exitCode } = await runCLI(['library'], { env: libraryEnv() });
        expect(exitCode).toBe(0);
        expect(stdout).toMatch(/^Date\s+Label\s+Project\s+File/);
        expect(stdout).toContain('--open <file|latest>');
        const rows = stdout.split('\n').filter((line) => /^\d{4}-\d{2}-\d{2} /.test(line));
        expect(rows).toHaveLength(2);
        expect(rows[0]).toContain('Visual diagram');
        expect(rows[1]).toMatch(/Security check\s+fixture\s+/);
    });

    test('filters by skill and project, limits with -n, and 0 means all', async () => {
        const env = libraryEnv();
        const bySkill = JSON.parse((await runCLI(['library', '--skill', 'security-audit', '--json'], { env })).stdout);
        expect(bySkill).toHaveLength(1);
        expect(bySkill[0].name).toContain('security-check');

        const byProject = JSON.parse((await runCLI(['library', '--project', 'fixture', '--json'], { env })).stdout);
        expect(byProject).toHaveLength(1);

        expect(JSON.parse((await runCLI(['library', '-n', '1', '--json'], { env })).stdout)).toHaveLength(1);
        expect(JSON.parse((await runCLI(['library', '-n', '0', '--json'], { env })).stdout)).toHaveLength(2);
        expect((await runCLI(['library', '-n', '-1'], { env })).exitCode).toBe(1);
        expectOneLineError(await runCLI(['library', '--skill', 'poem'], { env }), "Unknown skill 'poem'.");

        const none = await runCLI(['library', '--project', 'elsewhere'], { env });
        expect(none.exitCode).toBe(0);
        expect(none.stdout).toContain('No saved results match --project elsewhere.');
    });

    test('an empty library explains how results get there', async () => {
        const { stdout, exitCode } = await runCLI(['library'], { env: { DIFFSTUDY_HOME: path.join(root, 'empty-home') } });
        expect(exitCode).toBe(0);
        expect(stdout).toContain('Your library is empty.');
    });

    test('--open with nothing matching is an error with a next step', async () => {
        const result = await runCLI(['library', '--open', 'nope.html'], { env: libraryEnv() });
        expectOneLineError(result, "No saved result matches 'nope.html'.");
    });

    test('--open rejects list positions, which move as results arrive', async () => {
        const result = await runCLI(['library', '--open', '1'], { env: libraryEnv() });
        expectOneLineError(result, "'1' is a list position, not a saved result.");
    });
});

describe('harness', () => {
    test('dry runs say what would happen and write nothing', async () => {
        const agentHome = fs.mkdtempSync(path.join(root, 'agent-home-'));
        fs.mkdirSync(path.join(agentHome, '.claude'));
        const env = { HOME: agentHome, DIFFSTUDY_HOME: path.join(agentHome, '.diffstudy') };

        const install = await runCLI(['harness', 'install', '--dry-run'], { env });
        expect(install.exitCode).toBe(0);
        expect(install.stdout).toContain('Dry run: nothing is written');
        expect(install.stdout).toMatch(/would install\s+Codex/);
        expect(install.stdout).toMatch(/would link\s+Claude Code/);
        expect(fs.existsSync(path.join(agentHome, '.agents'))).toBe(false);
        expect(fs.existsSync(path.join(agentHome, '.claude', 'skills'))).toBe(false);

        expect((await runCLI(['harness', 'install'], { env })).exitCode).toBe(0);
        const uninstall = await runCLI(['harness', 'uninstall', '--dry-run'], { env });
        expect(uninstall.stdout).toContain('Dry run: nothing is removed');
        expect(uninstall.stdout).toMatch(/would remove\s+Claude Code/);
        expect(fs.existsSync(path.join(agentHome, '.claude', 'skills', 'diffstudy', 'SKILL.md'))).toBe(true);

        const status = await runCLI(['harness', 'status'], { env: { ...env, HOME: agentHome } });
        expect(status.stdout).toMatch(/current\s+Claude Code/);
    });

    test('status notes that Cursor is covered by ~/.claude/skills', async () => {
        const agentHome = fs.mkdtempSync(path.join(root, 'agent-home-'));
        fs.mkdirSync(path.join(agentHome, '.claude'));
        fs.mkdirSync(path.join(agentHome, '.cursor'));
        const env = { HOME: agentHome, DIFFSTUDY_HOME: path.join(agentHome, '.diffstudy') };
        await runCLI(['harness', 'install', '--target', 'claude-code'], { env });
        const status = await runCLI(['harness', 'status'], { env });
        expect(status.stdout).toContain('covered: Cursor also reads ~/.claude/skills');
    });

    test('when every target has someone else\'s skill, nothing is installed and the exit is non-zero', async () => {
        const agentHome = fs.mkdtempSync(path.join(root, 'agent-home-'));
        const foreign = path.join(agentHome, '.agents', 'skills', 'diffstudy');
        fs.mkdirSync(foreign, { recursive: true });
        fs.writeFileSync(path.join(foreign, 'SKILL.md'), '---\nname: something-else\n---\nhi');
        const result = await runCLI(['harness', 'install', '--target', 'agents'], { env: { HOME: agentHome, DIFFSTUDY_HOME: path.join(agentHome, '.diffstudy') } });
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain('Nothing was installed');
        expect(fs.readFileSync(path.join(foreign, 'SKILL.md'), 'utf-8')).toContain('something-else');
    });

    test('pack writes the MCP-only skill without machine-specific paths', async () => {
        const out = path.join(root, 'pack', 'skill.zip');
        const result = await runCLI(['harness', 'pack', '--out', out]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toBe(out);
        if (Bun.which('unzip')) {
            const skill = Bun.spawnSync(['unzip', '-p', out, 'diffstudy/SKILL.md']).stdout.toString();
            expect(skill).toContain('get_skill_brief');
            expect(skill).not.toContain('diffstudy brief');
            expect(skill).not.toContain(process.execPath);
            expect(skill).not.toContain(CLI);
        }
    });
});
