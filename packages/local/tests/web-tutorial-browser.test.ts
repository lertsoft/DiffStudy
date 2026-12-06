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

test.skipIf(!browserAvailable)('tutorial ownership, replay, stream cancellation, and modal handoff in Chrome', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'diffstudy-tutorial-test-'));
    const site = createAPIApp();
    const fixture = await Bun.file(join(import.meta.dir, '../src/web/guide/demo-fixture.json')).json();
    let fixtureStatus = 503;
    let releaseFixture: (() => void) | undefined;
    let fixtureWait: Promise<void> | undefined;
    let fixtureCalls = 0;
    let liveAnswers = 0;
    const ok = (data: unknown) => Response.json({ success: true, data });
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request) {
            const { pathname } = new URL(request.url);
            if (pathname === '/guide/demo-fixture.json') {
                fixtureCalls++;
                await fixtureWait;
                return Response.json(fixture, { status: fixtureStatus });
            }
            if (pathname === '/status') return ok({ repoName: 'Test', llm: { available: true } });
            if (pathname === '/diff') return ok(fixture.diff);
            if (pathname === '/artifacts') return ok([]);
            if (pathname === '/skills/suggest') return ok(fixture.suggest);
            if (['/ask', '/check', '/run', '/explain'].includes(pathname)) {
                liveAnswers++;
                return ok({ llmAvailable: true, content: 'Unexpected live answer' });
            }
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
        const visibleStep = (title: string) => waitFor(
            () => evaluate(`!document.querySelector('#coachHud').hidden && document.querySelector('#coachTitle').textContent.includes(${JSON.stringify(title)})`),
            title,
        );
        await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
        await send('Page.navigate', { url: `${server.url.href}?repo=/example&theme=dark` });
        await waitFor(() => evaluate("document.querySelector('#welcomeDialog')?.open"), 'welcome for passive URL params');
        expect(await evaluate(`(async () => {
            const { isSavedMessage } = await import('/js/study.js');
            return !isSavedMessage({kind: 'loading'}) && !isSavedMessage({kind: 'check', pending: true})
                && isSavedMessage({kind: 'check', pending: false});
        })()`)).toBe(true);
        await evaluate("document.querySelector('#welcomeSkipBtn').click()");
        await evaluate("window.DiffStudyGuide.startTutorial('route-basics')");
        expect(await evaluate("document.querySelector('#coachHud').hidden && !window.DiffStudyApp.isDemo()")).toBe(true);

        fixtureStatus = 200;
        fixtureWait = new Promise<void>((resolve) => { releaseFixture = resolve; });
        await evaluate("void (window.startingTutorial = window.DiffStudyGuide.startTutorial('route-basics'))");
        await waitFor(() => fixtureCalls === 2, 'delayed demo request');
        await evaluate('window.DiffStudyGuide.startTour()');
        releaseFixture!();
        await evaluate('window.startingTutorial');
        expect(await evaluate("document.querySelector('#tourDialog').open && document.querySelector('#coachHud').hidden && !window.DiffStudyApp.isDemo()")).toBe(true);
        await evaluate("document.querySelector('#tourDialog').close()");
        await evaluate(`(() => {
            localStorage.setItem('diffstudy.tutorials.v1', '["route-basics"]');
            window.DiffStudyGuide.open('overview');
            const search = document.querySelector('#guideSearch');
            search.value = 'branch';
            search.dispatchEvent(new Event('input', { bubbles: true }));
            window.DiffStudyGuide.open('tutorials');
        })()`);
        expect(await evaluate("document.querySelector('#guideSearch').value === '' && document.querySelector('.guide-nav-badge').textContent === '1/3'")).toBe(true);
        await evaluate("Array.from(document.querySelectorAll('#guideDialog button')).find(button => button.textContent === 'Reset progress').click()");
        expect(await evaluate("document.querySelector('.guide-nav-badge').textContent")).toBe('0/3');

        await evaluate("window.DiffStudyGuide.startTutorial('ask-quiz-library')");
        await visibleStep('Ask a skill-shaped question');
        await evaluate('window.DiffStudyApp.openStudy()');
        for (const width of [390, 900]) {
            await send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
            await waitFor(() => evaluate(`(() => {
                const input = document.querySelector('#askInput');
                const box = input.getBoundingClientRect();
                return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === input;
            })()`), `uncovered Ask input at ${width}px`);
            expect(await evaluate(`(() => {
                document.querySelector('#coachHud').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                return document.querySelector('#studyPanel').classList.contains('is-open');
            })()`)).toBe(true);
        }
        await evaluate(`(async () => {
            let asks = 0;
            const guide = window.DiffStudyGuide;
            const handle = guide.handleDemoRequest;
            guide.handleDemoRequest = (...args) => { if (args[0] === '/ask') asks++; return handle(...args); };
            await Promise.all([window.DiffStudyApp.ask('can we merge this?'), window.DiffStudyApp.ask('can we merge this?')]);
            guide.handleDemoRequest = handle;
            if (asks !== 1) throw Error('Ask requests overlapped');
        })()`);
        await visibleStep('Start Quiz me');
        await evaluate("document.querySelector('#coachActions button.sec-btn').click()");
        await visibleStep('Open the Library');
        await evaluate("window.DiffStudyApp.openLibrary()");
        await waitFor(() => evaluate("document.querySelector('#libraryDrawer .lib-item')"), 'demo Library item');
        await evaluate("document.querySelector('#libraryDrawer .lib-item').click()");
        await Bun.sleep(1050);
        expect(await evaluate("document.querySelector('#viewerDialog').open && document.querySelector('#coachTitle').textContent === 'Open the Library'")).toBe(true);
        await evaluate("document.querySelector('#viewerDialog').close()");
        await visibleStep('Ready for your own repository');

        await evaluate("window.DiffStudyGuide.startTutorial('check-live')");
        await visibleStep('Jump from a local signal');
        await evaluate("document.querySelector('#coachActions button.pri-btn').click()");
        await visibleStep('Run Check and watch parts stream in');
        await evaluate("document.querySelector('#coachActions button.sec-btn').click()");
        await visibleStep('Open a finding section');
        await evaluate("document.querySelector('#coachActions button.pri-btn').click()");
        await waitFor(() => evaluate("document.querySelector('#thread [data-row=security-audit] details')?.open"), 'Security check opened after skipped Check');
        await evaluate(`Promise.all([
            window.DiffStudyGuide.startTutorial('check-live'),
            window.DiffStudyGuide.startTutorial('route-basics'),
        ])`);
        await visibleStep('Move to the next station');
        expect(await evaluate("(async () => (await import('/js/state.js')).state.current === 0 && !document.querySelector('#suggestions').hidden)()")).toBe(true);
        await evaluate(`(() => {
            const guide = window.DiffStudyGuide;
            const handle = guide.handleDemoRequest;
            window.demoSections = 0;
            guide.handleDemoRequest = (path, params, onEvent, signal) => handle(path, params, (event) => {
                if (event.event === 'section') window.demoSections++;
                onEvent?.(event);
            }, signal);
            window.runningCheck = window.DiffStudyApp.check();
        })()`);
        await waitFor(() => evaluate("document.querySelector('#thread .check-rows')"), 'running demo Check');
        expect(await evaluate(`(async () => {
            const count = window.demoSections;
            window.DiffStudyApp.exitDemo();
            await window.runningCheck;
            return count === window.demoSections && document.querySelector('#coachHud').hidden && !window.DiffStudyApp.isDemo();
        })()`)).toBe(true);
        expect(liveAnswers).toBe(0);
    } finally {
        socket?.close();
        chrome.kill();
        await chrome.exited;
        server.stop(true);
        rmSync(profile, { recursive: true, force: true });
    }
}, 30_000);
