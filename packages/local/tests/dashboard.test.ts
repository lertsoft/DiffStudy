/**
 * Terminal UI: slash commands, text layout helpers, and the dashboard driven
 * through a fake terminal (no model, no browser, no network).
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { EventEmitter } from 'events';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import React from 'react';
import { render } from 'ink';
import {
    SLASH_COMMANDS,
    commandNeedsChanges,
    commandNeedsModel,
    findSlashCommand,
    getMatchingCommands,
    isKnownCommand,
} from '../src/cli/slashCommands';
import { UnifiedDashboard, type DashboardServices } from '../src/cli/components/UnifiedDashboard';
import { fitLine, lineWidth, renderMarkdown, wrapStyled, buildFileRows } from '../src/cli/components/styledText';
import { saveSkillArtifact } from '@diffstudy/shared/skills';
import { noticeFromSnapshots } from '@diffstudy/shared/llm/unavailable';
import type { Config } from '@diffstudy/shared/config';
import type { ChatMessage } from '@diffstudy/shared/llm/client';
import type { DiffTarget, ParsedDiff } from '@diffstudy/shared/git';

describe('Slash commands', () => {
    test('are exactly the registry commands, in order', () => {
        expect(SLASH_COMMANDS.map((c) => c.cmd)).toEqual([
            '/explain', '/check', '/study', '/diagram', '/quiz', '/security-check', '/state-check',
            '/review', '/summary', '/export', '/library', '/history', '/local', '/staged', '/compare',
            '/web', '/config', '/update', '/skills', '/guide', '/help', '/clear', '/end',
        ]);
    });

    test('old names and aliases are gone', () => {
        for (const removed of ['/summarize', '/tutor-end', '/security-audit', '/audit-state-machines', '/anatomy', '/visual', '/tutor', '/explain-diff']) {
            expect(isKnownCommand(removed)).toBe(false);
        }
    });

    test('skill commands carry the registry label and summary', () => {
        const study = findSlashCommand('/STUDY');
        expect(study?.skillId).toBe('explain-diff');
        expect(study?.label).toBe('📖 Study guide');
        expect(study?.summary).toContain('walkthrough');
    });

    test('prefix matching lists every command for "/" and narrows as you type', () => {
        expect(getMatchingCommands('/')).toHaveLength(SLASH_COMMANDS.length);
        expect(getMatchingCommands('/st').map((c) => c.cmd)).toEqual(['/study', '/state-check', '/staged']);
        expect(getMatchingCommands('/xyz')).toEqual([]);
        expect(getMatchingCommands('study')).toEqual([]);
    });

    test('know which commands need a model or a diff', () => {
        expect(commandNeedsModel('/check')).toBe(true);
        expect(commandNeedsModel('/quiz')).toBe(true);
        for (const cmd of ['/export', '/web', '/guide', '/skills', '/config', '/compare', '/library', '/history', '/local', '/staged', '/end']) {
            expect(commandNeedsModel(cmd)).toBe(false);
        }
        expect(commandNeedsChanges('/export')).toBe(true);
        expect(commandNeedsChanges('/library')).toBe(false);
    });
});

describe('Terminal text layout', () => {
    test('word wrap keeps every word and never exceeds the width', () => {
        const text = 'The quick brown fox jumps over the lazy dog and keeps running far away';
        const rows = wrapStyled([{ text }], 20);
        expect(rows.every((row) => lineWidth(row) <= 20)).toBe(true);
        expect(rows.map((row) => row.map((s) => s.text).join('')).join(' ').replace(/\s+/g, ' ')).toBe(text);
    });

    test('hard wrap splits long code lines without dropping characters', () => {
        const code = 'x'.repeat(95);
        const rows = wrapStyled([{ text: code }], 40, { hard: true, indent: { text: '    ' } });
        expect(rows).toHaveLength(3);
        expect(rows.map((row) => row.map((s) => s.text).join('').trim()).join('')).toBe(code);
    });

    test('fitLine cuts wide text to the width with an ellipsis', () => {
        const fitted = fitLine([{ text: '📖 Study guide · a long summary that goes on' }], 16);
        expect(lineWidth(fitted)).toBeLessThanOrEqual(16);
        expect(fitted[fitted.length - 1].text).toBe('…');
    });

    test('markdown renders headings, bold, inline code, lists and code blocks', () => {
        const rows = renderMarkdown('# Title\n\nSome **bold** and `code`.\n\n- one\n- two\n\n```ts\nconst a = 1;\n```', 60);
        const text = rows.map((row) => row.map((s) => s.text).join(''));
        expect(text).toContain('Title');
        expect(text).toContain('Some bold and code.');
        expect(text).toContain('• one');
        expect(text).toContain('│ const a = 1;');
        expect(rows[0][0]).toMatchObject({ bold: true, color: 'magenta' });
        expect(rows[2].find((s) => s.text === 'bold')?.bold).toBe(true);
        expect(rows[2].find((s) => s.text === 'code')?.color).toBe('yellow');
    });

    test('file rows show every hunk and line, untruncated', () => {
        const long = `const value = "${'y'.repeat(150)}";`;
        const diff: ParsedDiff = {
            oldFile: 'a.ts', newFile: 'a.ts', isBinary: false, isNew: false, isDeleted: false, isRenamed: false, additions: 12, deletions: 0,
            hunks: [1, 2, 3].map((n) => ({
                header: `@@ -${n * 10},0 +${n * 10},4 @@`, oldStart: n * 10, oldLines: 0, newStart: n * 10, newLines: 4,
                lines: Array.from({ length: 4 }, (_, i) => ({ type: 'add' as const, content: i === 3 ? long : `line ${n}.${i}`, newLineNumber: n * 10 + i })),
            })),
        };
        const rows = buildFileRows(diff, 80).map((row) => row.map((s) => s.text).join(''));
        expect(rows.filter((row) => row.startsWith('@@'))).toHaveLength(3);
        expect(rows.join('')).toContain('y'.repeat(60));
        expect(rows.join('').replace(/\s+/g, '')).toContain(long.replace(/\s+/g, ''));
    });
});

// ---- Fake terminal ----

class FakeStdin extends EventEmitter {
    isTTY = true;
    private queue: string[] = [];
    setRawMode() { return this; }
    setEncoding() { return this; }
    ref() { return this; }
    unref() { return this; }
    resume() { return this; }
    pause() { return this; }
    read(): string | null {
        return this.queue.shift() ?? null;
    }
    send(data: string) {
        this.queue.push(data);
        this.emit('readable');
    }
}

class FakeStdout extends EventEmitter {
    columns = 110;
    rows = 36;
    last = '';
    write(chunk: string) {
        this.last = chunk;
        return true;
    }
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const KEY = { enter: '\r', esc: '\x1b', tab: '\t', down: '\x1b[B' };

function sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function mount(props: { repoPath: string; initialTarget?: DiffTarget; services: DashboardServices }) {
    const stdin = new FakeStdin();
    const stdout = new FakeStdout();
    const stderr = new FakeStdout();
    const instance = render(React.createElement(UnifiedDashboard, props), {
        stdin: stdin as never,
        stdout: stdout as never,
        stderr: stderr as never,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
    });
    let exited = false;
    void instance.waitUntilExit().then(() => {
        exited = true;
    });
    const frame = () => stdout.last.replace(ANSI, '');
    const waitFor = async (expected: string | RegExp, timeout = 5000) => {
        const started = Date.now();
        while (Date.now() - started < timeout) {
            const current = frame();
            if (typeof expected === 'string' ? current.includes(expected) : expected.test(current)) return current;
            await sleep(20);
        }
        throw new Error(`Timed out waiting for ${String(expected)}. Last frame:\n${frame()}`);
    };
    const press = async (...keys: string[]) => {
        for (const key of keys) {
            stdin.send(key);
            await sleep(40);
        }
    };
    const ask = async (text: string) => {
        await press('/');
        await waitFor('❯');
        await press(text);
        await waitFor(text);
        await press(KEY.enter);
    };
    return { instance, frame, waitFor, press, ask, exited: () => exited };
}

function git(cwd: string, ...args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fakeLLM() {
    const calls: ChatMessage[][] = [];
    let quizTurns = 0;
    return {
        calls,
        chat: async (messages: ChatMessage[]) => {
            calls.push(messages);
            const last = messages[messages.length - 1].content;
            if (last.includes('Verdict:')) {
                return { content: 'Looks good.\n\nVerdict: Ready to merge — small, tested change', usage: { inputTokens: 1200, outputTokens: 300 } };
            }
            if (messages[0].content.includes('socratic-tutor')) {
                quizTurns += 1;
                return { content: `Quiz question ${quizTurns}: what does pad do?` };
            }
            return { content: '## Answer\n\nThis is a **plain** answer.' };
        },
    };
}

const noProviderConfig = (): Config => ({ provider: 'openai', model: 'gpt-4o', apiKey: '', useCLI: false, providerSource: 'default' });
const providerConfig = (): Config => ({ provider: 'openai', model: 'gpt-test', apiKey: 'sk-test', useCLI: false, providerSource: 'detected' });

describe('Dashboard in a terminal', () => {
    let repo = '';
    let firstSha = '';
    let opened: string[] = [];
    let mounted: ReturnType<typeof mount> | null = null;

    beforeAll(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-dashboard-'));
        git(repo, 'init', '-q', '-b', 'main');
        git(repo, 'config', 'user.email', 'test@example.com');
        git(repo, 'config', 'user.name', 'Test');
        fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-q', '-m', 'Initial commit');
        fs.mkdirSync(path.join(repo, 'src'));
        fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const pad = (s: string) => s;\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-q', '-m', 'Add pad helper');
        firstSha = git(repo, 'rev-parse', 'HEAD');
        fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const pad = (s: string) => s.padStart(2, "0");\n');
        git(repo, 'commit', '-q', '-am', 'Pad with zeros');
        git(repo, 'branch', 'feature');
        fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const pad = (s: string) => s.padStart(3, "0");\n');
        fs.writeFileSync(path.join(repo, 'NOTES.md'), '# Notes\n');
    });

    afterAll(() => {
        fs.rmSync(repo, { recursive: true, force: true });
    });

    afterEach(() => {
        mounted?.instance.unmount();
        mounted = null;
        opened = [];
    });

    const services = (withModel: boolean, llm = fakeLLM()): DashboardServices => ({
        loadConfig: withModel ? providerConfig : noProviderConfig,
        createLLM: () => llm,
        unavailableNotice: async () => noticeFromSnapshots([]),
        checkForUpdates: async () => null,
        openPath: (target) => opened.push(target),
        startWeb: async () => 'http://127.0.0.1:3999',
    });

    test('opens on local changes, including untracked files, with the repo name in the header', async () => {
        mounted = mount({ repoPath: repo, services: services(false) });
        const frame = await mounted.waitFor('Local changes · 2 files');
        expect(frame).toContain(path.basename(repo));
        expect(frame).toContain('⎇ main');
        expect(frame).toContain('src/app.ts');
        expect(frame).toContain('NOTES.md');
    });

    test('without a provider the input is shown, AI actions show the notice, and other commands work', async () => {
        mounted = mount({ repoPath: repo, services: services(false) });
        let frame = await mounted.waitFor('No AI · /config');
        expect(frame).toContain('Press / to ask about local changes');

        await mounted.ask('/explain');
        frame = await mounted.waitFor('No AI provider is set up yet.');
        expect(frame).toContain('Set one up: diffstudy config');
        expect(frame.replace(/\s+/g, ' ')).toMatch(/Or let your AI app do it: diffstudy -C \S+ brief study/);

        await mounted.press('/skills', KEY.enter);
        frame = await mounted.waitFor('What DiffStudy can make');
        expect(frame).toContain('Study guide');
        expect(frame).toContain('/security-check');

        await mounted.press('is this safe?', KEY.enter);
        frame = await mounted.waitFor('Matched Security check, not run.');
        expect(frame.replace(/\s+/g, ' ')).toContain('brief security-check');

        await mounted.press(KEY.esc, '/', '/history', KEY.enter);
        frame = await mounted.waitFor('History · 3 commits');
        expect(frame).toContain('Pad with zeros');
    });

    test('/export writes the diff without a model', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-home-'));
        const savedHome = process.env.HOME;
        process.env.HOME = home;
        try {
            mounted = mount({ repoPath: repo, services: services(false) });
            await mounted.waitFor('Local changes · 2 files');
            await mounted.ask('/export');
            await mounted.waitFor('Exported local changes');
            const files = fs.readdirSync(path.join(home, 'Downloads'));
            expect(files.some((f) => f.startsWith('diffstudy-local-changes-') && f.endsWith('.md'))).toBe(true);
        } finally {
            process.env.HOME = savedHome;
        }
    });

    test('a routed check runs, shows the route, the verdict, provenance, and saves the result', async () => {
        const llm = fakeLLM();
        mounted = mount({ repoPath: repo, services: services(true, llm) });
        await mounted.waitFor('openai/gpt-test');
        await mounted.waitFor('Local changes · 2 files');
        await mounted.ask('is this safe to merge?');
        const frame = await mounted.waitFor('Saved · press o to open');
        expect(frame).toContain('↳ Answered with ✅ Check (matched "safe to merge")');
        expect(frame).toContain('Ready to merge');
        expect(frame).toMatch(/openai\/gpt-test · \d+ms/);
        expect(llm.calls).toHaveLength(1);

        await mounted.press('o');
        await mounted.waitFor('Opened ');
        expect(opened).toHaveLength(1);
        expect(opened[0]).toMatch(/-check-.+\.md$/);
        const sidecar = JSON.parse(fs.readFileSync(`${opened[0]}.json`, 'utf-8'));
        expect(sidecar).toMatchObject({ skill: 'check', source: 'diffstudy', model: 'openai/gpt-test', scope: 'Local changes', project: path.basename(repo) });
    });

    test('a routed high-cost skill asks first; Esc gives a plain answer', async () => {
        const llm = fakeLLM();
        mounted = mount({ repoPath: repo, services: services(true, llm) });
        await mounted.waitFor('Local changes · 2 files');
        await mounted.ask('walk me through it');
        await mounted.waitFor('Run 📖 Study guide? Enter · Esc for a plain answer');
        expect(llm.calls).toHaveLength(0);
        await mounted.press(KEY.esc);
        const frame = await mounted.waitFor('This is a plain answer.');
        expect(frame).toContain('❯ walk me through it');
        expect(llm.calls[0][1].content).toContain('User question: walk me through it');
    });

    test('quiz keeps its history until /end', async () => {
        const llm = fakeLLM();
        mounted = mount({ repoPath: repo, services: services(true, llm) });
        await mounted.waitFor('Local changes · 2 files');
        await mounted.ask('/quiz');
        await mounted.waitFor('Quiz question 1');
        await mounted.press('it pads', KEY.enter);
        let frame = await mounted.waitFor('Quiz question 2');
        expect(frame).toContain('Quiz question 1');
        expect(frame).toContain('❯ it pads');
        expect(llm.calls[1].map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);

        await mounted.press('/end', KEY.enter);
        frame = await mounted.waitFor('Quiz ended');
        await mounted.press('what changed?', KEY.enter);
        await mounted.waitFor('This is a plain answer.');
    });

    test('keys: ? help, [ and ] views, l library, o latest, and q quits only outside the input', async () => {
        const saved = saveSkillArtifact({ skillId: 'explain-diff', html: '<html></html>', label: 'demo-guide', metadata: { project: 'demo', scope: 'Commit abc1234' } });
        mounted = mount({ repoPath: repo, services: services(false) });
        await mounted.waitFor('Local changes · 2 files');

        await mounted.press('?');
        await mounted.waitFor('Keyboard help');
        await mounted.press(KEY.esc);
        await mounted.waitFor('Local changes · 2 files');

        await mounted.press(']');
        await mounted.waitFor('Staged changes · 0 files');
        await mounted.press(']');
        await mounted.waitFor('History · 3 commits');
        await mounted.press('[', '[');
        await mounted.waitFor('Local changes · 2 files');

        await mounted.press('l');
        let frame = await mounted.waitFor('Library ·');
        expect(frame).toContain('Study guide');
        expect(frame).toContain('demo · Commit abc1234');
        await mounted.press(KEY.enter);
        await mounted.waitFor('Opened ');
        expect(opened).toEqual([saved]);

        await mounted.press('o');
        await sleep(80);
        expect(opened).toEqual([saved, saved]);

        await mounted.press('/');
        await mounted.waitFor('❯');
        await mounted.press('q');
        frame = await mounted.waitFor('❯ q');
        expect(mounted.exited()).toBe(false);
        await mounted.press(KEY.esc, 'q');
        await sleep(80);
        expect(mounted.exited()).toBe(true);
    });

    test('initialTarget opens a commit with its files, and Enter shows the full diff', async () => {
        mounted = mount({ repoPath: repo, initialTarget: { kind: 'commit', commit: firstSha }, services: services(false) });
        let frame = await mounted.waitFor('Add pad helper');
        expect(frame).toContain(`Commit ${firstSha.slice(0, 7)}`);
        expect(frame).toContain('[NEW] src/app.ts');
        await mounted.press(KEY.enter);
        frame = await mounted.waitFor('@@');
        expect(frame).toContain('+ export const pad = (s: string) => s;');
        expect(frame).toContain('file 1/1');
    });

    test('/compare on a commit lists all history and opens the range oldest-first', async () => {
        const second = git(repo, 'rev-parse', '--short=7', 'HEAD');
        mounted = mount({ repoPath: repo, initialTarget: { kind: 'commit', commit: 'HEAD' }, services: services(false) });
        await mounted.waitFor('Pad with zeros');
        await mounted.ask('/compare');
        await mounted.waitFor('the older commit is the base');
        await mounted.press(KEY.enter);
        const frame = await mounted.waitFor('[MOD] src/app.ts');
        expect(frame).toContain(`Commits ${firstSha.slice(0, 7)}..${second}`);
    });

    test('/compare on local changes picks a branch', async () => {
        mounted = mount({ repoPath: repo, services: services(false) });
        await mounted.waitFor('Local changes · 2 files');
        await mounted.ask('/compare');
        await mounted.waitFor('Compare main with');
        await mounted.press(KEY.enter);
        await mounted.waitFor('Branch feature...HEAD');
    });
});
