import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
// @ts-expect-error - plain browser ESM module without TypeScript declarations
import { createCopyButton, flashCopied, resetCopyFlash } from '../src/web/js/dom.js';

const repoRoot = resolve(import.meta.dir, '..');
const srcWeb = join(repoRoot, 'src', 'web');

interface FakeNode {
    nodeType: number;
    tagName?: string;
    className: string;
    dataset: Record<string, string>;
    attrs: Record<string, string>;
    children: FakeNode[];
    parent: FakeNode | null;
    listeners: Record<string, Array<(ev: unknown) => unknown>>;
    _text: string;
    open?: boolean;
    disabled?: boolean;
    textContent: string;
    classList: {
        add: (c: string) => void;
        remove: (c: string) => void;
        contains: (c: string) => boolean;
    };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (type: string, fn: (ev: unknown) => unknown) => void;
    append: (...nodes: Array<FakeNode | string>) => void;
    replaceWith: (other: FakeNode) => void;
    querySelector: (sel: string) => FakeNode | null;
    querySelectorAll: (sel: string) => FakeNode[];
    click: () => Promise<void>;
}

function makeFakeDom() {
    class FakeNodeBase {}

    function createNode(tagName: string | undefined, nodeType: number, text = ''): FakeNode {
        const classes = new Set<string>();
        const node = Object.assign(new FakeNodeBase(), {
            nodeType,
            tagName: tagName?.toUpperCase(),
            dataset: {} as Record<string, string>,
            attrs: {} as Record<string, string>,
            children: [] as FakeNode[],
            parent: null as FakeNode | null,
            listeners: {} as Record<string, Array<(ev: unknown) => unknown>>,
            _text: text,
            classList: {
                add: (c: string) => classes.add(c),
                remove: (c: string) => classes.delete(c),
                contains: (c: string) => classes.has(c),
            },
            setAttribute(k: string, v: string) {
                node.attrs[k] = String(v);
                if (k === 'class') node.className = String(v);
            },
            getAttribute(k: string) {
                return k in node.attrs ? node.attrs[k] : null;
            },
            getContext() {
                return null;
            },
            select() {},
            remove() {
                if (!node.parent) return;
                const idx = node.parent.children.indexOf(node);
                if (idx >= 0) node.parent.children.splice(idx, 1);
                node.parent = null;
            },
            addEventListener(type: string, fn: (ev: unknown) => unknown) {
                (node.listeners[type] ||= []).push(fn);
            },
            append(...items: Array<FakeNode | string>) {
                for (const item of items) {
                    const child = typeof item === 'string' ? createNode(undefined, 3, item) : item;
                    child.parent = node;
                    node.children.push(child);
                }
            },
            replaceWith(other: FakeNode) {
                if (!node.parent) return;
                const idx = node.parent.children.indexOf(node);
                if (idx >= 0) {
                    other.parent = node.parent;
                    node.parent.children[idx] = other;
                    node.parent = null;
                }
            },
            querySelector(sel: string) {
                return node.querySelectorAll(sel)[0] ?? null;
            },
            querySelectorAll(sel: string) {
                const results: FakeNode[] = [];
                const matches = (el: FakeNode): boolean => {
                    if (el.nodeType !== 1) return false;
                    if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
                    if (sel === 'svg.icon') return el.tagName === 'SVG' && el.classList.contains('icon');
                    return el.tagName === sel.toUpperCase();
                };
                const walk = (cur: FakeNode) => {
                    for (const child of cur.children) {
                        if (matches(child)) results.push(child);
                        walk(child);
                    }
                };
                walk(node);
                return results;
            },
            async click() {
                for (const fn of [...(node.listeners.click || [])]) {
                    await fn({ target: node });
                }
            },
        }) as unknown as FakeNode;
        Object.defineProperties(node, {
            className: {
                get: () => [...classes].join(' '),
                set: (v: string) => {
                    classes.clear();
                    for (const part of String(v).split(/\s+/).filter(Boolean)) classes.add(part);
                },
            },
            textContent: {
                get: () => (nodeType === 3 ? node._text : node.children.map((c) => c.textContent).join('')),
                set: (v: string) => {
                    if (nodeType === 3) {
                        node._text = String(v);
                    } else {
                        const child = createNode(undefined, 3, String(v));
                        child.parent = node;
                        node.children = [child];
                    }
                },
            },
        });
        return node;
    }

    const liveStatus = createNode('div', 1);
    const copied: string[] = [];
    let shouldFailClipboard = false;

    const g = globalThis as Record<string, unknown>;
    const saved = ['document', 'navigator', 'Node', 'ResizeObserver'].map((k) => [k, g[k]] as const);

    g.Node = FakeNodeBase;
    g.ResizeObserver = class {
        observe() {}
        disconnect() {}
    };
    g.document = {
        createElement: (tag: string) => createNode(tag, 1),
        createElementNS: (_ns: string, tag: string) => createNode(tag, 1),
        createTextNode: (text: string) => createNode(undefined, 3, text),
        getElementById: (id: string) => (id === 'liveStatus' ? liveStatus : null),
        querySelector: () => createNode('div', 1),
        body: createNode('body', 1),
        execCommand: () => false,
    };
    g.navigator = {
        clipboard: {
            writeText: async (text: string) => {
                if (shouldFailClipboard) throw new Error('denied');
                copied.push(text);
            },
        },
    };

    return {
        copied,
        liveStatus,
        setFailClipboard: (v: boolean) => { shouldFailClipboard = v; },
        restore: () => {
            for (const [k, v] of saved) g[k] = v;
        },
    };
}

async function loadStudy() {
    // @ts-expect-error - plain browser ESM module without TypeScript declarations
    return await import('../src/web/js/study.js');
}

describe('formatCheckCopyText', () => {
    test('formats verdict, completed sections, and skipped checks as Markdown', async () => {
        const env = makeFakeDom();
        try {
            const { formatCheckCopyText } = await loadStudy();
            const text = formatCheckCopyText({
                verdict: 'Needs changes: token leaks in URL',
                rows: [
                    { id: 'review', label: 'Code review', state: 'done', content: 'Review body.' },
                    { id: 'security-audit', label: 'Security check', state: 'done', content: '  Found secret in query string.  ' },
                    { id: 'pending-part', label: 'Still running', state: 'pending', content: 'ignored' },
                ],
                skipped: [{ label: 'State & workflow check', reason: 'no state machine changes' }],
            });

            expect(text).toBe([
                '**Verdict:** Needs changes: token leaks in URL',
                '## Code review\n\nReview body.',
                '## Security check\n\nFound secret in query string.',
                '---\nSkipped: State & workflow check (no state machine changes).',
            ].join('\n\n'));
        } finally {
            env.restore();
        }
    });

    test('returns empty string when there is no verdict or section content', async () => {
        const env = makeFakeDom();
        try {
            const { formatCheckCopyText } = await loadStudy();
            expect(formatCheckCopyText({ rows: [{ id: 'review', label: 'Code review', state: 'pending' }] })).toBe('');
        } finally {
            env.restore();
        }
    });
});

describe('Copy button behavior on LLM output texts', () => {
    test('createCopyButton copies text, flashes Copied state, and resets cleanly', async () => {
        const env = makeFakeDom();
        try {
            const btn = createCopyButton('Hello **world**', {
                ariaLabel: 'Copy Answer',
                announced: 'Answer copied.',
            }) as FakeNode;

            expect(btn.getAttribute('aria-label')).toBe('Copy Answer');
            expect(btn.querySelector('.btn-label')?.textContent).toBe('Copy');
            expect(btn.classList.contains('is-copied')).toBe(false);

            await btn.click();

            expect(env.copied).toEqual(['Hello **world**']);
            expect(btn.querySelector('.btn-label')?.textContent).toBe('Copied');
            expect(btn.classList.contains('is-copied')).toBe(true);

            resetCopyFlash(btn);
            expect(btn.querySelector('.btn-label')?.textContent).toBe('Copy');
            expect(btn.classList.contains('is-copied')).toBe(false);
        } finally {
            env.restore();
        }
    });

    test('flashCopied keeps original label across rapid clicks', () => {
        const env = makeFakeDom();
        try {
            const btn = createCopyButton('abc') as FakeNode;
            flashCopied(btn, { duration: 10_000 });
            flashCopied(btn, { duration: 10_000 });
            expect(btn.querySelector('.btn-label')?.textContent).toBe('Copied');

            resetCopyFlash(btn);
            expect(btn.querySelector('.btn-label')?.textContent).toBe('Copy');
        } finally {
            env.restore();
        }
    });

    test('createCopyButton does not show copied state when clipboard fails', async () => {
        const env = makeFakeDom();
        env.setFailClipboard(true);
        try {
            const btn = createCopyButton('secret') as FakeNode;
            await btn.click();
            expect(env.copied).toEqual([]);
            expect(btn.classList.contains('is-copied')).toBe(false);
            expect(btn.querySelector('.btn-label')?.textContent).toBe('Copy');
        } finally {
            env.restore();
        }
    });

    test('renderMessage puts a Copy button on Markdown LLM answers and skips HTML-only artifacts', async () => {
        const env = makeFakeDom();
        try {
            const { renderMessage } = await loadStudy();
            const answerEl = renderMessage({
                id: 1,
                kind: 'answer',
                goal: 'u',
                title: 'Understand',
                content: '### Summary\nAdds token validation.',
            }) as FakeNode;

            const buttons = answerEl.querySelectorAll('.copy-btn');
            expect(buttons.length).toBe(1);
            expect(buttons[0].getAttribute('aria-label')).toBe('Copy Understand');
            await buttons[0].click();
            expect(env.copied).toEqual(['### Summary\nAdds token validation.']);
            resetCopyFlash(buttons[0]);

            const htmlOnlyEl = renderMessage({
                id: 2,
                kind: 'answer',
                goal: 'u',
                title: 'Study guide',
                content: '<html><body>guide</body></html>',
                html: true,
                artifact: { name: 'study-guide.html', label: 'Study guide' },
            }) as FakeNode;

            expect(htmlOnlyEl.querySelectorAll('.copy-btn').length).toBe(0);
        } finally {
            env.restore();
        }
    });

    test('renderMessage puts Copy buttons on completed Check report and each completed section', async () => {
        const env = makeFakeDom();
        try {
            const { renderMessage } = await loadStudy();
            const pendingEl = renderMessage({
                id: 3,
                kind: 'check',
                title: 'Check',
                pending: true,
                rows: [{ id: 'review', label: 'Code review', state: 'pending' }],
                skipped: [],
            }) as FakeNode;
            expect(pendingEl.querySelectorAll('.copy-btn').length).toBe(0);

            const doneEl = renderMessage({
                id: 4,
                kind: 'check',
                title: 'Check',
                pending: false,
                verdict: 'Ready to merge',
                rows: [
                    { id: 'review', label: 'Code review', state: 'done', content: 'Looks clean.' },
                    { id: 'security-audit', label: 'Security check', state: 'done', content: 'No issues found.' },
                ],
                skipped: [],
            }) as FakeNode;

            const buttons = doneEl.querySelectorAll('.copy-btn');
            // 1 for the full Check report in .msg-head + 1 per completed section row
            expect(buttons.length).toBe(3);
            expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
                'Copy Check report',
                'Copy Code review',
                'Copy Security check',
            ]);

            await buttons[0].click();
            await buttons[1].click();
            await buttons[2].click();
            expect(env.copied).toEqual([
                '**Verdict:** Ready to merge\n\n## Code review\n\nLooks clean.\n\n## Security check\n\nNo issues found.',
                'Looks clean.',
                'No issues found.',
            ]);
            for (const b of buttons) resetCopyFlash(b);
        } finally {
            env.restore();
        }
    });
});

describe('Viewer dialog copy button markup', () => {
    test('index.html exposes a copy button in the saved-result viewer header', () => {
        const html = readFileSync(join(srcWeb, 'index.html'), 'utf-8');
        expect(html).toContain('id="viewerCopy"');
        expect(html).toContain('data-icon="copy"');
    });
});
