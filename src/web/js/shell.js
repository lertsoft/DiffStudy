// Shell chrome: dialogs, menus, the narrow-width Study sheet, theme, the AI
// status pill and its coding-agent CLI dialog, keyboard help and the repo dialog.

import { $, $$, h, clear, icon, spinner, announce, copyText } from './dom.js';
import { apiGet, apiPost, getRepo } from './api.js';
import { state, isNarrow } from './state.js';

// ---------- Dialogs ----------

const openers = new WeakMap();
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])';

export function showDialog(dialog, { focus } = {}) {
    if (dialog.open) return;
    const active = document.activeElement;
    openers.set(dialog, active && active !== document.body ? active : null);
    for (const popover of $$(':popover-open')) popover.hidePopover();
    dialog.showModal();
    const target = focus ? $(focus, dialog) : $('.dialog-body ' + FOCUSABLE, dialog) || $(FOCUSABLE, dialog);
    if (target) target.focus();
}

export function overlayOpen() {
    return Boolean($('dialog[open]') || $(':popover-open'));
}

function wireDialog(dialog) {
    dialog.addEventListener('click', (event) => {
        if (event.target.closest('[data-close]')) dialog.close();
    });
    dialog.addEventListener('pointerdown', (event) => {
        if (event.target !== dialog) return;
        const box = dialog.getBoundingClientRect();
        const outside = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
        if (outside) dialog.close();
    });
    dialog.addEventListener('keydown', (event) => {
        if (event.key !== 'Tab') return;
        const items = $$(FOCUSABLE, dialog).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    });
    dialog.addEventListener('close', () => {
        const opener = openers.get(dialog);
        openers.delete(dialog);
        if (opener && opener.isConnected && !overlayOpen()) opener.focus({ preventScroll: true });
    });
}

// ---------- Menus (popover) ----------

function wireMenu(menu) {
    const invokers = () => $$(`[popovertarget="${menu.id}"]`);
    menu.addEventListener('toggle', (event) => {
        const open = event.newState === 'open';
        for (const invoker of invokers()) invoker.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) {
            const first = $$('[role="menuitem"]:not([disabled]):not([hidden])', menu)[0];
            if (first) requestAnimationFrame(() => first.focus());
            placeMenu(menu, invokers()[0]);
        }
    });
    menu.addEventListener('keydown', (event) => {
        const items = $$('[role="menuitem"]:not([disabled]):not([hidden])', menu);
        const index = items.indexOf(document.activeElement);
        let next = -1;
        if (event.key === 'ArrowDown') next = (index + 1) % items.length;
        else if (event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = items.length - 1;
        if (next >= 0) {
            event.preventDefault();
            items[next].focus();
        }
    });
}

function placeMenu(menu, invoker) {
    if (!invoker) return;
    const box = invoker.getBoundingClientRect();
    const width = menu.offsetWidth;
    const left = Math.max(8, Math.min(box.right - width, window.innerWidth - width - 8));
    let top = box.bottom + 6;
    if (top + menu.offsetHeight > window.innerHeight - 8) top = Math.max(8, box.top - menu.offsetHeight - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
}

// ---------- Study sheet (narrow widths) ----------

const SHEET_BODY = ['#quizBanner', '#studyScroll', '#askForm'];

function setSheetBodyInert(inert) {
    for (const selector of SHEET_BODY) $(selector).inert = inert;
}

export function openStudy({ focus = true } = {}) {
    if (!isNarrow()) return;
    const panel = $('#studyPanel');
    if (panel.classList.contains('is-open')) return;
    panel.classList.add('is-open');
    setSheetBodyInert(false);
    $('#studyToggle').setAttribute('aria-expanded', 'true');
    if (focus) requestAnimationFrame(() => (panel.querySelector('.goal:not(:disabled)') || $('#askInput')).focus({ preventScroll: true }));
}

export function closeStudy({ restoreFocus = true } = {}) {
    const panel = $('#studyPanel');
    if (!panel.classList.contains('is-open')) return false;
    const hadFocus = panel.contains(document.activeElement);
    panel.classList.remove('is-open');
    setSheetBodyInert(true);
    $('#studyToggle').setAttribute('aria-expanded', 'false');
    if (restoreFocus && hadFocus) $('#studyToggle').focus({ preventScroll: true });
    return true;
}

export function studyOpen() {
    return $('#studyPanel').classList.contains('is-open');
}

/** The closed sheet keeps its header and the two goals in view. */
function measurePeek() {
    const panel = $('#studyPanel');
    const goals = $('.goals', panel);
    const peek = goals.offsetTop + goals.offsetHeight;
    document.documentElement.style.setProperty('--ds-peek', `${peek}px`);
}

function syncSheetMode() {
    const panel = $('#studyPanel');
    if (isNarrow()) {
        if (!studyOpen()) setSheetBodyInert(true);
        measurePeek();
    } else {
        panel.classList.remove('is-open');
        setSheetBodyInert(false);
        $('#studyToggle').setAttribute('aria-expanded', 'false');
    }
}

function wireSheet() {
    $('#studyToggle').addEventListener('click', () => (studyOpen() ? closeStudy() : openStudy()));
    $('#studyClose').addEventListener('click', () => closeStudy());
    $('.goals').addEventListener('click', (event) => {
        if (event.target.closest('.goal') && isNarrow()) openStudy({ focus: false });
    });
    new ResizeObserver(() => { if (isNarrow() && !studyOpen()) measurePeek(); }).observe($('.goals'));
    document.addEventListener('pointerdown', (event) => {
        if (!studyOpen() || overlayOpen()) return;
        const path = event.composedPath();
        if (path.includes($('#studyPanel')) || path.includes($('#studyToggle'))) return;
        if (path.some((node) => node instanceof Element && (node.matches('[popover], dialog')))) return;
        closeStudy({ restoreFocus: false });
    });
    window.matchMedia('(max-width: 1179px)').addEventListener('change', syncSheetMode);
    syncSheetMode();
}

// ---------- Theme ----------

const THEME_KEY = 'diffstudy.theme';

function applyTheme(value) {
    const root = document.documentElement;
    if (value === 'light' || value === 'dark') root.dataset.theme = value;
    else delete root.dataset.theme;
    const dark = value === 'dark' || (value !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
    $('meta[name="theme-color"]').setAttribute('content', dark ? '#000000' : '#141414');
}

function wireTheme() {
    let saved = 'system';
    try { saved = localStorage.getItem(THEME_KEY) || 'system'; } catch { /* storage blocked */ }
    const forced = new URLSearchParams(location.search).get('theme');
    if (['light', 'dark', 'system'].includes(forced)) saved = forced;
    applyTheme(saved);
    for (const radio of $$('input[name="theme"]')) {
        radio.checked = radio.value === saved;
        radio.addEventListener('change', () => {
            if (!radio.checked) return;
            try { localStorage.setItem(THEME_KEY, radio.value); } catch { /* storage blocked */ }
            applyTheme(radio.value);
        });
    }
}

// ---------- AI status ----------

export function renderAiPill() {
    const pill = $('#aiStatus');
    const text = $('#aiStatusText');
    clear(text);
    const llm = state.status?.llm;
    if (!state.status) {
        text.append('AI status unknown');
        pill.setAttribute('aria-label', 'AI status unknown. Show coding-agent CLIs');
        return;
    }
    if (llm?.available) {
        const name = llm.model ? `${llm.provider}/${llm.model}` : llm.provider;
        text.append('AI ', h('span', { class: 'ai-name' }, name));
        pill.setAttribute('aria-label', `AI provider ${name}. Show coding-agent CLIs`);
    } else {
        text.append('No AI provider · ', h('b', {}, 'Set up'));
        pill.setAttribute('aria-label', 'No AI provider is set up. Show coding-agent CLIs and how to set one up');
    }
}

function authWords(harness) {
    if (!harness.installed) return 'Not installed';
    if (harness.auth?.status === 'authenticated') return 'Signed in';
    if (harness.auth?.status === 'unauthenticated') return 'Signed out';
    return 'Sign-in unknown';
}

function inlineCode(text) {
    return String(text).split(/`([^`]+)`/).map((part, index) => (index % 2 ? h('code', {}, part) : part));
}

function harnessRow(harness, provider) {
    const dot = harness.status === 'ready' ? ' is-ready' : harness.status === 'warning' ? ' is-warning' : '';
    const li = h('li', { class: `harness${provider && provider === harness.id ? ' is-in-use' : ''}` },
        h('span', { class: `harness-dot${dot}`, 'aria-hidden': 'true' }),
        h('b', {}, harness.displayName),
        h('span', { class: 'harness-state' }, [authWords(harness), harness.version ? `v${harness.version.replace(/^v/, '')}` : null].filter(Boolean).join(' · ')));
    const message = harness.message || harness.blockedReason;
    if (message) li.append(h('span', { class: 'harness-msg' }, inlineCode(message)));
    else if (harness.installed) li.append(h('span', { class: 'harness-msg' }, h('code', {}, harness.command)));
    return li;
}

async function fillHarnesses(refresh = false) {
    const body = $('#harnessBody');
    clear(body);
    const llm = state.status?.llm;
    const notice = state.status?.notice;

    if (llm?.available) {
        body.append(h('p', { class: 'status-line' },
            h('span', {}, 'DiffStudy\u2019s model: ', h('b', {}, llm.model ? `${llm.provider}/${llm.model}` : llm.provider)),
            h('span', { class: 'dialog-note' }, llm.providerSource === 'detected' ? 'detected' : llm.providerSource === 'chosen' ? 'chosen in config' : '')));
    } else {
        body.append(h('p', {}, h('b', {}, notice?.title || 'No AI provider is set up yet.'), ' ', notice?.reason || ''));
        body.append(h('p', { class: 'status-line' },
            h('span', {}, 'Set one up in a terminal:'),
            h('code', {}, notice?.fixCommand || 'diffstudy config'),
            copyButton(notice?.fixCommand || 'diffstudy config')));
    }
    body.append(h('p', {}, 'DiffStudy runs a model only when you ask: Understand, Check, a skill, or a question. Without one, every action offers a brief to paste into your AI app.'));

    body.append(h('h3', { class: 'sec-title' }, 'Coding-agent CLIs on this machine'));
    const list = h('ul', { class: 'harness-list', 'aria-busy': 'true' }, h('li', { class: 'harness' }, spinner(), h('span', {}, 'Looking for CLIs…')));
    body.append(list);
    const refreshBtn = h('button', { type: 'button', class: 'sec-btn' }, icon('refresh'), h('span', { class: 'btn-label' }, 'Check again'));
    refreshBtn.addEventListener('click', () => void fillHarnesses(true));
    body.append(h('div', { class: 'dialog-actions' }, refreshBtn));

    const res = refresh ? await apiPost('/harnesses/refresh', {}) : await apiGet('/harnesses');
    list.removeAttribute('aria-busy');
    clear(list);
    if (!res.success) {
        list.append(h('li', { class: 'harness' }, h('span'), h('span', {}, res.error || 'Could not list CLIs.')));
        return;
    }
    const harnesses = res.data.harnesses || [];
    if (!harnesses.length) {
        list.append(h('li', { class: 'harness' }, h('span'), h('span', {}, 'None found.')));
        return;
    }
    const sorted = [...harnesses].sort((a, b) => Number(b.installed) - Number(a.installed));
    for (const harness of sorted) list.append(harnessRow(harness, res.data.provider));
    const signedIn = harnesses.filter((x) => x.installed && x.auth?.status === 'authenticated').map((x) => x.displayName);
    announce(signedIn.length ? `${signedIn.join(', ')} signed in.` : 'No signed-in CLI found.');
}

function copyButton(text) {
    const button = h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Copy ${text}` }, icon('copy'));
    button.addEventListener('click', async () => {
        if (await copyText(text)) announce('Copied.');
    });
    return button;
}

export function openHarnesses() {
    void fillHarnesses(false);
    showDialog($('#harnessDialog'), { focus: '[data-close]' });
}

export function openHelp() {
    showDialog($('#helpDialog'), { focus: '[data-close]' });
}

export function openRepo() {
    $('#repoPath').textContent = state.status?.repo || getRepo() || '';
    $('#repoInput').value = getRepo();
    toggleBrowser(false);
    showDialog($('#repoDialog'), { focus: '#repoInput' });
}

let browseSeq = 0;
let browseParent;

function toggleBrowser(open) {
    $('#repoBrowser').hidden = !open;
    $('#repoBrowseBtn').setAttribute('aria-expanded', String(open));
    if (open) void browseStart();
}

// Start where the typed path points, falling back to the allowed roots.
async function browseStart() {
    const typed = $('#repoInput').value.trim();
    if (typed && await browseTo(typed, { quiet: true })) return;
    await browseTo(null);
}

/** List `path` (null: the allowed roots). Resolves to whether it listed. */
async function browseTo(path, { quiet = false } = {}) {
    const seq = ++browseSeq;
    const list = $('#repoBrowserList');
    list.setAttribute('aria-busy', 'true');
    const res = await apiGet('/folders', path ? { path } : {});
    if (seq !== browseSeq) return false;
    list.removeAttribute('aria-busy');
    if (!res.success) {
        if (quiet) return false;
        clear(list);
        list.append(h('li', { class: 'repo-browser-msg' }, res.error || 'Could not list folders.'));
        return false;
    }

    const listing = res.data;
    // A single root has nothing to choose between, so open it straight away.
    if (!listing.path && listing.roots.length === 1) return browseTo(listing.roots[0]);

    browseParent = listing.path ? listing.parent : undefined;
    if (browseParent === null && listing.roots.length === 1) browseParent = undefined;
    $('#repoUpBtn').disabled = browseParent === undefined;
    $('#repoBrowserPath').textContent = listing.path || 'Allowed folders';
    $('#repoBrowserPath').parentElement.title = listing.path || '';
    if (listing.path) $('#repoInput').value = listing.path;

    clear(list);
    for (const folder of listing.folders) {
        list.append(h('li', {}, h('button', {
            type: 'button',
            title: folder.path,
            onclick: () => void browseTo(folder.path),
        }, h('span', { class: 'repo-browser-name' }, folder.name), folder.repo ? h('span', { class: 'repo-browser-tag' }, 'git') : null)));
    }
    if (!listing.folders.length) list.append(h('li', { class: 'repo-browser-msg' }, 'No folders here.'));
    if (listing.truncated) list.append(h('li', { class: 'repo-browser-msg' }, `Showing the first ${listing.folders.length} folders. Type the rest of the path above.`));
    if (browseParent === undefined) {
        list.append(h('li', { class: 'repo-browser-msg' }, 'To browse beyond this, add a parent folder to DIFFSTUDY_ALLOWED_REPO_ROOTS and restart.'));
    }
    return true;
}

function wireRepo() {
    $('#repoBrowseBtn').addEventListener('click', () => toggleBrowser($('#repoBrowser').hidden));
    $('#repoUpBtn').addEventListener('click', () => {
        if (browseParent !== undefined) void browseTo(browseParent);
    });
    $('#repoForm').addEventListener('submit', (event) => {
        event.preventDefault();
        const value = $('#repoInput').value.trim();
        const url = new URL(location.href);
        url.search = '';
        url.hash = '';
        if (value) url.searchParams.set('repo', value);
        location.assign(url.toString());
    });
}

export function initShell() {
    for (const dialog of $$('dialog')) wireDialog(dialog);
    for (const menu of $$('.menu[popover]')) wireMenu(menu);
    wireSheet();
    wireTheme();
    wireRepo();
    $('#aiStatus').addEventListener('click', openHarnesses);
    $('#helpBtn').addEventListener('click', openHelp);
    $('#repoBtn').addEventListener('click', openRepo);
}
