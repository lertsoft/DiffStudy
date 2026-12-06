import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

let aiPanel: typeof import('../src/web/app.js').aiPanel;
let renderDiff: typeof import('../src/web/app.js').renderDiff;
let runHighlightsAi: typeof import('../src/web/app.js').runHighlightsAi;
let scrollToFile: typeof import('../src/web/app.js').scrollToFile;
let readStored: typeof import('../src/web/app.js').readStored;
let readRecentRepos: typeof import('../src/web/app.js').readRecentRepos;
let RECENT_REPOS_KEY: string;
let THEME_KEY: string;

const LEGACY_RECENT_REPOS_KEY = 'difflearn.recentRepos';
const LEGACY_THEME_KEY = 'difflearn.theme';

const originalFetch = globalThis.fetch;

beforeAll(async () => {
    GlobalRegistrator.register();
    document.body.innerHTML = [
        '<main id="main"></main>',
        '<form id="repoSwitcher"><input id="repoInput"></form>',
        '<button id="themeToggle"></button>',
        '<a id="githubLink"></a>',
    ].join('');
    (globalThis as typeof globalThis & { __DIFFSTUDY_DISABLE_AUTO_START__?: boolean })
        .__DIFFSTUDY_DISABLE_AUTO_START__ = true;
    ({
        aiPanel,
        renderDiff,
        runHighlightsAi,
        scrollToFile,
        readStored,
        readRecentRepos,
        RECENT_REPOS_KEY,
        THEME_KEY,
    } = await import('../src/web/app.js'));
});

afterAll(async () => {
    globalThis.fetch = originalFetch;
    delete (globalThis as typeof globalThis & { __DIFFSTUDY_DISABLE_AUTO_START__?: boolean })
        .__DIFFSTUDY_DISABLE_AUTO_START__;
    await GlobalRegistrator.unregister();
});

function file(index: number, lineCount = 1) {
    return {
        oldFile: `src/${index}.ts`,
        newFile: `src/${index}.ts`,
        hunks: [{
            header: `@@ -0,0 +1,${lineCount} @@`,
            lines: Array.from({ length: lineCount }, (_, line) => ({
                type: 'add',
                content: `line ${line}`,
                newLineNumber: line + 1,
            })),
        }],
        isBinary: false,
        isNew: true,
        isDeleted: false,
        isRenamed: false,
        additions: lineCount,
        deletions: 0,
    };
}

describe('hosted application lifecycle', () => {
    test('reveals a highlighted file clicked before deferred rendering completes', () => {
        const callbacks: Array<() => void> = [];
        window.requestIdleCallback = ((callback: () => void) => {
            callbacks.push(callback);
            return callbacks.length;
        }) as typeof window.requestIdleCallback;
        HTMLElement.prototype.scrollIntoView = () => {};

        const files = Array.from({ length: 7 }, (_, index) => file(index, index === 6 ? 301 : 1));
        const diff = renderDiff(files, { truncated: false }, { order: [6, 0, 1, 2, 3, 4, 5] });
        document.body.appendChild(diff);

        expect(document.getElementById('file-6')).toBeNull();
        scrollToFile(6);
        callbacks.shift()?.();

        const deferred = document.getElementById('file-6');
        expect(deferred).not.toBeNull();
        expect(deferred?.querySelector('.file-body')?.hasAttribute('hidden')).toBe(false);
    });

    test('aborts an in-flight highlight request without rendering an error', async () => {
        const controller = new AbortController();
        let observedSignal: AbortSignal | undefined;
        globalThis.fetch = (async (_input, init) => {
            observedSignal = init?.signal as AbortSignal;
            return await new Promise<Response>((_resolve, reject) => {
                observedSignal?.addEventListener('abort', () => {
                    reject(new DOMException('aborted', 'AbortError'));
                }, { once: true });
            });
        }) as typeof fetch;

        const output = document.createElement('div');
        const button = document.createElement('button');
        document.body.append(output, button);

        const pending = runHighlightsAi({ kind: 'commit' }, output, button, controller.signal);
        controller.abort();
        await pending;

        expect(observedSignal).toBe(controller.signal);
        expect(output.textContent).not.toContain('AI request failed');
        expect(button.disabled).toBe(false);
    });

    test('aiPanel propagates route AbortSignal to /api/v1/ai and stays quiet on abort', async () => {
        const controller = new AbortController();
        let observedSignal: AbortSignal | undefined;
        globalThis.fetch = (async (_input, init) => {
            observedSignal = init?.signal as AbortSignal;
            return await new Promise<Response>((_resolve, reject) => {
                observedSignal?.addEventListener('abort', () => {
                    reject(new DOMException('aborted', 'AbortError'));
                }, { once: true });
            });
        }) as typeof fetch;

        const panel = aiPanel(
            { kind: 'commit', owner: 'o', repo: 'r', sha: 'a'.repeat(40) },
            { truncated: false },
            controller.signal,
            { ai: { enabled: true, quota: { remaining: 5, limit: 10 } }, limits: { maxQuestionChars: 2000 } },
        );
        document.body.appendChild(panel);

        const explainBtn = panel.querySelector('button.ai-button') as HTMLButtonElement;
        explainBtn.click();
        await Promise.resolve();
        controller.abort();
        await Promise.resolve();
        await Promise.resolve();

        expect(observedSignal).toBe(controller.signal);
        expect(panel.querySelector('.state-error')).toBeNull();
        panel.remove();
    });
});

/**
 * The rename changed the storage prefix, so a returning visitor would otherwise
 * come back to a reset theme and an empty repository list.
 */
describe('stored preference migration', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    afterAll(() => {
        localStorage.clear();
    });

    test('adopts a pre-rename theme and clears the old key', () => {
        localStorage.setItem(LEGACY_THEME_KEY, 'light');

        expect(readStored(THEME_KEY)).toBe('light');
        expect(localStorage.getItem(THEME_KEY)).toBe('light');
        expect(localStorage.getItem(LEGACY_THEME_KEY)).toBeNull();
    });

    test('a current value wins over a stale pre-rename one', () => {
        localStorage.setItem(LEGACY_THEME_KEY, 'light');
        localStorage.setItem(THEME_KEY, 'dark');

        expect(readStored(THEME_KEY)).toBe('dark');
        // Left in place: the current key already answered, so nothing was migrated.
        expect(localStorage.getItem(LEGACY_THEME_KEY)).toBe('light');
    });

    test('carries over the recent repository list', () => {
        localStorage.setItem(LEGACY_RECENT_REPOS_KEY, JSON.stringify([
            { fullName: 'facebook/react', visitedAt: 1 },
            { fullName: 'vercel/next.js', visitedAt: 2 },
        ]));

        expect(readRecentRepos().map((entry) => entry.fullName))
            .toEqual(['facebook/react', 'vercel/next.js']);
        expect(localStorage.getItem(LEGACY_RECENT_REPOS_KEY)).toBeNull();
    });

    test('a corrupt legacy list degrades to empty rather than throwing', () => {
        localStorage.setItem(LEGACY_RECENT_REPOS_KEY, 'not json');
        expect(readRecentRepos()).toEqual([]);
    });

    test('migration runs once, so a later removal is not undone', () => {
        localStorage.setItem(LEGACY_THEME_KEY, 'light');
        expect(readStored(THEME_KEY)).toBe('light');

        localStorage.removeItem(THEME_KEY);
        expect(readStored(THEME_KEY)).toBeNull();
    });

    test('missing keys read as absent', () => {
        expect(readStored(THEME_KEY)).toBeNull();
        expect(readStored(RECENT_REPOS_KEY)).toBeNull();
        expect(readRecentRepos()).toEqual([]);
    });
});

describe('in-app quick-win prompts', () => {
    test('clicking a prompt chip prefills the Ask input without calling the AI API', () => {
        let fetched = false;
        globalThis.fetch = (async () => {
            fetched = true;
            return new Response('{}', { status: 200 });
        }) as typeof fetch;

        const panel = aiPanel(
            { kind: 'commit', owner: 'o', repo: 'r', sha: 'a'.repeat(40) },
            { truncated: false },
            new AbortController().signal,
            { ai: { enabled: true, quota: { remaining: 5, limit: 10 } }, limits: { maxQuestionChars: 2000 } },
        );
        document.body.appendChild(panel);

        const firstAiBtn = panel.querySelector('button.ai-button') as HTMLButtonElement;
        expect(firstAiBtn.dataset.action).toBe('explain');

        const chip = panel.querySelector('button.prompt-chip') as HTMLButtonElement;
        const input = panel.querySelector('input[name="question"]') as HTMLInputElement;
        expect(chip).not.toBeNull();
        expect(input.value).toBe('');

        chip.click();
        expect(input.value.length).toBeGreaterThan(20);
        expect(fetched).toBe(false);
        expect(panel.querySelector('a[href="/docs#agent-prompts"]')).not.toBeNull();

        panel.remove();
    });

    test('AI-disabled state links visitors to copyable agent prompts', () => {
        const panel = aiPanel(
            { kind: 'commit', owner: 'o', repo: 'r', sha: 'a'.repeat(40) },
            { truncated: false },
            new AbortController().signal,
            { ai: { enabled: false }, limits: {} },
        );

        expect(panel.querySelector('.ai-disabled')?.textContent).toContain('not enabled');
        expect(panel.querySelector('a[href="/docs#agent-prompts"]')).not.toBeNull();
    });
});
