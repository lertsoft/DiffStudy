/**
 * DiffStudy hosted client.
 *
 * Three rules hold throughout this file:
 *
 * 1. No `innerHTML`. Everything is built with `createElement` / `createElementNS`
 *    and `textContent`, so repository names, commit messages, branch names, and
 *    model output cannot become markup. All of those are attacker-controllable
 *    on a public service.
 * 2. Navigation goes through the History API against real, shareable URLs that
 *    mirror GitHub's, because pasting a URL is the product.
 * 3. Large diffs render incrementally and collapse by default. A 300-file diff
 *    rendered eagerly locks the main thread for seconds.
 */

import { renderMarkdown } from './markdown.js';
import { renderHunksIncrementally, reorderFileList } from './rendering.js';

const main = document.getElementById('main');
const repoSwitcher = document.getElementById('repoSwitcher');
const repoInput = document.getElementById('repoInput');
const themeToggle = document.getElementById('themeToggle');
const helpToggle = document.getElementById('helpToggle');
const helpDialog = document.getElementById('helpDialog');
const helpClose = document.getElementById('helpClose');
const githubLink = document.getElementById('githubLink');
const authChrome = document.getElementById('authChrome');

export const QUICK_PROMPTS = [
    {
        label: '1-min walkthrough',
        prompt: 'Explain this diff in plain language: give the goal in one sentence, the top three files to read first in order, and every user-visible behavior change with file/hunk citations.',
    },
    {
        label: 'Hunt bugs & edge cases',
        prompt: 'Review this diff strictly for concrete bugs, regressions, edge cases, race conditions, or error-handling gaps. Rank by severity (Critical, Important, Minor) and cite exact files and hunks.',
    },
    {
        label: 'Draft PR description',
        prompt: 'Draft a clear PR title and short Markdown description with Summary, Key Changes, and Verification sections grounded strictly in this diff.',
    },
    {
        label: 'Suggest test plan',
        prompt: 'Propose up to four high-signal tests for changed behavior and failure paths in this diff (setup, action, expected result) and cite the motivating hunks.',
    },
];

export const RECENT_REPOS_KEY = 'diffstudy.recentRepos';
export const THEME_KEY = 'diffstudy.theme';
/** Pre-rename keys, read once so returning visitors keep their preferences. */
const LEGACY_KEYS = {
    [RECENT_REPOS_KEY]: 'difflearn.recentRepos',
    [THEME_KEY]: 'difflearn.theme',
};
const MAX_RECENT_REPOS = 8;

/** Files with more changed lines than this start collapsed. */
const AUTO_COLLAPSE_LINES = 300;
/** Files rendered eagerly before the rest are deferred to idle time. */
const EAGER_FILE_COUNT = 5;

const SVG_NS = 'http://www.w3.org/2000/svg';

let meta = null;
let session = null;
let sessionEpoch = 0;
let currentRequest = null;
/** Latest neighbor payload for keyboard stepper shortcuts. */
let currentNeighbors = null;
/** Active Wayfinding route controller for the currently displayed diff. */
let currentRouteState = null;
/** A highlight clicked before its deferred file card has rendered. */
let pendingFileScroll = null;

// ------------------------------------------------------------------ utilities

function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);

    for (const [key, value] of Object.entries(props)) {
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key === 'aria') {
            for (const [name, ariaValue] of Object.entries(value)) node.setAttribute(`aria-${name}`, ariaValue);
        } else if (key in node) node[key] = value;
        else node.setAttribute(key, value);
    }

    for (const child of [].concat(children)) {
        if (child === null || child === undefined || child === false) continue;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }

    return node;
}

function chevronSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');

    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M4.5 6.25 8 9.75l3.5-3.5');
    svg.appendChild(path);
    return svg;
}

function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
}

/**
 * Split a repository-relative path into directory prefix and file name so the
 * station title can quiet the directory and weight the file name.
 */
function splitFilePath(path) {
    const value = String(path ?? '');
    const slash = value.lastIndexOf('/');
    if (slash === -1) return { dir: '', base: value };
    return { dir: value.slice(0, slash + 1), base: value.slice(slash + 1) };
}

/**
 * Read a stored preference, adopting the pre-rename key when the current one is
 * absent.
 *
 * The legacy entry is only removed after the value has been written back under
 * the new key, so a storage quota failure leaves the old value recoverable
 * instead of dropping it.
 */
export function readStored(key) {
    let value = null;
    try {
        value = localStorage.getItem(key);
    } catch {
        return null;
    }
    if (value !== null) return value;

    const legacyKey = LEGACY_KEYS[key];
    if (!legacyKey) return null;

    try {
        const legacy = localStorage.getItem(legacyKey);
        if (legacy === null) return null;

        localStorage.setItem(key, legacy);
        localStorage.removeItem(legacyKey);
        return legacy;
    } catch {
        return null;
    }
}

function formatNumber(value) {
    return typeof value === 'number' ? value.toLocaleString() : '—';
}

function relativeTime(iso) {
    if (!iso) return '';
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return '';

    const seconds = Math.round((Date.now() - then) / 1000);
    const units = [
        [60, 'second'],
        [60, 'minute'],
        [24, 'hour'],
        [7, 'day'],
        [4.348, 'week'],
        [12, 'month'],
        [Number.POSITIVE_INFINITY, 'year'],
    ];

    let value = seconds;
    for (const [step, unit] of units) {
        if (Math.abs(value) < step) {
            return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(-Math.round(value), unit);
        }
        value /= step;
    }
    return '';
}

// ----------------------------------------------------------------- API client

class ApiError extends Error {
    constructor(code, message, status) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

async function api(path, options = {}) {
    let response;
    try {
        response = await fetch(path, {
            ...options,
            headers: { accept: 'application/json', ...(options.headers ?? {}) },
        });
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        throw new ApiError('offline', 'Could not reach DiffStudy. Check your connection.', 0);
    }

    let body = null;
    try {
        body = await response.json();
    } catch {
        body = null;
    }

    if (!response.ok) {
        const code = body?.error?.code ?? 'internal';
        const message = body?.error?.message ?? 'Something went wrong.';
        throw new ApiError(code, message, response.status);
    }

    return body;
}

// -------------------------------------------------------------- recent repos

export function readRecentRepos() {
    try {
        const raw = readStored(RECENT_REPOS_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry?.fullName === 'string') : [];
    } catch {
        return [];
    }
}

function rememberRepo(owner, repo) {
    const fullName = `${owner}/${repo}`;
    try {
        const existing = readRecentRepos().filter((entry) => entry.fullName !== fullName);
        existing.unshift({ fullName, visitedAt: Date.now() });
        localStorage.setItem(RECENT_REPOS_KEY, JSON.stringify(existing.slice(0, MAX_RECENT_REPOS)));
    } catch {
        // A full or disabled storage quota must not break navigation.
    }
}

// -------------------------------------------------------------------- routing

function parsePath(pathname) {
    const segments = pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (segments.length === 0) return { kind: 'home' };

    const [owner, repo, section, ...rest] = segments;
    if (!owner || !repo) return { kind: 'unsupported' };

    if (!section) return { kind: 'repo', owner, repo };
    if ((section === 'pull' || section === 'pulls') && rest.length === 1) {
        return { kind: 'pull', owner, repo, number: Number(rest[0]) };
    }
    if (section === 'commit' && rest.length === 1) {
        return { kind: 'commit', owner, repo, sha: rest[0] };
    }
    if (section === 'compare' && rest.length >= 1) {
        const spec = rest.join('/');
        const separator = spec.includes('...') ? '...' : '..';
        const parts = spec.split(separator);
        if (parts.length === 2) {
            return { kind: 'compare', owner, repo, base: parts[0], head: parts[1], separator };
        }
    }

    return { kind: 'unsupported' };
}

function encodeRefPath(ref) {
    return ref.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

function navigate(path, { replace = false } = {}) {
    if (replace) history.replaceState({}, '', path);
    else history.pushState({}, '', path);
    render();
}

document.addEventListener('click', (event) => {
    const anchor = event.target.closest('a[data-route]');
    if (!anchor) return;
    // Let the browser handle modified clicks so "open in new tab" still works.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;

    event.preventDefault();
    const href = anchor.getAttribute('href');
    if (!href) return;

    // Compare the whole target, query included. The repository tabs differ only
    // by `?tab=`, so comparing against the pathname alone made the Pull requests
    // tab — whose href carries no query — look like the current location, and it
    // could never be clicked back to from another tab.
    const target = new URL(href, location.href);
    if (target.pathname + target.search !== location.pathname + location.search) {
        navigate(target.pathname + target.search);
    }
});

window.addEventListener('popstate', () => render());

repoSwitcher?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = repoInput?.value.trim();
    if (!value) return;

    try {
        const resolved = await api(`/api/v1/resolve?url=${encodeURIComponent(value)}`);
        repoInput.value = '';
        navigate(resolved.path);
    } catch (error) {
        showSwitcherError(error instanceof ApiError ? error.message : 'That URL could not be read.');
    }
});

function showSwitcherError(message) {
    if (!repoInput || !repoSwitcher) return;
    repoInput.setAttribute('aria-invalid', 'true');
    repoInput.classList.add('invalid');
    let hint = document.getElementById('switcherError');
    if (!hint) {
        hint = el('p', { class: 'switcher-error', id: 'switcherError', role: 'alert' });
        repoSwitcher.appendChild(hint);
    }
    hint.textContent = message;
    setTimeout(() => {
        repoInput.removeAttribute('aria-invalid');
        repoInput.classList.remove('invalid');
        hint?.remove();
    }, 6000);
}

// --------------------------------------------------------------------- theme

function effectiveTheme() {
    const explicit = document.documentElement.dataset.theme;
    if (explicit === 'light' || explicit === 'dark') return explicit;
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
    }
    return 'light';
}

function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    try {
        localStorage.setItem(THEME_KEY, theme);
    } catch {
        // Theme preference is cosmetic; ignore storage failures.
    }
}

themeToggle?.addEventListener('click', () => {
    applyTheme(effectiveTheme() === 'light' ? 'dark' : 'light');
});

function openHelpDialog() {
    if (!helpDialog) return;
    if (helpDialog.open) return;
    if (typeof helpDialog.showModal === 'function') helpDialog.showModal();
    else helpDialog.open = true;
}

function closeHelpDialog() {
    if (!helpDialog) return;
    if (typeof helpDialog.close === 'function') helpDialog.close();
    else helpDialog.open = false;
}

helpToggle?.addEventListener('click', openHelpDialog);
helpClose?.addEventListener('click', closeHelpDialog);
helpDialog?.addEventListener('click', (event) => {
    if (event.target === helpDialog) closeHelpDialog();
});

async function loadSession() {
    const epoch = ++sessionEpoch;
    let nextSession;
    try {
        nextSession = await api('/api/v1/session');
    } catch {
        nextSession = { signedIn: false, authEnabled: false };
    }
    if (epoch !== sessionEpoch) return;
    session = nextSession;
    renderAuthChrome();
}

function renderAuthChrome() {
    if (!authChrome) return;
    clear(authChrome);

    if (!session?.authEnabled) {
        authChrome.hidden = true;
        return;
    }

    authChrome.hidden = false;

    if (!session.signedIn) {
        authChrome.appendChild(el('a', {
            class: 'button button-small',
            href: `/auth/login?return_to=${encodeURIComponent(location.pathname + location.search)}`,
            text: 'Sign in',
        }));
        return;
    }

    const menu = el('details', { class: 'auth-menu' });
    const summary = el('summary', {
        class: 'auth-avatar',
        text: session.viewer?.initials ?? '?',
        aria: { label: `Signed in as ${session.viewer?.displayName ?? 'user'}` },
    });
    const panel = el('div', { class: 'auth-menu-panel' }, [
        el('p', { class: 'auth-menu-name', text: session.viewer?.displayName ?? 'Signed in' }),
        el('p', { class: 'auth-menu-email', text: session.viewer?.email ?? '' }),
    ]);

    if (!session.github?.connected || session.github?.needsReauthorization) {
        panel.appendChild(el('a', {
            class: 'button button-small button-primary',
            href: `/auth/github/connect?return_to=${encodeURIComponent(location.pathname + location.search)}`,
            text: session.github?.needsReauthorization ? 'Reconnect GitHub' : 'Connect GitHub',
        }));
    }

    const logoutButton = el('button', { type: 'button', class: 'button button-small button-ghost', text: 'Sign out' });
    logoutButton.addEventListener('click', async () => {
        sessionEpoch++;
        await fetch(`/auth/logout?return_to=${encodeURIComponent('/')}`, { method: 'POST' });
        location.assign('/');
    });
    panel.appendChild(logoutButton);

    menu.appendChild(summary);
    menu.appendChild(panel);
    authChrome.appendChild(menu);
}

// ------------------------------------------------------------- shared pieces

function stateBlock({ title, body, tone = 'info', actions = [] }) {
    return el('section', { class: `state-block state-${tone}`, role: tone === 'error' ? 'alert' : 'status' }, [
        el('h2', { text: title }),
        body ? el('p', { text: body }) : null,
        actions.length ? el('div', { class: 'state-actions' }, actions) : null,
    ]);
}

function skeleton(rows = 6) {
    return el(
        'div',
        { class: 'skeleton', aria: { hidden: 'true' } },
        Array.from({ length: rows }, () => el('div', { class: 'skeleton-row' })),
    );
}

function statPill(additions, deletions) {
    return el('span', { class: 'stat-pill' }, [
        el('span', { class: 'stat-add', text: `+${formatNumber(additions)}` }),
        el('span', { class: 'stat-del', text: `−${formatNumber(deletions)}` }),
    ]);
}

function repoHeader(route, repo, activeTab) {
    const base = `/${route.owner}/${route.repo}`;
    const tabs = [
        { id: 'pulls', label: 'Pull requests', href: base },
        { id: 'commits', label: 'Commits', href: `${base}?tab=commits` },
        { id: 'branches', label: 'Branches', href: `${base}?tab=branches` },
    ];

    return el('header', { class: 'repo-header' }, [
        el('div', { class: 'repo-title' }, [
            el('h1', {}, [
                el('a', { href: `/${route.owner}`, class: 'repo-owner', text: route.owner, 'data-route': '' }),
                el('span', { class: 'repo-sep', text: '/' }),
                el('a', { href: base, class: 'repo-name', text: route.repo, 'data-route': '' }),
            ]),
            repo?.isArchived ? el('span', { class: 'badge badge-warning', text: 'Archived' }) : null,
            repo?.isFork ? el('span', { class: 'badge', text: 'Fork' }) : null,
        ]),
        repo?.description ? el('p', { class: 'repo-description', text: repo.description }) : null,
        el(
            'nav',
            { class: 'repo-tabs', aria: { label: 'Repository sections' } },
            tabs.map((tab) => el('a', {
                href: tab.href,
                class: tab.id === activeTab ? 'tab active' : 'tab',
                text: tab.label,
                'data-route': '',
                aria: { current: tab.id === activeTab ? 'page' : 'false' },
            })),
        ),
    ]);
}

function truncationNotice(truncation) {
    if (!truncation?.truncated) return null;

    const explanations = {
        bytes: 'the diff exceeded the size DiffStudy will fetch',
        files: 'it changes more files than DiffStudy will render at once',
        lines: 'it changes more lines than DiffStudy will render at once',
        file_bytes: 'one file was larger than the per-file limit',
    };

    const reasons = (truncation.reasons ?? []).map((reason) => explanations[reason] ?? reason);
    const omitted = truncation.omittedFiles
        ? ` ${formatNumber(truncation.omittedFiles)} file(s) are not shown.`
        : '';

    return el('div', { class: 'notice notice-warning', role: 'status' }, [
        el('strong', { text: 'Partial diff. ' }),
        el('span', { text: `This view is incomplete because ${reasons.join(', and ')}.${omitted}` }),
    ]);
}

// -------------------------------------------------- wayfinding route tracker

function createRouteState(files, highlights) {
    const total = files?.length ?? 0;
    const keyFiles = new Set((highlights?.keyFiles ?? []).map((entry) => entry.index));
    const read = new Set();
    let active = total > 0 ? 0 : -1;
    let order = Array.from({ length: total }, (_, index) => index);
    let byImportance = false;

    const railRows = new Map();
    const cardEls = new Map();
    let progressTextEl = null;
    let progressBarEl = null;
    let progressFillEl = null;
    let railListEl = null;
    let fileListEl = null;

    const syncStation = (index) => {
        const isRead = read.has(index);
        const isHere = active === index;

        const row = railRows.get(index);
        if (row) {
            row.classList.toggle('is-read', isRead);
            row.classList.toggle('is-here', isHere);
            const bulletBtn = row.querySelector('.station-bullet-btn');
            const bullet = row.querySelector('.bul');
            if (bullet) {
                bullet.className = isHere ? 'bul bul-here' : isRead ? 'bul bul-read' : 'bul bul-unread';
            }
            if (bulletBtn) {
                bulletBtn.setAttribute('aria-pressed', String(isRead));
                bulletBtn.setAttribute('aria-label', isRead ? 'Mark station unread' : 'Mark station read');
            }
            const link = row.querySelector('.station-link');
            if (link) {
                if (isHere) link.setAttribute('aria-current', 'location');
                else link.removeAttribute('aria-current');
            }
        }

        const card = cardEls.get(index);
        if (card) {
            card.classList.toggle('is-read', isRead);
            card.classList.toggle('is-here', isHere);
            const readBtn = card.querySelector('.file-read-btn');
            if (readBtn) {
                readBtn.setAttribute('aria-pressed', String(isRead));
                readBtn.textContent = isRead ? 'Read' : 'Mark read';
            }
        }
    };

    const syncProgress = () => {
        if (!progressTextEl || !progressBarEl || !progressFillEl) return;
        const count = read.size;
        progressTextEl.textContent = `${formatNumber(count)} of ${formatNumber(total)} read`;
        progressBarEl.setAttribute('aria-valuemax', String(total));
        progressBarEl.setAttribute('aria-valuenow', String(count));
        const pct = total > 0 ? Math.round((count / total) * 100) : 0;
        progressFillEl.style.width = `${pct}%`;
    };

    const reorderRail = () => {
        if (!railListEl) return;
        const fragment = document.createDocumentFragment();
        for (const [pos, index] of order.entries()) {
            const row = railRows.get(index);
            if (!row) continue;
            const num = row.querySelector('.station-num');
            if (num) num.textContent = String(pos + 1);
            fragment.appendChild(row);
        }
        railListEl.appendChild(fragment);
    };

    const setActive = (index) => {
        if (index < 0 || index >= total) return;
        const prev = active;
        active = index;
        if (prev >= 0 && prev !== index) syncStation(prev);
        syncStation(index);
    };

    const toggleRead = (index) => {
        if (index < 0 || index >= total) return;
        if (read.has(index)) read.delete(index);
        else read.add(index);
        syncStation(index);
        syncProgress();
    };

    const setOrder = (useImportance) => {
        byImportance = Boolean(useImportance && highlights?.order?.length > 1);
        order = byImportance
            ? [...highlights.order]
            : Array.from({ length: total }, (_, index) => index);
        reorderRail();
        if (fileListEl) {
            fileListEl.dataset.fileOrder = byImportance ? 'importance' : 'committed';
            reorderFileList(fileListEl, total, highlights?.order ?? [], byImportance);
        }
    };

    const stepStation = (delta) => {
        if (order.length === 0) return;
        const currentPos = Math.max(0, order.indexOf(active));
        const nextPos = Math.min(order.length - 1, Math.max(0, currentPos + delta));
        const targetIndex = order[nextPos];
        if (targetIndex !== undefined) scrollToFile(targetIndex);
    };

    return {
        total,
        keyFiles,
        get active() { return active; },
        isRead: (index) => read.has(index),
        setActive,
        toggleRead,
        setOrder,
        stepStation,
        registerRailRow(index, row) {
            railRows.set(index, row);
            syncStation(index);
        },
        registerCard(index, card) {
            cardEls.set(index, card);
            syncStation(index);
        },
        bindRailList(listEl) {
            railListEl = listEl;
        },
        bindFileList(listEl) {
            fileListEl = listEl;
        },
        bindProgress(textEl, barEl, fillEl) {
            progressTextEl = textEl;
            progressBarEl = barEl;
            progressFillEl = fillEl;
            syncProgress();
        },
    };
}

function buildRouteRail(files, highlights, routeState) {
    const rail = el('nav', { class: 'route-rail', aria: { label: 'Reading route' } });

    rail.appendChild(el('div', { class: 'rail-head' }, [
        el('div', { class: 'rail-head-title' }, [
            el('h2', { text: 'Reading route' }),
            el('span', { class: 'rail-count', text: formatNumber(files.length) }),
        ]),
    ]));

    if (highlights?.order?.length > 1) {
        const orderRow = el('div', { class: 'rail-order' }, [
            el('label', { for: 'railOrderSelect', text: 'Order' }),
        ]);
        const select = el('select', { id: 'railOrderSelect', class: 'select', aria: { label: 'File order' } }, [
            el('option', { value: 'committed', text: 'As committed' }),
            el('option', { value: 'importance', text: 'By importance' }),
        ]);
        select.addEventListener('change', () => routeState.setOrder(select.value === 'importance'));
        orderRow.appendChild(select);
        rail.appendChild(orderRow);
    }

    const body = el('div', { class: 'rail-body' });
    const list = el('ol', { class: 'route-list' });
    routeState.bindRailList(list);

    for (const [index, file] of files.entries()) {
        const isKey = routeState.keyFiles.has(index);
        const bulletBtn = el('button', {
            type: 'button',
            class: 'station-bullet-btn',
            title: 'Toggle station read',
            aria: { label: 'Mark station read', pressed: 'false' },
        }, [
            el('i', { class: 'bul bul-unread', aria: { hidden: 'true' } }),
        ]);
        bulletBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            routeState.toggleRead(index);
        });

        const linkChildren = [
            el('span', { class: 'station-name', text: file.newFile, title: file.newFile }),
        ];
        if (isKey) {
            linkChildren.push(el('i', {
                class: 'xfer',
                title: 'Key file',
                aria: { label: 'Key file' },
            }));
        }

        const linkBtn = el('button', {
            type: 'button',
            class: 'station-link',
        }, linkChildren);
        linkBtn.addEventListener('click', () => scrollToFile(index));

        const stat = el('span', { class: 'station-stat' }, [
            file.additions ? el('span', { class: 'stat-add', text: `+${formatNumber(file.additions)}` }) : null,
            file.additions && file.deletions ? ' ' : null,
            file.deletions ? el('span', { class: 'stat-del', text: `−${formatNumber(file.deletions)}` }) : null,
        ]);

        const row = el('li', { class: 'route-station', dataset: { fileIndex: String(index) } }, [
            el('span', { class: 'station-num', text: String(index + 1) }),
            bulletBtn,
            linkBtn,
            stat,
        ]);

        routeState.registerRailRow(index, row);
        list.appendChild(row);
    }

    body.appendChild(list);
    rail.appendChild(body);

    rail.appendChild(el('p', { class: 'rail-legend' }, [
        el('span', {}, [el('i', { class: 'bul bul-unread', aria: { hidden: 'true' } }), 'Unread']),
        el('span', {}, [el('i', { class: 'bul bul-read', aria: { hidden: 'true' } }), 'Read']),
        el('span', {}, [el('i', { class: 'bul bul-here', aria: { hidden: 'true' } }), 'Here']),
        el('span', {}, [el('i', { class: 'xfer', aria: { hidden: 'true' } }), 'Key file']),
    ]));

    return rail;
}

function buildSubBand(route, currentLabel, filesCount, summary, routeState) {
    const progressText = el('b', { text: `0 of ${formatNumber(filesCount)} read` });
    const progressFill = el('span', { class: 'route-progress-fill' });
    const progressBar = el('span', {
        class: 'route-progress-bar',
        role: 'progressbar',
        aria: { label: 'Stations read', valuemin: '0', valuemax: String(filesCount), valuenow: '0' },
    }, [progressFill]);

    routeState.bindProgress(progressText, progressBar, progressFill);

    const navSlot = changeNavPlaceholder();

    const sub = el('div', { class: 'sub-band' }, [
        el('div', { class: 'sub-scope' }, [breadcrumb(route, currentLabel)]),
        el('span', { class: 'sub-stat', text: `${formatNumber(filesCount)} file${filesCount === 1 ? '' : 's'}` }),
        summary ? statPill(summary.additions, summary.deletions) : null,
        el('span', { class: 'sub-gap' }),
        filesCount > 0
            ? el('div', { class: 'route-progress' }, [
                el('span', { class: 'route-progress-text' }, ['Route: ', progressText]),
                progressBar,
            ])
            : null,
        navSlot,
    ]);

    return { sub, navSlot };
}

function buildDiffWorkspace({ route, currentLabel, overview, data, aiTarget, signal }) {
    const files = data.files ?? [];
    const routeState = createRouteState(files, data.highlights);
    currentRouteState = routeState;

    const { sub, navSlot } = buildSubBand(route, currentLabel, files.length, data.summary, routeState);

    const rail = buildRouteRail(files, data.highlights, routeState);

    const diffSection = renderDiff(files, data.truncation, data.highlights, routeState);
    const stationPane = el('div', { class: 'station-pane' }, [
        el('div', { class: 'station-pane-inner' }, [
            overview,
            diffSection,
        ]),
    ]);

    const studyPanel = el('aside', { class: 'study-panel', aria: { label: 'Study' } }, [
        el('div', { class: 'study-head' }, [el('h2', { text: 'Study' })]),
        el('div', { class: 'study-body' }, [
            highlightsPanel(data.highlights, files, aiTarget, signal),
            aiPanel(aiTarget, data.truncation, signal),
        ]),
    ]);

    const columns = el('div', { class: 'workspace-columns' }, [
        rail,
        stationPane,
        studyPanel,
    ]);

    document.body.classList.add('is-diff-view');
    setContent([sub, columns], { keepDiffView: true });

    return { navSlot };
}

// ------------------------------------------------------------ diff rendering

export function renderDiff(files, truncation, highlights, routeState = null) {
    const container = el('section', { class: 'diff', aria: { label: 'File changes' } });

    const notice = truncationNotice(truncation);
    if (notice) container.appendChild(notice);

    if (!files || files.length === 0) {
        container.appendChild(stateBlock({
            title: 'No file changes',
            body: 'This change does not modify any files DiffStudy can display.',
        }));
        return container;
    }

    const list = el('div', { class: 'file-list' });
    routeState?.bindFileList(list);
    container.appendChild(fileIndex(files, highlights, list));
    container.appendChild(list);

    // Render the first few files immediately so the page is useful right away,
    // then fill in the rest during idle time instead of blocking paint.
    const eager = files.slice(0, EAGER_FILE_COUNT);
    const deferred = files.slice(EAGER_FILE_COUNT);

    for (const [offset, file] of eager.entries()) list.appendChild(fileCard(file, offset, routeState));

    if (deferred.length > 0) {
        const schedule = window.requestIdleCallback
            ? (callback) => window.requestIdleCallback(callback, { timeout: 100 })
            : (callback) => setTimeout(callback, 16);
        let cursor = 0;

        const step = () => {
            // The visitor navigated away before deferred rendering completed.
            if (!container.isConnected) return;

            const fragment = document.createDocumentFragment();
            const end = Math.min(cursor + 10, deferred.length);
            for (let index = cursor; index < end; index++) {
                fragment.appendChild(fileCard(deferred[index], EAGER_FILE_COUNT + index, routeState));
            }
            list.appendChild(fragment);
            if (list.dataset.fileOrder === 'importance') {
                reorderFileList(list, files.length, highlights?.order ?? [], true);
            }
            if (pendingFileScroll !== null) scrollToFile(pendingFileScroll);
            cursor = end;
            if (cursor < deferred.length) schedule(step);
        };

        schedule(step);
    }

    return container;
}

function fileIndex(files, highlights, listEl) {
    const details = el('details', { class: 'file-index' });
    const summaryRow = el('summary', { class: 'file-index-summary' });
    summaryRow.appendChild(document.createTextNode(`${formatNumber(files.length)} changed file(s)`));

    if (highlights?.order?.length > 1) {
        const orderLabel = el('span', { class: 'file-order-toggle' }, [
            document.createTextNode('Order: '),
        ]);
        const select = el('select', { class: 'select file-order-select', 'aria-label': 'File order' });
        select.appendChild(el('option', { value: 'committed', text: 'As committed' }));
        select.appendChild(el('option', { value: 'importance', text: 'By importance' }));

        select.addEventListener('change', () => {
            const byImportance = select.value === 'importance';
            listEl.dataset.fileOrder = byImportance ? 'importance' : 'committed';
            reorderFileList(listEl, files.length, highlights.order, byImportance);
        });

        orderLabel.appendChild(select);
        summaryRow.appendChild(orderLabel);
    }

    details.appendChild(summaryRow);

    const list = el('ol', { class: 'file-index-list' });
    for (const [index, file] of files.entries()) {
        list.appendChild(el('li', {}, [
            el('a', { href: `#file-${index}`, class: 'file-index-link' }, [
                el('span', { class: 'file-index-name', text: file.newFile }),
                statPill(file.additions, file.deletions),
            ]),
        ]));
    }

    details.appendChild(list);
    return details;
}

export function scrollToFile(index) {
    currentRouteState?.setActive(index);

    const card = document.getElementById(`file-${index}`);
    if (!card) {
        pendingFileScroll = index;
        return;
    }
    pendingFileScroll = null;

    const toggle = card.querySelector('.file-toggle');
    if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click();

    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function fileStatus(file) {
    if (file.isNew) return { label: 'Added', tone: 'add' };
    if (file.isDeleted) return { label: 'Deleted', tone: 'del' };
    if (file.isRenamed) return { label: 'Renamed', tone: 'rename' };
    return { label: 'Modified', tone: 'mod' };
}

function filePathLabel(file) {
    const label = el('span', { class: 'file-name' });
    if (file.isRenamed) {
        label.appendChild(el('span', { class: 'file-dir', text: `${file.oldFile} → ` }));
    }
    const { dir, base } = splitFilePath(file.newFile);
    if (dir) label.appendChild(el('span', { class: 'file-dir', text: dir }));
    label.appendChild(document.createTextNode(base));
    return label;
}

function fileCard(file, index, routeState = null) {
    const status = fileStatus(file);
    const lineCount = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
    const startCollapsed = lineCount > AUTO_COLLAPSE_LINES;

    const card = el('article', {
        class: 'file-card',
        id: `file-${index}`,
        dataset: { fileIndex: String(index) },
    });
    const body = el('div', { class: 'file-body' });

    const toggle = el('button', {
        type: 'button',
        class: 'file-toggle',
        aria: { expanded: String(!startCollapsed), controls: `file-body-${index}` },
    }, [
        el('span', { class: 'file-chevron', aria: { hidden: 'true' } }, [chevronSvg()]),
        el('span', { class: 'file-station-badge', text: String(index + 1), aria: { hidden: 'true' } }),
        filePathLabel(file),
        el('span', { class: `file-status file-status-${status.tone}`, text: status.label }),
        statPill(file.additions, file.deletions),
    ]);

    const headChildren = [toggle];
    if (routeState) {
        const readBtn = el('button', {
            type: 'button',
            class: 'button button-small file-read-btn',
            text: routeState.isRead(index) ? 'Read' : 'Mark read',
            aria: { pressed: String(routeState.isRead(index)) },
        });
        readBtn.addEventListener('click', () => {
            routeState.setActive(index);
            routeState.toggleRead(index);
        });
        headChildren.push(readBtn);
    }

    const head = el('div', { class: 'file-card-head' }, headChildren);

    body.id = `file-body-${index}`;
    let rendered = false;

    const paint = (incremental = false) => {
        if (rendered) return;
        rendered = true;
        if (file.isBinary) {
            body.appendChild(el('p', { class: 'file-binary', text: 'Binary file not shown.' }));
            return;
        }
        if (incremental) renderHunksIncrementally(body, file.hunks);
        else body.appendChild(renderHunks(file.hunks));
    };

    if (startCollapsed) {
        card.classList.add('collapsed');
        body.hidden = true;
        body.appendChild(el('p', {
            class: 'file-collapsed-hint',
            text: `${formatNumber(lineCount)} changed lines. Expand to view.`,
        }));
    } else {
        paint();
    }

    toggle.addEventListener('click', () => {
        routeState?.setActive(index);
        const expanded = toggle.getAttribute('aria-expanded') === 'true';
        toggle.setAttribute('aria-expanded', String(!expanded));
        body.hidden = expanded;
        card.classList.toggle('collapsed', expanded);
        if (!expanded) {
            const hint = body.querySelector('.file-collapsed-hint');
            if (hint) hint.remove();
            paint(true);
        }
    });

    card.appendChild(head);
    card.appendChild(body);
    routeState?.registerCard(index, card);
    return card;
}

function renderHunks(hunks) {
    const fragment = document.createDocumentFragment();

    for (const hunk of hunks) {
        const table = el('table', { class: 'hunk' });
        const tbody = el('tbody');

        tbody.appendChild(el('tr', { class: 'hunk-header' }, [
            el('td', { class: 'hunk-header-cell', colSpan: 3, text: hunk.header }),
        ]));

        for (const line of hunk.lines) {
            const marker = line.type === 'add' ? '+' : line.type === 'delete' ? '−' : ' ';
            tbody.appendChild(el('tr', { class: `line line-${line.type}` }, [
                el('td', { class: 'line-num', text: line.oldLineNumber ?? '' }),
                el('td', { class: 'line-num', text: line.newLineNumber ?? '' }),
                el('td', { class: 'line-content' }, [
                    el('span', { class: 'line-marker', aria: { hidden: 'true' }, text: marker }),
                    // textContent, so a diff containing markup renders as source.
                    el('span', { class: 'line-text', text: line.content }),
                ]),
            ]));
        }

        table.appendChild(tbody);
        fragment.appendChild(table);
    }

    return fragment;
}

// ---------------------------------------------------------- change navigation

function changeNavPlaceholder() {
    return el('nav', { class: 'change-nav', aria: { label: 'Change navigation' } }, [
        el('span', { class: 'change-nav-loading', text: 'Loading navigation…' }),
    ]);
}

function renderChangeNav(neighbors) {
    const nav = el('nav', { class: 'change-nav', aria: { label: 'Change navigation' } });

    const prev = neighbors.prev
        ? el('a', {
            class: 'change-nav-btn',
            href: neighbors.prev.path,
            text: `← ${neighbors.prev.label}`,
            title: `${neighbors.prev.title} ([)`,
            'data-route': '',
            'data-nav': 'prev',
        })
        : el('span', { class: 'change-nav-btn change-nav-disabled', text: '← Prev', 'aria-disabled': 'true' });

    const position = neighbors.index !== null
        ? el('a', {
            class: 'change-nav-position',
            href: neighbors.context.path,
            text: `${neighbors.index} of ${neighbors.total}`,
            title: neighbors.context.label,
            'data-route': '',
        })
        : el('span', { class: 'change-nav-position', text: neighbors.context.label });

    const next = neighbors.next
        ? el('a', {
            class: 'change-nav-btn',
            href: neighbors.next.path,
            text: `${neighbors.next.label} →`,
            title: `${neighbors.next.title} (])`,
            'data-route': '',
            'data-nav': 'next',
        })
        : el('span', { class: 'change-nav-btn change-nav-disabled', text: 'Next →', 'aria-disabled': 'true' });

    nav.appendChild(prev);
    nav.appendChild(position);
    nav.appendChild(next);
    return nav;
}

async function loadChangeNav(container, queryPath, signal) {
    try {
        const neighbors = await api(queryPath, { signal });
        clear(container);
        container.appendChild(renderChangeNav(neighbors));
        currentNeighbors = neighbors;
    } catch (error) {
        if (error?.name === 'AbortError') return;
        container.remove();
        currentNeighbors = null;
    }
}

function isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName?.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
}

function isInteractiveTarget(target) {
    if (!target) return false;
    const tag = target.tagName?.toLowerCase();
    return tag === 'button' || tag === 'a' || tag === 'summary';
}

function handleChangeNavKeydown(event) {
    if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;

    if (event.key === '?' && helpDialog) {
        event.preventDefault();
        if (helpDialog.open) closeHelpDialog();
        else openHelpDialog();
        return;
    }

    if (helpDialog?.open) return;

    if (currentNeighbors) {
        if (event.key === '[' && currentNeighbors.prev) {
            event.preventDefault();
            navigate(currentNeighbors.prev.path);
            return;
        }
        if (event.key === ']' && currentNeighbors.next) {
            event.preventDefault();
            navigate(currentNeighbors.next.path);
            return;
        }
    }

    if (currentRouteState && !isInteractiveTarget(event.target)) {
        if (event.key === 'j') {
            event.preventDefault();
            currentRouteState.stepStation(1);
        } else if (event.key === 'k') {
            event.preventDefault();
            currentRouteState.stepStation(-1);
        } else if (event.key === ' ' && currentRouteState.active >= 0) {
            event.preventDefault();
            currentRouteState.toggleRead(currentRouteState.active);
        }
    }
}

// ------------------------------------------------------------- highlights panel

function highlightsPanel(highlights, files, target, signal) {
    const panel = el('section', { class: 'highlights', aria: { label: 'Change highlights' } });
    panel.appendChild(el('h2', { text: 'Change highlights' }));
    panel.appendChild(el('p', { class: 'highlights-headline', text: highlights?.headline ?? '' }));

    if (highlights?.flags?.length) {
        const flags = el('div', { class: 'highlights-flags' });
        for (const flag of highlights.flags) {
            flags.appendChild(el('span', { class: 'flag-chip', text: flag }));
        }
        panel.appendChild(flags);
    }

    if (highlights?.keyFiles?.length) {
        const list = el('ul', { class: 'highlights-list' });
        for (const ranked of highlights.keyFiles) {
            const file = files[ranked.index];
            const row = el('li', { class: 'highlight-row' });
            const button = el('button', { type: 'button', class: 'highlight-link' }, [
                el('i', { class: 'xfer', aria: { hidden: 'true' } }),
                el('span', { class: 'highlight-path', text: ranked.path }),
                file ? statPill(file.additions, file.deletions) : null,
            ]);

            if (ranked.reasons?.length) {
                const chips = el('span', { class: 'highlight-reasons' });
                for (const reason of ranked.reasons) {
                    chips.appendChild(el('span', { class: 'reason-chip', text: reason }));
                }
                button.appendChild(chips);
            }

            button.addEventListener('click', () => scrollToFile(ranked.index));
            row.appendChild(button);
            list.appendChild(row);
        }
        panel.appendChild(list);
    }

    if (meta?.ai?.enabled && target) {
        const output = el('div', { class: 'highlights-ai-output' });
        const aiButton = el('button', { type: 'button', class: 'ai-button button-small', text: 'Highlight key changes' });
        aiButton.addEventListener('click', () => void runHighlightsAi(target, output, aiButton, signal));
        panel.appendChild(el('div', { class: 'highlights-ai-controls' }, [aiButton]));
        panel.appendChild(output);
    }

    return panel;
}

export async function runHighlightsAi(target, output, button, signal) {
    button.disabled = true;
    clear(output);
    output.appendChild(el('p', { class: 'ai-thinking', text: 'Analyzing the diff…' }));

    try {
        const result = await api('/api/v1/ai', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'highlights', target }),
            signal,
        });

        clear(output);
        if (result.budget?.truncated) {
            output.appendChild(el('p', { class: 'ai-notice', text: buildBudgetNotice(result.budget) }));
        }
        const answer = el('div', { class: 'markdown' });
        answer.appendChild(renderMarkdown(result.answer));
        output.appendChild(answer);
    } catch (error) {
        if (error?.name === 'AbortError') return;
        clear(output);
        output.appendChild(stateBlock({
            title: aiErrorTitle(error),
            body: error instanceof ApiError ? error.message : 'The request failed.',
            tone: 'error',
        }));
    } finally {
        button.disabled = false;
    }
}

export function aiPanel(target, truncation, signal, metaOverride = null) {
    const activeMeta = metaOverride ?? meta;
    const panel = el('section', { class: 'ai-panel', aria: { label: 'AI assistance' } });

    if (!activeMeta?.ai?.enabled) {
        panel.appendChild(el('p', {
            class: 'ai-disabled',
            text: 'AI explanations are not enabled on this server.',
        }));
        panel.appendChild(el('p', { class: 'ai-disabled-link' }, [
            el('a', {
                href: '/docs#agent-prompts',
                text: 'Copy prompts for your own AI agent →',
            }),
        ]));
        return panel;
    }

    const output = el('div', { class: 'ai-output' });
    const quota = el('p', { class: 'ai-quota' });
    const controls = el('div', { class: 'ai-controls' });

    const updateQuota = (value) => {
        const remaining = value?.remaining;
        const limit = value?.limit;
        quota.textContent = typeof remaining === 'number'
            ? `${remaining} of ${limit} AI requests left today.`
            : '';
    };

    updateQuota(activeMeta.ai.quota);

    let inFlight = false;

    const run = async (action, question) => {
        if (inFlight || signal?.aborted) return;
        inFlight = true;

        for (const button of controls.querySelectorAll('button')) button.disabled = true;
        clear(output);
        output.appendChild(el('p', { class: 'ai-thinking', text: 'Reading the diff…' }));

        try {
            const result = await api('/api/v1/ai', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ action, question, target }),
                signal,
            });
            if (signal?.aborted) return;

            clear(output);
            if (result.budget?.truncated) {
                output.appendChild(el('p', { class: 'ai-notice', text: buildBudgetNotice(result.budget) }));
            }
            const answer = el('div', { class: 'markdown' });
            answer.appendChild(renderMarkdown(result.answer));
            output.appendChild(answer);
            output.appendChild(el('p', {
                class: 'ai-attribution',
                text: result.cached
                    ? `Cached answer from ${result.model}. Always verify against the diff.`
                    : `Generated by ${result.model}. Always verify against the diff.`,
            }));
            updateQuota(result.quota);
        } catch (error) {
            if (error?.name === 'AbortError' || signal?.aborted) return;
            clear(output);
            output.appendChild(stateBlock({
                title: aiErrorTitle(error),
                body: error instanceof ApiError ? error.message : 'The request failed.',
                tone: 'error',
            }));
        } finally {
            inFlight = false;
            for (const button of controls.querySelectorAll('button')) button.disabled = false;
        }
    };

    const goalActions = [
        { action: 'explain', label: 'Explain', glyph: 'U', tone: 'u' },
        { action: 'review', label: 'Review', glyph: 'C', tone: 'c' },
        { action: 'summary', label: 'Summarise', glyph: 'U', tone: 'u' },
    ];

    for (const { action, label, glyph, tone } of goalActions) {
        const button = el('button', {
            type: 'button',
            class: 'ai-button',
            dataset: { action },
        }, [
            el('span', { class: `goal-bullet goal-bullet-${tone}`, aria: { hidden: 'true' }, text: glyph }),
            el('span', { text: label }),
        ]);
        button.addEventListener('click', () => void run(action));
        controls.appendChild(button);
    }

    const form = el('form', { class: 'ai-ask' });
    const input = el('input', {
        type: 'text',
        name: 'question',
        placeholder: 'Ask a question about this change',
        maxLength: activeMeta?.limits?.maxQuestionChars ?? 2000,
        autocomplete: 'off',
    });
    form.appendChild(input);
    form.appendChild(el('button', { type: 'submit', class: 'ai-button', text: 'Ask' }));
    form.addEventListener('submit', (event) => {
        event.preventDefault();
        const question = input.value.trim();
        if (question) void run('ask', question);
    });

    const promptChips = el('div', { class: 'prompt-chips', aria: { label: 'Quick-win prompts' } }, [
        ...QUICK_PROMPTS.map((item) => {
            const chip = el('button', {
                type: 'button',
                class: 'prompt-chip',
                title: item.prompt,
            }, [
                el('i', { class: 'prompt-chip-dot', aria: { hidden: 'true' } }),
                el('span', { text: item.label }),
            ]);
            chip.addEventListener('click', () => {
                input.value = item.prompt;
                input.focus();
            });
            return chip;
        }),
        el('a', {
            class: 'prompt-more-link',
            href: '/docs#agent-prompts',
            text: 'More prompts & docs →',
        }),
    ]);

    panel.appendChild(el('h2', { text: 'Understand this change' }));
    if (truncation?.truncated) {
        panel.appendChild(el('p', {
            class: 'ai-notice',
            text: 'This diff is partial, so any explanation covers only the visible portion.',
        }));
    }
    panel.appendChild(controls);
    panel.appendChild(form);
    panel.appendChild(promptChips);
    panel.appendChild(quota);
    panel.appendChild(output);

    return panel;
}

function buildBudgetNotice(budget) {
    const parts = [];
    if (budget.omittedFiles) parts.push(`${budget.omittedFiles} file(s) were left out`);
    if (budget.partialFiles) parts.push(`${budget.partialFiles} file(s) were shortened`);
    return `The diff was too large to send in full: ${parts.join(' and ')}.`;
}

function aiErrorTitle(error) {
    if (!(error instanceof ApiError)) return 'The request failed';
    switch (error.code) {
        case 'quota_exceeded':
            return 'Daily AI limit reached';
        case 'budget_exhausted':
            return 'Server AI budget used up';
        case 'busy':
            return 'Too many requests in flight';
        case 'timeout':
            return 'The model took too long';
        default:
            return 'AI request failed';
    }
}

// ----------------------------------------------------------------- page views

async function renderHome() {
    const recent = readRecentRepos();

    const hero = el('section', { class: 'hero' }, [
        el('h1', { text: 'Understand any GitHub change' }),
        el('p', { class: 'hero-lead' }, [
            'Take any GitHub URL and replace ',
            el('code', { text: 'github.com' }),
            ' with ',
            el('code', { text: 'diff.study' }),
            '. Pull requests, commits, and comparisons all work.',
        ]),
        el('div', { class: 'hero-examples' }, [
            el('p', { class: 'hero-examples-title', text: 'Try one' }),
            el('ul', {}, [
                exampleLink('/facebook/react', 'React pull requests'),
                exampleLink('/vercel/next.js', 'Next.js pull requests'),
                exampleLink('/oven-sh/bun', 'Bun pull requests'),
            ]),
        ]),
    ]);

    const sections = [hero];

    if (recent.length > 0) {
        sections.push(el('section', { class: 'recent' }, [
            el('h2', { text: 'Recently viewed' }),
            el('ul', { class: 'recent-list' }, recent.map((entry) => el('li', {}, [
                el('a', { href: `/${entry.fullName}`, text: entry.fullName, 'data-route': '' }),
            ]))),
        ]));
    }

    sections.push(el('section', { class: 'home-docs-strip', aria: { label: 'Documentation and prompts' } }, [
        el('h2', { text: 'Learn & get quick wins' }),
        el('p', {
            class: 'home-docs-lead',
            text: 'Explore URL patterns, CLI workflows, copyable AI agent prompts, MCP tools, and every exported function.',
        }),
        el('div', { class: 'home-docs-links' }, [
            el('a', { class: 'button button-small', href: '/docs', text: 'Web & CLI guide' }),
            el('a', { class: 'button button-small', href: '/docs#agent-prompts', text: 'AI agent prompts' }),
            el('a', { class: 'button button-small', href: '/docs#integrations', text: 'MCP & REST API' }),
            el('a', { class: 'button button-small', href: '/docs#functions-reference', text: 'Functions reference' }),
        ]),
    ]));

    setContent(sections);
}

function exampleLink(href, label) {
    return el('li', {}, [el('a', { href, text: label, 'data-route': '' })]);
}

async function renderRepo(route, signal) {
    const tab = new URLSearchParams(location.search).get('tab') ?? 'pulls';
    setContent([repoHeader(route, null, tab), skeleton()]);

    const { repo } = await api(`/api/v1/repos/${route.owner}/${route.repo}`, { signal });
    rememberRepo(route.owner, route.repo);
    setGitHubLink(repo.htmlUrl);

    const header = repoHeader(route, repo, tab);
    setContent([header, skeleton(4)]);

    if (tab === 'commits') {
        const { ref, commits } = await api(
            `/api/v1/repos/${route.owner}/${route.repo}/commits?limit=30`,
            { signal },
        );
        setContent([header, commitList(route, ref, commits)]);
        return;
    }

    if (tab === 'branches') {
        const { branches } = await api(`/api/v1/repos/${route.owner}/${route.repo}/branches`, { signal });
        setContent([header, branchList(route, branches, repo.defaultBranch)]);
        return;
    }

    const { pulls } = await api(
        `/api/v1/repos/${route.owner}/${route.repo}/pulls?state=open&limit=30`,
        { signal },
    );
    setContent([header, pullList(route, pulls)]);
}

function pullList(route, pulls) {
    const section = el('section', { class: 'listing' });

    const filters = el('div', { class: 'listing-filters' }, [
        el('label', { class: 'visually-hidden', for: 'pullState', text: 'Pull request state' }),
    ]);
    const select = el('select', { id: 'pullState', class: 'select' });
    for (const [value, label] of [['open', 'Open'], ['closed', 'Closed'], ['all', 'All']]) {
        select.appendChild(el('option', { value, text: label }));
    }

    const searchLabel = el('label', { class: 'visually-hidden', for: 'pullFilter', text: 'Filter pull requests' });
    const search = el('input', {
        id: 'pullFilter',
        type: 'search',
        class: 'input',
        placeholder: 'Filter by title, author, or label',
    });

    filters.appendChild(select);
    filters.appendChild(searchLabel);
    filters.appendChild(search);
    section.appendChild(filters);

    const list = el('ul', { class: 'pull-list' });
    section.appendChild(list);

    const paint = (entries) => {
        clear(list);
        if (entries.length === 0) {
            list.appendChild(el('li', { class: 'listing-empty', text: 'No pull requests match.' }));
            return;
        }
        for (const pull of entries) list.appendChild(pullRow(route, pull));
    };

    let all = pulls;
    paint(all);

    const applyFilter = () => {
        const term = search.value.trim().toLowerCase();
        if (!term) return paint(all);
        paint(all.filter((pull) => (
            pull.title.toLowerCase().includes(term)
            || (pull.authorLogin ?? '').toLowerCase().includes(term)
            || pull.labels.some((label) => label.toLowerCase().includes(term))
        )));
    };

    search.addEventListener('input', applyFilter);
    select.addEventListener('change', async () => {
        clear(list);
        list.appendChild(el('li', {}, [skeleton(3)]));
        try {
            const result = await api(
                `/api/v1/repos/${route.owner}/${route.repo}/pulls?state=${select.value}&limit=30`,
            );
            all = result.pulls;
            applyFilter();
        } catch (error) {
            clear(list);
            list.appendChild(el('li', {}, [stateBlock({
                title: 'Could not load pull requests',
                body: error instanceof ApiError ? error.message : 'The request failed.',
                tone: 'error',
            })]));
        }
    });

    return section;
}

function pullRow(route, pull) {
    const state = pull.isMerged ? 'merged' : pull.state === 'closed' ? 'closed' : pull.isDraft ? 'draft' : 'open';
    const stateLabel = { merged: 'Merged', closed: 'Closed', draft: 'Draft', open: 'Open' }[state];

    return el('li', { class: 'pull-row' }, [
        el('span', { class: `pull-state pull-state-${state}`, text: stateLabel }),
        el('div', { class: 'pull-main' }, [
            el('a', {
                class: 'pull-title',
                href: `/${route.owner}/${route.repo}/pull/${pull.number}`,
                text: pull.title,
                'data-route': '',
            }),
            el('p', { class: 'pull-meta', text: metaLine(pull) }),
            pull.labels.length
                ? el('div', { class: 'pull-labels' }, pull.labels.slice(0, 6).map(
                    (label) => el('span', { class: 'label', text: label }),
                ))
                : null,
        ]),
    ]);
}

function metaLine(pull) {
    const author = pull.authorLogin ? `by ${pull.authorLogin}` : '';
    const updated = pull.updatedAt ? `updated ${relativeTime(pull.updatedAt)}` : '';
    return [`#${pull.number}`, author, updated].filter(Boolean).join(' · ');
}

function commitList(route, ref, commits) {
    const section = el('section', { class: 'listing' }, [
        el('p', { class: 'listing-caption', text: `Latest commits on ${ref}` }),
    ]);

    const list = el('ul', { class: 'commit-list' });
    for (const commit of commits) {
        list.appendChild(el('li', { class: 'commit-row' }, [
            el('div', { class: 'commit-main' }, [
                el('a', {
                    class: 'commit-title',
                    href: `/${route.owner}/${route.repo}/commit/${commit.sha}`,
                    text: commit.title || '(no message)',
                    'data-route': '',
                }),
                el('p', {
                    class: 'commit-meta',
                    text: [commit.authorName, commit.authoredAt ? relativeTime(commit.authoredAt) : '']
                        .filter(Boolean)
                        .join(' · '),
                }),
            ]),
            el('code', { class: 'commit-sha', text: commit.shortSha }),
        ]));
    }

    section.appendChild(commits.length ? list : el('p', { class: 'listing-empty', text: 'No commits found.' }));
    return section;
}

function branchList(route, branches, defaultBranch) {
    const section = el('section', { class: 'listing' });
    const list = el('ul', { class: 'branch-list' });

    for (const branch of branches) {
        list.appendChild(el('li', { class: 'branch-row' }, [
            el('a', {
                class: 'branch-name',
                href: `/${route.owner}/${route.repo}/compare/${encodeRefPath(defaultBranch)}...${encodeRefPath(branch.name)}`,
                text: branch.name,
                'data-route': '',
            }),
            branch.isDefault ? el('span', { class: 'badge', text: 'default' }) : null,
            el('code', { class: 'commit-sha', text: branch.sha.slice(0, 7) }),
        ]));
    }

    section.appendChild(branches.length ? list : el('p', { class: 'listing-empty', text: 'No branches found.' }));
    return section;
}

async function renderPull(route, signal) {
    setContent([changeHeaderSkeleton(route), skeleton()]);

    const data = await api(
        `/api/v1/repos/${route.owner}/${route.repo}/pulls/${route.number}/diff`,
        { signal },
    );
    rememberRepo(route.owner, route.repo);
    setGitHubLink(data.pull.htmlUrl);

    const pull = data.pull;
    const state = pull.isMerged ? 'merged' : pull.state === 'closed' ? 'closed' : pull.isDraft ? 'draft' : 'open';

    const overview = el('header', { class: 'change-overview' }, [
        el('h1', { class: 'change-title', text: pull.title }),
        el('div', { class: 'change-meta' }, [
            el('span', { class: `pull-state pull-state-${state}`, text: state }),
            el('span', { text: metaLine(pull) }),
            statPill(data.summary.additions, data.summary.deletions),
        ]),
        el('p', { class: 'change-refs' }, [
            el('code', { text: pull.baseRef }),
            el('span', { text: ' ← ' }),
            el('code', {
                text: pull.headRepoFullName && pull.headRepoFullName !== `${route.owner}/${route.repo}`
                    ? `${pull.headRepoFullName}:${pull.headRef}`
                    : pull.headRef,
            }),
        ]),
        pull.body ? pullDescription(pull.body) : null,
    ]);

    const aiTarget = { kind: 'pull', owner: route.owner, repo: route.repo, number: pull.number };

    const { navSlot } = buildDiffWorkspace({
        route,
        currentLabel: `#${pull.number}`,
        overview,
        data,
        aiTarget,
        signal,
    });

    void loadChangeNav(
        navSlot,
        `/api/v1/repos/${route.owner}/${route.repo}/neighbors?kind=pull&number=${pull.number}`,
        signal,
    );
}

/**
 * Pull request bodies are Markdown written by anyone, so they go through the
 * same DOM-building renderer as model output.
 */
function pullDescription(body) {
    const details = el('details', { class: 'change-body' });
    details.appendChild(el('summary', { text: 'Description' }));
    const markdown = el('div', { class: 'markdown' });
    markdown.appendChild(renderMarkdown(body));
    details.appendChild(markdown);
    return details;
}

async function renderCommit(route, signal) {
    setContent([changeHeaderSkeleton(route), skeleton()]);

    const data = await api(
        `/api/v1/repos/${route.owner}/${route.repo}/commit/${route.sha}/diff`,
        { signal },
    );
    rememberRepo(route.owner, route.repo);

    const commit = data.commit;
    const overview = el('header', { class: 'change-overview' }, [
        el('h1', { class: 'change-title', text: commit.title || '(no commit message)' }),
        el('div', { class: 'change-meta' }, [
            el('code', { class: 'commit-sha', text: commit.sha }),
            el('span', {
                text: [commit.authorName, commit.authoredAt ? relativeTime(commit.authoredAt) : '']
                    .filter(Boolean)
                    .join(' · '),
            }),
            statPill(data.summary.additions, data.summary.deletions),
        ]),
    ]);

    const aiTarget = { kind: 'commit', owner: route.owner, repo: route.repo, sha: commit.sha };

    const { navSlot } = buildDiffWorkspace({
        route,
        currentLabel: commit.shortSha,
        overview,
        data,
        aiTarget,
        signal,
    });

    void loadChangeNav(
        navSlot,
        `/api/v1/repos/${route.owner}/${route.repo}/neighbors?kind=commit&sha=${encodeURIComponent(commit.sha)}`,
        signal,
    );
}

async function renderCompare(route, signal) {
    setContent([changeHeaderSkeleton(route), skeleton()]);

    const query = new URLSearchParams({
        base: route.base,
        head: route.head,
        separator: route.separator,
    });
    const data = await api(
        `/api/v1/repos/${route.owner}/${route.repo}/compare?${query.toString()}`,
        { signal },
    );
    rememberRepo(route.owner, route.repo);

    const overview = el('header', { class: 'change-overview' }, [
        el('h1', { class: 'change-title' }, [
            el('code', { text: route.base }),
            el('span', { text: ` ${route.separator} ` }),
            el('code', { text: route.head }),
        ]),
        el('div', { class: 'change-meta' }, [
            el('code', { class: 'commit-sha', text: data.base.commit.shortSha }),
            el('span', { text: '→' }),
            el('code', { class: 'commit-sha', text: data.head.commit.shortSha }),
            statPill(data.summary.additions, data.summary.deletions),
        ]),
    ]);

    const aiTarget = {
        kind: 'compare',
        owner: route.owner,
        repo: route.repo,
        base: route.base,
        head: route.head,
        separator: route.separator,
    };

    const { navSlot } = buildDiffWorkspace({
        route,
        currentLabel: 'Compare',
        overview,
        data,
        aiTarget,
        signal,
    });

    const neighborQuery = new URLSearchParams({
        kind: 'branch',
        base: route.base,
        head: route.head,
        separator: route.separator,
    });
    void loadChangeNav(
        navSlot,
        `/api/v1/repos/${route.owner}/${route.repo}/neighbors?${neighborQuery.toString()}`,
        signal,
    );
}

function breadcrumb(route, current) {
    return el('nav', { class: 'breadcrumb', aria: { label: 'Breadcrumb' } }, [
        el('a', { href: `/${route.owner}/${route.repo}`, text: `${route.owner}/${route.repo}`, 'data-route': '' }),
        el('span', { class: 'breadcrumb-sep', aria: { hidden: 'true' }, text: '/' }),
        el('span', { class: 'breadcrumb-current', text: current }),
    ]);
}

function changeHeaderSkeleton(route) {
    return el('header', { class: 'change-overview' }, [breadcrumb(route, '…')]);
}

// -------------------------------------------------------------------- shell

function setContent(nodes, { keepDiffView = false } = {}) {
    if (!keepDiffView) {
        document.body.classList.remove('is-diff-view');
        currentRouteState = null;
    }
    if (!main) return;
    clear(main);
    for (const node of [].concat(nodes)) {
        if (node) main.appendChild(node);
    }
}

function setGitHubLink(url) {
    if (!githubLink) return;
    if (!url) {
        githubLink.hidden = true;
        return;
    }
    githubLink.href = url;
    githubLink.hidden = false;
}

function renderError(error) {
    if (error instanceof ApiError && error.code === 'not_found') {
        const actions = [el('a', { class: 'button', href: '/', text: 'Start over', 'data-route': '' })];
        let body = 'That repository, pull request, or commit is not available.';

        if (session?.authEnabled && !session.signedIn) {
            body = 'This repository may be private. Sign in and connect GitHub to browse repositories you can access.';
            actions.unshift(el('a', {
                class: 'button button-primary',
                href: `/auth/login?return_to=${encodeURIComponent(location.pathname + location.search)}`,
                text: 'Sign in',
            }));
        } else if (session?.authEnabled && session.signedIn && !session.github?.connected) {
            body = 'Connect GitHub to browse private repositories you can access.';
            actions.unshift(el('a', {
                class: 'button button-primary',
                href: `/auth/github/connect?return_to=${encodeURIComponent(location.pathname + location.search)}`,
                text: 'Connect GitHub',
            }));
        } else if (session?.authEnabled && session.signedIn && session.github?.needsReauthorization) {
            body = 'Your GitHub connection needs the repo scope. Reconnect to browse private repositories.';
            actions.unshift(el('a', {
                class: 'button button-primary',
                href: `/auth/github/connect?return_to=${encodeURIComponent(location.pathname + location.search)}`,
                text: 'Reconnect GitHub',
            }));
        } else if (session?.authEnabled && session.signedIn) {
            body = 'That repository, pull request, or commit is not available with your current GitHub access.';
        }

        setContent([stateBlock({
            title: 'Not found',
            body,
            tone: 'error',
            actions,
        })]);
        return;
    }

    if (error instanceof ApiError && error.code === 'unauthorized') {
        setContent([stateBlock({
            title: 'Sign in required',
            body: 'Sign in to continue.',
            tone: 'warning',
            actions: [el('a', {
                class: 'button button-primary',
                href: `/auth/login?return_to=${encodeURIComponent(location.pathname + location.search)}`,
                text: 'Sign in',
            })],
        })]);
        return;
    }

    if (error instanceof ApiError && (error.code === 'upstream_rate_limited' || error.code === 'quota_exceeded')) {
        setContent([stateBlock({
            title: 'Rate limited',
            body: error.message,
            tone: 'warning',
            actions: [retryButton()],
        })]);
        return;
    }

    if (error instanceof ApiError && error.code === 'diff_unavailable') {
        setContent([stateBlock({
            title: 'GitHub cannot render this diff',
            body: 'The comparison is too large for GitHub to produce a diff. Try a single commit or a narrower comparison.',
            tone: 'warning',
        })]);
        return;
    }

    setContent([stateBlock({
        title: 'Something went wrong',
        body: error instanceof ApiError ? error.message : 'The page could not be loaded.',
        tone: 'error',
        actions: [retryButton()],
    })]);
}

function retryButton() {
    const button = el('button', { type: 'button', class: 'button', text: 'Try again' });
    button.addEventListener('click', () => render());
    return button;
}

async function render() {
    // Abandon the previous page's requests so a slow response cannot repaint
    // over the page the visitor has already moved to.
    currentRequest?.abort();
    currentNeighbors = null;
    currentRouteState = null;
    pendingFileScroll = null;
    const controller = new AbortController();
    currentRequest = controller;

    const route = parsePath(location.pathname);
    setGitHubLink(null);

    try {
        switch (route.kind) {
            case 'home':
                await renderHome();
                break;
            case 'repo':
                await renderRepo(route, controller.signal);
                break;
            case 'pull':
                await renderPull(route, controller.signal);
                break;
            case 'commit':
                await renderCommit(route, controller.signal);
                break;
            case 'compare':
                await renderCompare(route, controller.signal);
                break;
            default:
                setContent([stateBlock({
                    title: 'Unsupported URL',
                    body: 'DiffStudy understands repository, pull request, commit, and compare URLs. Paste one above.',
                    tone: 'warning',
                    actions: [el('a', { class: 'button', href: '/', text: 'Go home', 'data-route': '' })],
                })]);
        }
    } catch (error) {
        if (error?.name === 'AbortError') return;
        renderError(error);
    }
}

async function start() {
    let bootstrap = null;
    try {
        bootstrap = JSON.parse(document.body.dataset.bootstrap || 'null');
    } catch {
        bootstrap = null;
    }

    const storedTheme = readStored(THEME_KEY);
    if (storedTheme === 'light' || storedTheme === 'dark') {
        document.documentElement.dataset.theme = storedTheme;
    }

    try {
        meta = await api('/api/v1/meta');
    } catch {
        meta = { ai: { enabled: false }, limits: {}, auth: { enabled: false } };
    }

    if (bootstrap?.viewer) {
        session = {
            signedIn: true,
            authEnabled: Boolean(bootstrap.authEnabled),
            viewer: bootstrap.viewer,
            github: { connected: false, missingScopes: ['repo'], needsReauthorization: false },
        };
        renderAuthChrome();
        void loadSession();
    } else {
        await loadSession();
    }

    if (bootstrap?.kind === 'unsupported') {
        setContent([stateBlock({
            title: 'Unsupported URL',
            body: 'DiffStudy understands repository, pull request, commit, and compare URLs. Paste one above.',
            tone: 'warning',
            actions: [el('a', { class: 'button', href: '/', text: 'Go home', 'data-route': '' })],
        })]);
        return;
    }

    await render();
}

if (!globalThis.__DIFFSTUDY_DISABLE_AUTO_START__) {
    document.addEventListener('keydown', handleChangeNavKeydown);
    void start();
}
