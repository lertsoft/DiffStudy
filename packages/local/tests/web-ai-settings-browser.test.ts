import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAPIApp } from '../src/api/server';

const chromePath = process.env.CHROME_PATH
    || Bun.which('chromium')
    || Bun.which('google-chrome')
    || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '');
const browserAvailable = chromePath && await Bun.file(chromePath).exists();

async function waitFor<T>(check: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
    for (let i = 0; i < 100; i++) {
        const value = await check();
        if (value) return value;
        await Bun.sleep(50);
    }
    throw new Error(`Timed out waiting for ${label}`);
}

test.skipIf(!browserAvailable)('AI settings repair a bad saved provider and keep keyboard focus in Chrome', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'diffstudy-ai-settings-test-'));
    const site = createAPIApp();
    const providers = [
        { id: 'claude-code', label: 'Claude Code', kind: 'cli', efforts: ['low', 'high'] },
        { id: 'codex', label: 'Codex', kind: 'cli', efforts: ['low', 'high'] },
        { id: 'openai', label: 'OpenAI API', kind: 'api', efforts: null },
    ];
    const settings = { provider: '', providerSource: 'chosen', model: '', effort: '', editable: true, configFile: '/tmp/config', shellOverrides: [], providers };
    let posted: unknown;
    const ok = (data: unknown) => Response.json({ success: true, data });
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request) {
            const { pathname } = new URL(request.url);
            if (pathname === '/status') return Response.json({ success: false, error: 'Unknown LLM provider: typo-ai.' }, { status: 500 });
            if (pathname === '/settings' && request.method === 'GET') return ok({ ...settings, providerError: 'Unknown LLM provider: typo-ai.' });
            if (pathname === '/settings') {
                posted = await request.json();
                return ok({ ...settings, ...(posted as object) });
            }
            if (pathname === '/harnesses') return ok({ provider: null, harnesses: [] });
            if (pathname === '/models') return ok({ models: [{ id: 'opus', default: true }], source: 'builtin' });
            if (pathname === '/diff') return ok({ target: { kind: 'local' }, files: [], stats: { files: 0, additions: 0, deletions: 0 } });
            if (pathname === '/artifacts') return ok([]);
            return site.fetch(request);
        },
    });
    const chrome = Bun.spawn([chromePath, '--headless=new', '--no-first-run', '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, 'about:blank'], { stdout: 'ignore', stderr: 'ignore' });
    let socket: WebSocket | undefined;
    try {
        const port = await waitFor(() => {
            try { return readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { return ''; }
        }, 'Chrome debugging port');
        const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[];
        const ws = socket = new WebSocket(pages.find((page) => page.type === 'page')!.webSocketDebuggerUrl);
        await new Promise<void>((resolve, reject) => {
            ws.addEventListener('open', () => resolve(), { once: true });
            ws.addEventListener('error', reject, { once: true });
        });
        type Result = { result?: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description: string } } };
        const pending = new Map<number, (result: Result) => void>();
        let id = 0;
        ws.onmessage = ({ data }) => {
            const message = JSON.parse(String(data));
            pending.get(message.id)?.(message.result ?? {});
            pending.delete(message.id);
        };
        const send = (method: string, params: Record<string, unknown>) => new Promise<Result>((resolve) => {
            pending.set(++id, resolve);
            ws.send(JSON.stringify({ id, method, params }));
        });
        const evaluate = async (expression: string) => {
            const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
            return result.result?.value;
        };
        const press = async (key: string, code: string, keyCode: number) => {
            await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode });
            await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode });
        };

        await send('Page.navigate', { url: `${server.url.href}?repo=/example` });
        await waitFor(() => evaluate('Boolean(window.DiffStudyApp)'), 'app boot');
        await evaluate("document.querySelector('#welcomeDialog')?.close()");
        await evaluate("import('/js/shell.js').then((shell) => shell.openHarnesses())");
        await waitFor(() => evaluate("document.querySelectorAll('#aiForm input[name=aiProvider]').length === 3"), 'provider rows');

        expect(await evaluate("document.querySelector('#harnessBody').textContent.includes('Unknown LLM provider: typo-ai.')")).toBe(true);
        expect(await evaluate("(() => { const save = document.querySelector('#harnessFoot .pri-btn'); return !save.hidden && save.disabled; })()")).toBe(true);
        expect(await evaluate("document.querySelector('#aiModel').disabled")).toBe(true);

        await evaluate("document.querySelector('#aiForm input[value=claude-code]').focus()");
        await press('ArrowDown', 'ArrowDown', 40);
        await waitFor(() => evaluate("document.querySelector('#aiForm input[value=codex]')?.checked"), 'Codex selected by keyboard');
        expect(await evaluate("document.activeElement?.name === 'aiProvider' && document.activeElement.value === 'codex' && document.activeElement.checked")).toBe(true);
        await waitFor(() => evaluate("!document.querySelector('#aiModel').disabled"), 'model field for Codex');
        expect(await evaluate("(() => { const save = document.querySelector('#harnessFoot .pri-btn'); return !save.disabled && save.textContent; })()")).toBe('Save and use Codex');

        await evaluate("document.querySelector('#harnessFoot .pri-btn').click()");
        await waitFor(() => posted, 'POST /settings');
        expect(posted).toMatchObject({ provider: 'codex', model: '', effort: '' });
    } finally {
        socket?.close();
        chrome.kill();
        await chrome.exited;
        await server.stop(true);
        rmSync(profile, { recursive: true, force: true });
    }
}, 30_000);
