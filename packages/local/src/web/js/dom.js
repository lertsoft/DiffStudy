// Small DOM helpers shared by every module. Text always goes in through
// textContent or createTextNode; nothing here builds HTML from strings.

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

/**
 * h('button', { class: 'btn', onclick }, 'Label', child)
 * Attributes starting with `on` become listeners; `false`/`null` attributes are skipped.
 */
export function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
        if (value === false || value === null || value === undefined) continue;
        if (key.startsWith('on') && typeof value === 'function') {
            el.addEventListener(key.slice(2), value);
        } else if (key === 'class') {
            el.className = value;
        } else if (key === 'dataset') {
            Object.assign(el.dataset, value);
        } else if (key === 'text') {
            el.textContent = value;
        } else if (value === true) {
            el.setAttribute(key, '');
        } else {
            el.setAttribute(key, String(value));
        }
    }
    append(el, children);
    return el;
}

export function append(el, children) {
    for (const child of children.flat(Infinity)) {
        if (child === null || child === undefined || child === false) continue;
        el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
}

export function clear(el) {
    while (el.firstChild) el.firstChild.remove();
    return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// One stroke family: 16px grid, 1.6 stroke, round caps.
const ICONS = {
    chevronDown: ['M4 6l4 4 4-4'],
    chevronLeft: ['M10 4L6 8l4 4'],
    chevronRight: ['M6 4l4 4-4 4'],
    close: ['M4 4l8 8', 'M12 4l-8 8'],
    swap: ['M3 5.5h9', 'M9.5 3l2.5 2.5L9.5 8', 'M13 10.5H4', 'M6.5 8L4 10.5 6.5 13'],
    external: ['M9 3h4v4', 'M13 3L7.5 8.5', 'M11 9.5V13H3V5h3.5'],
    download: ['M8 2.5v8', 'M4.5 7L8 10.5 11.5 7', 'M3 13.5h10'],
    copy: ['M5.5 5.5h7v7h-7z', 'M3.5 10.5v-7h7'],
    menu: ['M2.5 4.5h11', 'M2.5 8h11', 'M2.5 11.5h11'],
    more: ['M3.5 8h.01', 'M8 8h.01', 'M12.5 8h.01'],
    library: ['M3 2.5h3v11H3z', 'M7.5 2.5h3v11h-3z', 'M11.5 3.2l2.3.6-2.6 9.7-2.3-.6'],
    check: ['M3.5 8.5l3 3 6-7'],
    plus: ['M8 3v10', 'M3 8h10'],
    minus: ['M3 8h10'],
    arrowLeft: ['M13 8H3', 'M7 4L3 8l4 4'],
    arrowRight: ['M3 8h10', 'M9 4l4 4-4 4'],
    refresh: ['M13 3.5V7H9.5', 'M12.6 7A5 5 0 1 0 13 9.5'],
    alert: ['M8 2.5l6 11H2z', 'M8 6.5v3', 'M8 11.6h.01'],
    play: ['M5 3.5l7.5 4.5L5 12.5z'],
};

export function icon(name, { size = 16, label } = {}) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('class', 'icon');
    if (label) {
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', label);
    } else {
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('focusable', 'false');
    }
    for (const d of ICONS[name] || []) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', d);
        svg.append(path);
    }
    return svg;
}

/** Fill every `[data-icon]` placeholder in static markup. */
export function hydrateIcons(root = document) {
    for (const el of $$('[data-icon]', root)) {
        if (el.querySelector('svg.icon')) continue;
        el.prepend(icon(el.dataset.icon));
    }
}

export function spinner() {
    return h('span', { class: 'spinner', 'aria-hidden': 'true' });
}

let liveTimer = 0;
/** One short sentence for screen readers. Never long content. */
export function announce(message) {
    const live = document.getElementById('liveStatus');
    if (!live) return;
    live.textContent = '';
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { live.textContent = String(message).slice(0, 160); }, 30);
}

export async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const area = h('textarea', { class: 'visually-hidden', 'aria-hidden': 'true' });
        area.value = text;
        document.body.append(area);
        area.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch { ok = false; }
        area.remove();
        return ok;
    }
}

/** Flash a confirmation on a button without changing its width or role. */
export function confirmOn(button, text = 'Copied') {
    const label = button.querySelector('.btn-label') || button;
    const previous = label.textContent;
    label.textContent = text;
    button.disabled = true;
    setTimeout(() => {
        label.textContent = previous;
        button.disabled = false;
    }, 1400);
}

const copyFlash = new WeakMap();

/** Reset any active "Copied" confirmation on a button immediately. */
export function resetCopyFlash(button) {
    if (!button) return;
    const saved = copyFlash.get(button);
    if (!saved) return;
    clearTimeout(saved.timer);
    const label = button.querySelector('.btn-label');
    if (label && saved.labelText !== null) label.textContent = saved.labelText;
    const activeIcon = button.querySelector('svg.icon');
    if (activeIcon && saved.iconEl) activeIcon.replaceWith(saved.iconEl);
    button.classList.remove('is-copied');
    copyFlash.delete(button);
}

/** Flash a checkmark + "Copied" state on a copy button without disabling it. */
export function flashCopied(button, { text = 'Copied', duration = 1400 } = {}) {
    if (!button) return;
    const label = button.querySelector('.btn-label');
    const existing = copyFlash.get(button);
    if (existing) clearTimeout(existing.timer);
    const saved = existing || {
        labelText: label ? label.textContent : null,
        iconEl: button.querySelector('svg.icon'),
    };
    const size = saved.iconEl ? Number(saved.iconEl.getAttribute('width')) || 16 : 16;
    if (label) label.textContent = text;
    const currentIcon = button.querySelector('svg.icon');
    if (currentIcon) currentIcon.replaceWith(icon('check', { size }));
    button.classList.add('is-copied');
    saved.timer = setTimeout(() => resetCopyFlash(button), duration);
    copyFlash.set(button, saved);
}

/**
 * Compact copy button for LLM output text. Copies `text` (string or getter),
 * flashes a checkmark confirmation, and announces the result to screen readers.
 */
export function createCopyButton(getText, {
    label = 'Copy',
    ariaLabel = 'Copy text',
    announced = 'Copied to clipboard.',
    className = 'copy-btn',
    iconSize = 14,
} = {}) {
    const button = h('button', {
        type: 'button',
        class: className,
        'aria-label': ariaLabel,
        title: ariaLabel,
    }, icon('copy', { size: iconSize }), h('span', { class: 'btn-label' }, label));
    button.addEventListener('click', async () => {
        const value = typeof getText === 'function' ? getText() : getText;
        if (!value) return;
        if (await copyText(String(value))) {
            flashCopied(button);
            announce(announced);
        } else {
            announce('Could not copy to clipboard.');
        }
    });
    return button;
}

const numberFormat = new Intl.NumberFormat('en-US');
export const fmt = (n) => numberFormat.format(n || 0);

export function pad(n, total) {
    const width = Math.max(2, String(total).length);
    return String(n).padStart(width, '0');
}

export function relTime(input) {
    const date = new Date(input);
    const seconds = Math.round((Date.now() - date.getTime()) / 1000);
    if (!Number.isFinite(seconds)) return '';
    if (seconds < 60) return 'just now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.round(hours / 24);
    if (days < 14) return `${days} d ago`;
    return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function plural(n, word, many = `${word}s`) {
    return `${fmt(n)} ${n === 1 ? word : many}`;
}

export function isTypingTarget(el) {
    if (!el || el === document.body) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function download(filename, text, type = 'text/markdown;charset=utf-8') {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const link = h('a', { href: url, download: filename });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Notify interactive tutorials and observers of a user action in the workspace. */
export function emitEvent(type, detail = {}) {
    window.dispatchEvent(new CustomEvent('diffstudy:event', { detail: { type, ...detail } }));
}
