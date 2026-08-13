/**
 * Tests for the hosted client's Markdown renderer.
 *
 * The renderer's job is to display untrusted text — model output and pull
 * request bodies written by anyone — without ever producing HTML that a parser
 * will interpret. These tests assert that property directly by serializing the
 * resulting DOM and checking that injected markup came out as visible text.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

let renderMarkdown: (source: string) => DocumentFragment;

beforeAll(async () => {
    GlobalRegistrator.register();
    ({ renderMarkdown } = await import('../src/hosted/web/markdown.js'));
});

afterAll(async () => {
    await GlobalRegistrator.unregister();
});

/** Serialize a rendered fragment so assertions can inspect the markup. */
function html(source: string): string {
    const host = document.createElement('div');
    host.appendChild(renderMarkdown(source));
    return host.innerHTML;
}

function text(source: string): string {
    const host = document.createElement('div');
    host.appendChild(renderMarkdown(source));
    return host.textContent ?? '';
}

/**
 * Inspect the produced elements rather than the serialized string.
 *
 * Escaped source text legitimately contains sequences like `onerror=` as visible
 * characters; what matters is that no element or attribute was actually created,
 * which only the DOM can answer.
 */
function elements(source: string): { tags: string[]; attributes: string[] } {
    const host = document.createElement('div');
    host.appendChild(renderMarkdown(source));

    const tags: string[] = [];
    const attributes: string[] = [];
    for (const element of host.querySelectorAll('*')) {
        tags.push(element.tagName.toLowerCase());
        for (const attribute of element.attributes) attributes.push(attribute.name.toLowerCase());
    }
    return { tags, attributes };
}

describe('block rendering', () => {
    test('paragraphs', () => {
        expect(html('Hello world')).toBe('<p>Hello world</p>');
    });

    test('consecutive lines join into one paragraph', () => {
        expect(html('one\ntwo')).toBe('<p>one two</p>');
    });

    test('a blank line starts a new paragraph', () => {
        expect(html('one\n\ntwo')).toBe('<p>one</p><p>two</p>');
    });

    test('headings at every level', () => {
        for (let level = 1; level <= 6; level++) {
            expect(html(`${'#'.repeat(level)} Title`)).toBe(`<h${level}>Title</h${level}>`);
        }
    });

    test('seven hashes is not a heading', () => {
        expect(html('####### Title')).toContain('<p>');
    });

    test('unordered lists', () => {
        expect(html('- one\n- two')).toBe('<ul><li>one</li><li>two</li></ul>');
        expect(html('* one\n* two')).toBe('<ul><li>one</li><li>two</li></ul>');
    });

    test('ordered lists', () => {
        expect(html('1. one\n2. two')).toBe('<ol><li>one</li><li>two</li></ol>');
    });

    test('a list item continuation line stays in the item', () => {
        expect(html('- first line\n  second line\n- next')).toBe(
            '<ul><li>first line second line</li><li>next</li></ul>',
        );
    });

    test('switching list type starts a new list', () => {
        const output = html('- bullet\n1. number');
        expect(output).toContain('<ul>');
        expect(output).toContain('<ol>');
    });

    test('fenced code blocks preserve content verbatim', () => {
        expect(html('```\nline one\nline two\n```')).toBe('<pre><code>line one\nline two</code></pre>');
    });

    test('a code fence records its language as a class', () => {
        expect(html('```typescript\nconst x = 1;\n```')).toContain('class="language-typescript"');
    });

    test('tilde fences work too', () => {
        expect(html('~~~\ncode\n~~~')).toBe('<pre><code>code</code></pre>');
    });

    test('an unterminated fence still renders its content', () => {
        expect(html('```\nunclosed')).toBe('<pre><code>unclosed</code></pre>');
    });

    test('blockquotes', () => {
        expect(html('> quoted')).toBe('<blockquote><p>quoted</p></blockquote>');
    });

    test('horizontal rules', () => {
        expect(html('---')).toBe('<hr>');
        expect(html('***')).toBe('<hr>');
    });

    test('empty and non-string input render nothing', () => {
        expect(html('')).toBe('');
        expect(html(null as never)).toBe('');
        expect(html(undefined as never)).toBe('');
    });
});

describe('inline rendering', () => {
    test('bold, italic, strikethrough, and code', () => {
        expect(html('**bold**')).toBe('<p><strong>bold</strong></p>');
        expect(html('__bold__')).toBe('<p><strong>bold</strong></p>');
        expect(html('*italic*')).toBe('<p><em>italic</em></p>');
        expect(html('~~gone~~')).toBe('<p><del>gone</del></p>');
        expect(html('`code`')).toBe('<p><code>code</code></p>');
    });

    test('nested emphasis inside bold', () => {
        expect(html('**bold and `code`**')).toContain('<code>code</code>');
    });

    // Inline code must not have its contents reinterpreted.
    test('markup inside inline code stays literal', () => {
        expect(html('`**not bold**`')).toBe('<p><code>**not bold**</code></p>');
    });

    test('unmatched markers survive as literal text', () => {
        expect(text('a * b')).toBe('a * b');
        expect(text('**unclosed')).toBe('**unclosed');
        expect(text('a_b_c')).toContain('a');
    });

    test('links to allowed schemes render as anchors', () => {
        expect(html('[docs](https://example.com)')).toContain('href="https://example.com"');
        expect(html('[mail](mailto:a@b.com)')).toContain('href="mailto:a@b.com"');
        expect(html('[rel](/owner/repo)')).toContain('href="/owner/repo"');
        expect(html('[anchor](#section)')).toContain('href="#section"');
    });

    // Without noopener the opened page can reach back through window.opener;
    // without noreferrer it learns which repository is being read.
    test('external links get noopener and noreferrer', () => {
        const output = html('[docs](https://example.com)');
        expect(output).toContain('rel="noopener noreferrer"');
        expect(output).toContain('target="_blank"');
    });
});

describe('injection resistance', () => {
    test('script tags become visible text, not elements', () => {
        const output = html('<script>alert(1)</script>');
        expect(output).not.toContain('<script>');
        expect(output).toContain('&lt;script&gt;');
        expect(text('<script>alert(1)</script>')).toContain('<script>alert(1)</script>');
    });

    test('event handler attributes cannot be introduced', () => {
        const { tags, attributes } = elements('<img src=x onerror="alert(1)">');

        expect(tags).not.toContain('img');
        expect(attributes.filter((name) => name.startsWith('on'))).toHaveLength(0);
        // The source is still shown to the reader, as inert text.
        expect(text('<img src=x onerror="alert(1)">')).toContain('onerror');
    });

    test('no rendered element ever carries an event handler', () => {
        const hostile = [
            '**bold onclick="x"**',
            '[link](https://example.com "onmouseover=alert(1)")',
            '<div onload="alert(1)">text</div>',
            '<svg onload="alert(1)"></svg>',
        ].join('\n\n');

        expect(elements(hostile).attributes.filter((name) => name.startsWith('on'))).toHaveLength(0);
    });

    test('iframes, objects, and svg cannot be introduced', () => {
        for (const [source, tag] of [
            ['<iframe src="https://evil.example"></iframe>', 'iframe'],
            ['<object data="x"></object>', 'object'],
            ['<svg><use href="#x"/></svg>', 'svg'],
            ['<form action="https://evil.example"></form>', 'form'],
            ['<style>body{display:none}</style>', 'style'],
        ] as const) {
            expect(elements(source).tags).not.toContain(tag);
        }
    });

    /**
     * The full set of elements the renderer is allowed to produce. Anything new
     * appearing here should be a deliberate decision, not a side effect.
     */
    test('only a known-safe set of elements is ever produced', () => {
        const allowed = new Set([
            'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
            'ul', 'ol', 'li', 'pre', 'code', 'blockquote', 'hr',
            'strong', 'em', 'del', 'a',
        ]);

        const source = [
            '# Heading',
            '- item **bold** `code` [link](https://example.com)',
            '1. ordered ~~struck~~ *italic*',
            '> quote',
            '---',
            '```js\ncode\n```',
            '<script>alert(1)</script>',
            '<img src=x onerror=alert(1)>',
            '![img](https://example.com/x.png)',
        ].join('\n\n');

        for (const tag of elements(source).tags) {
            expect(allowed).toContain(tag);
        }
    });

    // A link is the one place the renderer emits a URL from untrusted input.
    test('dangerous link schemes are refused and shown literally', () => {
        for (const href of [
            'javascript:alert(1)',
            'JaVaScRiPt:alert(1)',
            'data:text/html,<script>alert(1)</script>',
            'vbscript:msgbox(1)',
            'file:///etc/passwd',
        ]) {
            const output = html(`[click](${href})`);
            expect(output).not.toContain('href=');
            expect(output).toContain('[click]');
        }
    });

    /**
     * Images are rendered as links rather than `<img>`: an image from model
     * output is an outbound request to a URL the model chose, which tells that
     * host a visitor is reading a particular diff.
     */
    test('images render as links, never as img elements', () => {
        const output = html('![alt](https://tracker.example/pixel.png)');
        expect(output.toLowerCase()).not.toContain('<img');
        expect(output).toContain('md-image-link');
    });

    test('image links with a dangerous scheme are refused', () => {
        expect(html('![x](javascript:alert(1))')).not.toContain('href=');
    });

    test('HTML in a fenced code block stays inside the code element', () => {
        const output = html('```\n<script>alert(1)</script>\n```');
        expect(output).toContain('<pre><code>');
        expect(output).not.toContain('<script>');
    });

    test('HTML in a heading is escaped', () => {
        expect(html('# <script>alert(1)</script>')).not.toContain('<script>');
    });

    test('HTML entities in the source are not double-decoded into markup', () => {
        expect(text('&lt;script&gt;')).toBe('&lt;script&gt;');
    });

    test('a link label containing markup is escaped', () => {
        const output = html('[<script>alert(1)</script>](https://example.com)');
        expect(output).not.toContain('<script>');
        expect(output).toContain('href="https://example.com"');
    });
});

describe('realistic model output', () => {
    test('renders a full explanation without producing raw markup', () => {
        const answer = [
            '## Summary',
            '',
            'This change **refactors** the `parseDiff` function.',
            '',
            '### Findings',
            '',
            '1. The loop now exits early, which fixes the off-by-one.',
            '2. Error handling was moved into `handleError`.',
            '',
            '```typescript',
            'if (!diff) return [];',
            '```',
            '',
            '> Note: verify the test coverage.',
            '',
            'See the [docs](https://example.com/docs) for detail.',
        ].join('\n');

        const output = html(answer);

        expect(output).toContain('<h2>Summary</h2>');
        expect(output).toContain('<strong>refactors</strong>');
        expect(output).toContain('<code>parseDiff</code>');
        expect(output).toContain('<ol>');
        expect(output).toContain('class="language-typescript"');
        expect(output).toContain('<blockquote>');
        expect(output).toContain('href="https://example.com/docs"');
    });
});
