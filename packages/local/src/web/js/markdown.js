// Markdown for model output. Builds DOM nodes directly, so raw HTML in the
// source is shown as text and never parsed. Links are limited to http(s),
// mailto and in-page anchors.

import { h } from './dom.js';

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/**
 * @param {string} source
 * @param {{ linkCode?: (code: string) => Node | null, headingBase?: number }} options
 *   linkCode turns an inline code span (e.g. `src/a.ts:12`) into a link when it names something on screen.
 */
export function renderMarkdown(source, options = {}) {
    const root = h('div', { class: 'md' });
    const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
    renderBlocks(lines, root, { headingBase: options.headingBase ?? 3, linkCode: options.linkCode });
    return root;
}

function isBlockStart(line, next) {
    return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line)
        || LIST_ITEM.test(line) || (line.includes('|') && next !== undefined && TABLE_DIVIDER.test(next));
}

function renderBlocks(lines, parent, ctx) {
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) { i++; continue; }

        const fence = line.match(FENCE);
        if (fence) {
            const marker = fence[1];
            const body = [];
            i++;
            while (i < lines.length && !lines[i].trim().startsWith(marker)) body.push(lines[i++]);
            i++;
            const code = h('code', {}, body.join('\n'));
            if (fence[2]) code.dataset.lang = fence[2];
            parent.append(h('pre', { tabindex: '0' }, code));
            continue;
        }

        const heading = line.match(HEADING);
        if (heading) {
            const level = Math.min(6, ctx.headingBase + heading[1].length - 1);
            parent.append(inline(h(`h${level}`), heading[2], ctx));
            i++;
            continue;
        }

        if (RULE.test(line)) {
            parent.append(h('hr'));
            i++;
            continue;
        }

        if (QUOTE.test(line)) {
            const body = [];
            while (i < lines.length && lines[i].trim() && QUOTE.test(lines[i])) body.push(lines[i++].replace(QUOTE, ''));
            const quote = h('blockquote');
            renderBlocks(body, quote, ctx);
            parent.append(quote);
            continue;
        }

        if (line.includes('|') && i + 1 < lines.length && TABLE_DIVIDER.test(lines[i + 1])) {
            i = renderTable(lines, i, parent, ctx);
            continue;
        }

        if (LIST_ITEM.test(line)) {
            i = renderList(lines, i, parent, ctx);
            continue;
        }

        const paragraph = [line.trim()];
        i++;
        while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i], lines[i + 1])) paragraph.push(lines[i++].trim());
        parent.append(inline(h('p'), paragraph.join('\n'), ctx));
    }
}

function splitRow(row) {
    let trimmed = row.trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
    return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

function renderTable(lines, start, parent, ctx) {
    const head = splitRow(lines[start]);
    const aligns = splitRow(lines[start + 1]).map((cell) => (
        cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : null
    ));
    let i = start + 2;
    const rows = [];
    while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(splitRow(lines[i++]));

    const cell = (tag, text, index) => {
        const el = inline(h(tag), text, ctx);
        if (aligns[index]) el.style.textAlign = aligns[index];
        return el;
    };
    const table = h('table', {},
        h('thead', {}, h('tr', {}, head.map((text, index) => cell('th', text, index)))),
        h('tbody', {}, rows.map((row) => h('tr', {}, head.map((_, index) => cell('td', row[index] ?? '', index))))),
    );
    parent.append(h('div', { class: 'md-table', tabindex: '0' }, table));
    return i;
}

function renderList(lines, start, parent, ctx) {
    const first = lines[start].match(LIST_ITEM);
    const indent = first[1].length;
    const ordered = /\d/.test(first[2]);
    const list = h(ordered ? 'ol' : 'ul');
    if (ordered) {
        const startAt = parseInt(first[2], 10);
        if (startAt !== 1) list.setAttribute('start', String(startAt));
    }

    let i = start;
    while (i < lines.length) {
        const match = lines[i].match(LIST_ITEM);
        if (!match || match[1].length < indent) {
            if (!lines[i].trim()) {
                const next = lines[i + 1];
                const nextMatch = next && next.match(LIST_ITEM);
                if (nextMatch && nextMatch[1].length >= indent) { i++; continue; }
            }
            if (!match && lines[i].trim() && /^\s+/.test(lines[i]) && list.lastElementChild) {
                list.lastElementChild.append(document.createTextNode(' '));
                inline(list.lastElementChild, lines[i].trim(), ctx);
                i++;
                continue;
            }
            break;
        }
        if (match[1].length > indent) {
            i = renderList(lines, i, list.lastElementChild || list, ctx);
            continue;
        }
        if (/\d/.test(match[2]) !== ordered) break;
        const item = h('li');
        const task = match[3].match(/^\[([ xX])\]\s+(.*)$/);
        if (task) {
            item.append(h('span', { class: 'md-task', 'aria-hidden': 'true' }, task[1].trim() ? '[x] ' : '[ ] '));
            inline(item, task[2], ctx);
        } else {
            inline(item, match[3], ctx);
        }
        list.append(item);
        i++;
    }
    parent.append(list);
    return i;
}

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(\*\*|__)(?=\S)([\s\S]*?\S)\5|(?<![\w*])(\*|_)(?=\S)([\s\S]*?\S)\7(?![\w*])|~~(?=\S)([\s\S]*?\S)~~|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/;

function safeHref(url) {
    const value = url.trim();
    if (/^(https?:|mailto:)/i.test(value)) return value;
    if (value.startsWith('#')) return value;
    return null;
}

function inline(parent, text, ctx) {
    let rest = text;
    while (rest) {
        const match = rest.match(INLINE);
        if (!match) {
            appendText(parent, rest);
            break;
        }
        if (match.index > 0) appendText(parent, rest.slice(0, match.index));
        const [whole, , code, linkText, linkUrl, , strong, , em, strike, autolink] = match;
        if (code !== undefined) {
            const value = code.replace(/^ (.*) $/, '$1');
            parent.append((ctx.linkCode && ctx.linkCode(value)) || h('code', {}, value));
        } else if (linkText !== undefined) {
            const href = safeHref(linkUrl);
            const el = href
                ? h('a', { href, ...(href.startsWith('#') ? {} : { target: '_blank', rel: 'noopener noreferrer' }) })
                : h('span');
            inline(el, linkText, ctx);
            parent.append(el);
        } else if (strong !== undefined) {
            parent.append(inline(h('strong'), strong, ctx));
        } else if (em !== undefined) {
            parent.append(inline(h('em'), em, ctx));
        } else if (strike !== undefined) {
            parent.append(inline(h('s'), strike, ctx));
        } else if (autolink !== undefined) {
            parent.append(h('a', { href: autolink, target: '_blank', rel: 'noopener noreferrer' }, autolink));
        }
        rest = rest.slice(match.index + whole.length);
    }
    return parent;
}

function appendText(parent, text) {
    const parts = text.split('\n');
    parts.forEach((part, index) => {
        if (index > 0) parent.append(h('br'));
        if (part) parent.append(document.createTextNode(part));
    });
}

/** Plain text of Markdown, for previews and screen-reader labels. */
export function markdownToPlain(source) {
    return String(source ?? '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/[#>*_`~|]/g, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}
