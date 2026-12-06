import type { ParsedDiff } from '@diffstudy/shared/git';

export interface Segment {
    text: string;
    color?: string;
    bold?: boolean;
    dim?: boolean;
    italic?: boolean;
    inverse?: boolean;
}

/** One terminal row once wrapped. */
export type StyledLine = Segment[];

const TAB = '    ';
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const segmenter = new Intl.Segmenter();

/**
 * Terminals disagree on the width of emoji followed by U+FE0F (⚙️, 🛡️), which
 * breaks row layout; without the selector they are one column everywhere.
 */
export function terminalSafe(text: string): string {
    return text.replace(/\uFE0F/g, '').replace(/\t/g, TAB);
}

const NARROW_SYMBOLS: Record<string, string> = { '✅': '✔', '❌': '✘', '⏳': '…', '⭐': '*' };

/**
 * Ink's layout grid counts wide symbols from the Basic Multilingual Plane
 * (✅, ❌, ⏳) as one column, which pushes a box's right border out of place.
 * Rows drawn inside a border use narrow stand-ins.
 */
export function boxSafe(text: string): string {
    return text.replace(/[\u2300-\u2bff]/g, (ch) => (Bun.stringWidth(ch) === 2 ? NARROW_SYMBOLS[ch] ?? '•' : ch));
}

/** Columns `text` takes in a terminal. */
export function textWidth(text: string): number {
    return PRINTABLE_ASCII.test(text) ? text.length : Bun.stringWidth(text);
}

function graphemes(text: string): string[] {
    return PRINTABLE_ASCII.test(text) ? text.split('') : Array.from(segmenter.segment(text), (s) => s.segment);
}

export function lineWidth(line: StyledLine): number {
    return line.reduce((sum, segment) => sum + textWidth(terminalSafe(segment.text)), 0);
}

/**
 * Cut a row to `width` columns with a trailing `…`. Ink's own truncation
 * miscounts wide emoji and can spill a row onto the next line, so every row
 * is fitted before Ink sees it.
 */
export function fitLine(line: StyledLine, width: number): StyledLine {
    if (lineWidth(line) <= width) return line;
    const out: StyledLine = [];
    let used = 0;
    for (const segment of line) {
        let text = '';
        for (const grapheme of graphemes(terminalSafe(segment.text))) {
            const w = textWidth(grapheme);
            if (used + w > width - 1) {
                if (text) out.push({ ...segment, text });
                out.push({ text: '…', dim: true });
                return out;
            }
            text += grapheme;
            used += w;
        }
        if (text) out.push({ ...segment, text });
    }
    return out;
}

function pushText(row: StyledLine, text: string, style: Omit<Segment, 'text'>): void {
    if (!text) return;
    const last = row[row.length - 1];
    if (last && last.color === style.color && last.bold === style.bold && last.dim === style.dim && last.italic === style.italic && last.inverse === style.inverse) {
        last.text += text;
    } else {
        row.push({ ...style, text });
    }
}

function styleOf(segment: Segment): Omit<Segment, 'text'> {
    const { text: _text, ...style } = segment;
    return style;
}

/**
 * Wrap a styled line to `width` columns. Continuation rows start with
 * `indent`. Word wrap breaks at spaces; `hard` breaks anywhere (for code).
 */
export function wrapStyled(line: StyledLine, width: number, options: { indent?: Segment; hard?: boolean } = {}): StyledLine[] {
    const max = Math.max(4, width);
    const indentWidth = options.indent ? textWidth(options.indent.text) : 0;
    const indent = options.indent && indentWidth < max - 2 ? options.indent : undefined;
    const rows: StyledLine[] = [];
    let row: StyledLine = [];
    let used = 0;
    let rowStart = 0;

    const newRow = () => {
        rows.push(row);
        row = indent ? [{ ...indent }] : [];
        used = rowStart = indent ? indentWidth : 0;
    };

    for (const segment of line) {
        const style = styleOf(segment);
        const text = terminalSafe(segment.text);
        const tokens = options.hard ? graphemes(text) : text.match(/\s+|\S+/g) ?? [];
        for (const token of tokens) {
            const tokenWidth = textWidth(token);
            const isSpace = !options.hard && /^\s+$/.test(token);
            if (isSpace && used === rowStart && rows.length > 0) continue;
            if (used + tokenWidth <= max) {
                pushText(row, token, style);
                used += tokenWidth;
                continue;
            }
            if (isSpace) {
                newRow();
                continue;
            }
            if (!options.hard && tokenWidth <= max - (indent ? indentWidth : 0) && used > rowStart) {
                newRow();
                pushText(row, token, style);
                used += tokenWidth;
                continue;
            }
            for (const grapheme of graphemes(token)) {
                const w = textWidth(grapheme);
                if (used + w > max && used > rowStart) newRow();
                pushText(row, grapheme, style);
                used += w;
            }
        }
    }
    rows.push(row);
    return rows;
}

const INLINE = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*\s][^*]*\*|\[[^\]]+\]\([^)\s]+\))/g;

/** Bold, inline code, italics and links inside one line of Markdown. */
export function parseInline(text: string, base: Omit<Segment, 'text'> = {}): StyledLine {
    const segments: StyledLine = [];
    for (const part of text.split(INLINE)) {
        if (!part) continue;
        if ((part.startsWith('**') && part.endsWith('**') && part.length > 4) || (part.startsWith('__') && part.endsWith('__') && part.length > 4)) {
            segments.push({ ...base, text: part.slice(2, -2), bold: true });
        } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
            segments.push({ ...base, text: part.slice(1, -1), color: 'yellow' });
        } else if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
            segments.push({ ...base, text: part.slice(1, -1), italic: true });
        } else if (part.startsWith('[')) {
            const match = part.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
            if (match) {
                segments.push({ ...base, text: match[1], color: 'cyan' });
                segments.push({ ...base, text: ` (${match[2]})`, dim: true });
            } else {
                segments.push({ ...base, text: part });
            }
        } else {
            segments.push({ ...base, text: part });
        }
    }
    return segments;
}

/**
 * Light Markdown for model answers: headings, bold, inline code, fenced code
 * blocks, lists, quotes and rules, wrapped to `width`.
 */
export function renderMarkdown(text: string, width: number, base: Omit<Segment, 'text'> = {}): StyledLine[] {
    const out: StyledLine[] = [];
    let inCode = false;

    for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
        const fence = raw.match(/^\s*```\s*([\w+-]*)/);
        if (fence) {
            if (!inCode && fence[1]) out.push([{ text: `  ${fence[1]}`, dim: true }]);
            inCode = !inCode;
            continue;
        }
        if (inCode) {
            const bar: Segment = { text: '│ ', dim: true };
            out.push(...wrapStyled([bar, { text: raw, color: 'cyan' }], width, { indent: bar, hard: true }));
            continue;
        }
        if (!raw.trim()) {
            out.push([]);
            continue;
        }

        const heading = raw.match(/^\s*(#{1,6})\s+(.*?)\s*#*\s*$/);
        if (heading) {
            const color = heading[1].length === 1 ? 'magenta' : heading[1].length === 2 ? 'cyan' : base.color;
            out.push(...wrapStyled(parseInline(heading[2], { ...base, color, bold: true }), width));
            continue;
        }
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) {
            out.push([{ text: '─'.repeat(Math.min(width, 40)), dim: true }]);
            continue;
        }
        const quote = raw.match(/^\s*>\s?(.*)$/);
        if (quote) {
            const bar: Segment = { text: '│ ', dim: true };
            out.push(...wrapStyled([bar, ...parseInline(quote[1], { ...base, italic: true })], width, { indent: bar }));
            continue;
        }
        const item = raw.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (item) {
            const depth = Math.min(Math.floor(item[1].replace(/\t/g, TAB).length / 2), 3);
            const bullet = /\d/.test(item[2]) ? item[2] : '•';
            const prefix = `${'  '.repeat(depth)}${bullet} `;
            out.push(...wrapStyled([{ text: prefix, color: 'gray' }, ...parseInline(item[3], base)], width, { indent: { text: ' '.repeat(prefix.length) } }));
            continue;
        }
        out.push(...wrapStyled(parseInline(raw, base), width));
    }
    return out;
}

/** Plain text wrapped to `width`, one style for every row. */
export function renderPlain(text: string, width: number, style: Omit<Segment, 'text'> = {}): StyledLine[] {
    return text.split('\n').flatMap((line) => (line ? wrapStyled([{ ...style, text: line }], width) : [[]]));
}

export function fileStatus(diff: ParsedDiff): { tag: string; color: string } {
    if (diff.isBinary) return { tag: 'BIN', color: 'magenta' };
    if (diff.isNew) return { tag: 'NEW', color: 'greenBright' };
    if (diff.isDeleted) return { tag: 'DEL', color: 'redBright' };
    if (diff.isRenamed) return { tag: 'REN', color: 'yellow' };
    return { tag: 'MOD', color: 'blue' };
}

export function filePath(diff: ParsedDiff): string {
    return diff.isRenamed && diff.oldFile !== diff.newFile ? `${diff.oldFile} → ${diff.newFile}` : (diff.isDeleted ? diff.oldFile : diff.newFile);
}

/** Every hunk and line of one file, wrapped to `width` with line numbers. */
export function buildFileRows(diff: ParsedDiff, width: number): StyledLine[] {
    const status = fileStatus(diff);
    const rows: StyledLine[] = wrapStyled([
        { text: `[${status.tag}] `, color: status.color, bold: true },
        { text: filePath(diff), bold: true },
        { text: '  ' },
        { text: `+${diff.additions}`, color: 'greenBright' },
        { text: '/', color: 'gray' },
        { text: `-${diff.deletions}`, color: 'redBright' },
    ], width, { hard: true });

    if (diff.isBinary) {
        rows.push([], [{ text: 'Binary file; contents not shown.', dim: true }]);
        return rows;
    }
    if (diff.contentOmitted) {
        rows.push([], [{
            text: diff.contentOmitted === 'too-large'
                ? 'New untracked file over 256 KB; DiffStudy did not read it.'
                : 'New untracked file past the first 300; DiffStudy did not read it.',
            dim: true,
        }]);
        return rows;
    }
    if (diff.hunks.length === 0) {
        rows.push([], [{ text: diff.isNew ? 'New empty file.' : 'No line changes (rename or mode change).', dim: true }]);
        return rows;
    }

    const maxLine = Math.max(1, ...diff.hunks.flatMap((hunk) => hunk.lines.map((line) => line.newLineNumber ?? line.oldLineNumber ?? 0)));
    const numberWidth = Math.max(3, String(maxLine).length);
    const gutter = ' '.repeat(numberWidth + 3);

    for (const hunk of diff.hunks) {
        rows.push([]);
        rows.push(...wrapStyled([{ text: hunk.header, color: 'cyan', dim: true }], width, { hard: true }));
        for (const line of hunk.lines) {
            const number = line.type === 'delete' ? line.oldLineNumber : line.newLineNumber;
            const sign = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
            const color = line.type === 'add' ? 'greenBright' : line.type === 'delete' ? 'redBright' : undefined;
            rows.push(...wrapStyled([
                { text: `${String(number ?? '').padStart(numberWidth)} `, dim: true },
                { text: `${sign} `, color },
                { text: line.content, color, dim: line.type === 'context' },
            ], width, { indent: { text: gutter }, hard: true }));
        }
    }
    return rows;
}

/** First visible index so `index` stays on screen in a list of `total` rows shown `height` at a time. */
export function windowStart(index: number, total: number, height: number): number {
    if (total <= height) return 0;
    return Math.max(0, Math.min(index - Math.floor(height / 2), total - height));
}
