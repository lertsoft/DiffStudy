import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

let renderDiff: typeof import('../src/web/app.js').renderDiff;
let runHighlightsAi: typeof import('../src/web/app.js').runHighlightsAi;
let scrollToFile: typeof import('../src/web/app.js').scrollToFile;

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
    ({ renderDiff, runHighlightsAi, scrollToFile } = await import('../src/web/app.js'));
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
});
