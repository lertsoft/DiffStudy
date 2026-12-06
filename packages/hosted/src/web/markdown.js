/**
 * Minimal Markdown renderer that builds DOM nodes.
 *
 * Model output is untrusted text. A general Markdown library returns an HTML
 * string, which then has to be assigned somewhere and sanitized correctly every
 * single time — one missed `innerHTML` is a stored-XSS bug served from our own
 * origin. This renderer never produces HTML text: it creates elements and sets
 * `textContent`, so there is no parse step for injected markup to survive.
 *
 * The trade-off is a deliberately small feature set. Raw HTML in the source is
 * shown as literal text rather than rendered.
 */

/** Only these URL schemes may appear in a rendered link. */
const SAFE_URL = /^(https?:\/\/|mailto:|#|\/)/i;

/**
 * @param {string} source
 * @returns {DocumentFragment}
 */
export function renderMarkdown(source) {
    const fragment = document.createDocumentFragment();
    if (typeof source !== 'string' || source.length === 0) return fragment;

    const lines = source.replace(/\r\n?/g, '\n').split('\n');
    let index = 0;

    while (index < lines.length) {
        const line = lines[index];

        if (line.trim() === '') {
            index++;
            continue;
        }

        const fence = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9+#._-]*)\s*$/.exec(line);
        if (fence) {
            const [, marker, language] = fence;
            const body = [];
            index++;
            while (index < lines.length && !new RegExp(`^\\s{0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[index])) {
                body.push(lines[index]);
                index++;
            }
            index++;
            fragment.appendChild(buildCodeBlock(body.join('\n'), language));
            continue;
        }

        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
            const element = document.createElement(`h${heading[1].length}`);
            appendInline(element, heading[2].trim());
            fragment.appendChild(element);
            index++;
            continue;
        }

        if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
            fragment.appendChild(document.createElement('hr'));
            index++;
            continue;
        }

        if (/^\s{0,3}>/.test(line)) {
            const quoted = [];
            while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
                quoted.push(lines[index].replace(/^\s{0,3}>\s?/, ''));
                index++;
            }
            const blockquote = document.createElement('blockquote');
            blockquote.appendChild(renderMarkdown(quoted.join('\n')));
            fragment.appendChild(blockquote);
            continue;
        }

        const listMatch = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line);
        if (listMatch) {
            const ordered = /\d/.test(listMatch[2]);
            const list = document.createElement(ordered ? 'ol' : 'ul');

            while (index < lines.length) {
                const itemMatch = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(lines[index]);
                if (!itemMatch) break;
                if (/\d/.test(itemMatch[2]) !== ordered) break;

                const item = document.createElement('li');
                const parts = [itemMatch[3]];
                index++;

                // Continuation lines belong to the current item until a blank
                // line or the next bullet.
                while (
                    index < lines.length
                    && lines[index].trim() !== ''
                    && !/^(\s*)([-*+]|\d{1,9}[.)])\s+/.test(lines[index])
                    && !/^\s{0,3}(`{3,}|~{3,})/.test(lines[index])
                    && !/^(#{1,6})\s+/.test(lines[index])
                ) {
                    parts.push(lines[index].trim());
                    index++;
                }

                appendInline(item, parts.join(' '));
                list.appendChild(item);
            }

            fragment.appendChild(list);
            continue;
        }

        const paragraph = [];
        while (
            index < lines.length
            && lines[index].trim() !== ''
            && !/^\s{0,3}(`{3,}|~{3,})/.test(lines[index])
            && !/^(#{1,6})\s+/.test(lines[index])
            && !/^\s{0,3}>/.test(lines[index])
            && !/^(\s*)([-*+]|\d{1,9}[.)])\s+/.test(lines[index])
        ) {
            paragraph.push(lines[index].trim());
            index++;
        }

        const element = document.createElement('p');
        appendInline(element, paragraph.join(' '));
        fragment.appendChild(element);
    }

    return fragment;
}

function buildCodeBlock(code, language) {
    const pre = document.createElement('pre');
    const element = document.createElement('code');
    if (language) element.className = `language-${language.toLowerCase().replace(/[^a-z0-9+#._-]/g, '')}`;
    element.textContent = code;
    pre.appendChild(element);
    return pre;
}

/**
 * Inline formatting. The scanner walks the string once and emits text nodes for
 * everything it does not recognize, so unmatched markers survive as literal
 * characters instead of swallowing the rest of the line.
 *
 * @param {HTMLElement} parent
 * @param {string} text
 */
function appendInline(parent, text) {
    let cursor = 0;

    const patterns = [
        // Inline code first: its contents must not be reinterpreted.
        { re: /`([^`]+)`/g, build: (match) => wrap('code', match[1]) },
        { re: /!\[([^\]]*)\]\(([^)\s]+)\)/g, build: (match) => buildImage(match[1], match[2]) },
        { re: /\[([^\]]+)\]\(([^)\s]+)\)/g, build: (match) => buildLink(match[1], match[2]) },
        { re: /\*\*([^*]+)\*\*/g, build: (match) => wrapInline('strong', match[1]) },
        { re: /__([^_]+)__/g, build: (match) => wrapInline('strong', match[1]) },
        { re: /(?<![*\w])\*([^*\n]+)\*(?!\*)/g, build: (match) => wrapInline('em', match[1]) },
        { re: /~~([^~]+)~~/g, build: (match) => wrapInline('del', match[1]) },
    ];

    while (cursor < text.length) {
        let best = null;

        for (const pattern of patterns) {
            pattern.re.lastIndex = cursor;
            const match = pattern.re.exec(text);
            if (match && (best === null || match.index < best.match.index)) {
                best = { match, pattern };
            }
        }

        if (!best) {
            parent.appendChild(document.createTextNode(text.slice(cursor)));
            return;
        }

        if (best.match.index > cursor) {
            parent.appendChild(document.createTextNode(text.slice(cursor, best.match.index)));
        }

        const node = best.pattern.build(best.match);
        if (node) parent.appendChild(node);
        else parent.appendChild(document.createTextNode(best.match[0]));

        cursor = best.match.index + best.match[0].length;
    }
}

function wrap(tag, content) {
    const element = document.createElement(tag);
    element.textContent = content;
    return element;
}

function wrapInline(tag, content) {
    const element = document.createElement(tag);
    appendInline(element, content);
    return element;
}

function buildLink(label, href) {
    if (!SAFE_URL.test(href)) return null;

    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.textContent = label;
    if (/^https?:/i.test(href)) {
        anchor.target = '_blank';
        // `noopener` keeps the opened page from reaching back through
        // `window.opener`; `noreferrer` stops leaking the viewed repository.
        anchor.rel = 'noopener noreferrer';
    }
    return anchor;
}

/**
 * Images are rendered as links rather than `<img>`.
 *
 * An `<img>` from model output is an outbound request to a URL the model chose,
 * which leaks that a visitor is viewing a particular diff to an arbitrary third
 * party. The CSP would block it anyway; this makes the intent explicit.
 */
function buildImage(alt, href) {
    if (!SAFE_URL.test(href)) return null;
    const anchor = buildLink(alt || href, href);
    if (anchor) anchor.classList.add('md-image-link');
    return anchor;
}
