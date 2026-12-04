// Shell chrome: dialogs, menus, the narrow-width Study sheet, theme, the AI
// status pill and its coding-agent CLI dialog, keyboard help and the repo dialog.

import { $, $$, h, clear, icon, announce } from './dom.js';
import { apiGet, apiPost, getRepo } from './api.js';
import { state, isNarrow, isPhone } from './state.js';
import { initResize, syncResizers } from './resize.js';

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

export function closeDialogs() {
    for (const dialog of $$('dialog[open]')) dialog.close();
    for (const popover of $$(':popover-open')) popover.hidePopover();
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
        if (opener?.isConnected && (!overlayOpen() || opener.closest('dialog[open]'))) opener.focus({ preventScroll: true });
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
    $('#main')?.classList.add('is-study-open');
    setSheetBodyInert(false);
    $('#studyToggle').setAttribute('aria-expanded', 'true');
    syncResizers();
    if (focus) requestAnimationFrame(() => (panel.querySelector('.goal:not(:disabled)') || $('#askInput')).focus({ preventScroll: true }));
}

export function closeStudy({ restoreFocus = true } = {}) {
    const panel = $('#studyPanel');
    if (!panel.classList.contains('is-open')) return false;
    const hadFocus = panel.contains(document.activeElement);
    panel.classList.remove('is-open');
    $('#main')?.classList.remove('is-study-open');
    setSheetBodyInert(true);
    $('#studyToggle').setAttribute('aria-expanded', 'false');
    syncResizers();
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
    syncResizers();
}

function syncSheetMode() {
    const panel = $('#studyPanel');
    if (isNarrow()) {
        if (!studyOpen()) setSheetBodyInert(true);
        $('#main')?.classList.toggle('is-study-open', studyOpen());
        measurePeek();
    } else {
        panel.classList.remove('is-open');
        $('#main')?.classList.remove('is-study-open');
        setSheetBodyInert(false);
        $('#studyToggle').setAttribute('aria-expanded', 'false');
        syncResizers();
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
        if (!studyOpen() || !isPhone() || overlayOpen()) return;
        const path = event.composedPath();
        if (path.includes($('#studyPanel')) || path.includes($('#studyToggle'))) return;
        if (path.some((node) => node instanceof Element && (node.matches('[popover], dialog, #coachHud')))) return;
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

function harnessStateText(snapshot) {
    if (!snapshot) return 'Checking\u2026';
    return [authWords(snapshot), snapshot.version ? `v${snapshot.version.replace(/^v/, '')}` : null].filter(Boolean).join(' \u00b7 ');
}

// ---------- AI settings ----------

const modelLists = new Map();

function loadModels(provider, refresh = false) {
    if (refresh || !modelLists.has(provider)) {
        const pending = apiGet('/models', { provider, refresh }).then((res) => {
            if ((!res.success || res.data.error) && modelLists.get(provider) === pending) modelLists.delete(provider);
            return res;
        });
        modelLists.set(provider, pending);
    }
    return modelLists.get(provider);
}

const sameChoice = (a, b) => a.provider === b.provider && a.model === b.model && a.effort === b.effort;

/**
 * The AI settings form. The harness list is the picker: one radio row per CLI
 * (or API key or local model), and the model and thinking fields below follow
 * the selected row. `setSnapshots` fills in each CLI's sign-in state once the
 * slower harness check answers.
 */
function aiSettingsForm(settings, { saveBtn, status }) {
    const byId = new Map(settings.providers.map((p) => [p.id, p]));
    let saved = { provider: settings.provider, model: settings.model, effort: settings.effort };
    let choice = { ...saved };
    let snapshots = new Map();
    let snapshotError = '';
    let models = [];
    let modelRequest = 0;
    let saving = false;
    let message = '';

    const cliList = h('div', { class: 'harness-list', role: 'radiogroup', 'aria-labelledby': 'aiHarnessTitle' });
    const otherList = h('div', { class: 'harness-list', role: 'radiogroup', 'aria-label': 'API keys and local models' });
    const more = h('details', { class: 'harness-more' }, h('summary', {}, icon('chevronRight', { size: 14 }), 'API keys and local models'), otherList);
    more.open = byId.get(saved.provider)?.kind !== 'cli';
    const cliNote = h('p', { class: 'dialog-note harness-note' });

    const legend = h('legend', {});
    const datalist = h('datalist', { id: 'aiModels' });
    const modelInput = h('input', { id: 'aiModel', type: 'text', list: 'aiModels', spellcheck: 'false', autocomplete: 'off' });
    const modelNote = h('span', { class: 'field-note' });
    const effortSel = h('select', { id: 'aiEffort' });
    const effortNote = h('span', { class: 'field-note' });

    const form = h('form', { id: 'aiForm', class: 'ai-form' },
        h('h3', { class: 'sec-title', id: 'aiHarnessTitle' }, 'Harness'),
        cliList, cliNote, more,
        h('fieldset', { class: 'ai-model' }, legend,
            h('div', { class: 'ai-model-grid' },
                h('div', { class: 'field' }, h('label', { for: 'aiModel' }, 'Model'), modelInput, datalist, modelNote),
                h('div', { class: 'field' }, h('label', { for: 'aiEffort' }, 'Thinking'), effortSel, effortNote))));

    const current = () => ({ provider: choice.provider, model: modelInput.value.trim(), effort: effortSel.value });
    const providerOf = () => byId.get(choice.provider);

    const usable = (p) => {
        if (p.kind !== 'cli' || p.id === saved.provider) return true;
        const snap = snapshots.get(p.id);
        return !snap || (snap.installed && snap.status !== 'error');
    };

    const detail = (p, snap) => {
        if (p.id === saved.provider) {
            const parts = [`Runs ${saved.model || 'its default model'}`];
            if (p.efforts) parts.push(`${saved.effort || 'default'} thinking`);
            return parts.join(' \u00b7 ');
        }
        if (p.kind !== 'cli') return p.kind === 'local' ? 'Runs a model you have installed' : 'Uses your API key \u00b7 any model your account has';
        const text = snap?.message || snap?.blockedReason;
        if (text) return inlineCode(text);
        return snap?.installed ? h('code', {}, snap.command) : null;
    };

    const row = (p) => {
        const snap = snapshots.get(p.id);
        const enabled = usable(p);
        const dot = p.kind === 'cli'
            ? h('span', { class: `harness-dot${snap?.status === 'ready' ? ' is-ready' : snap?.status === 'warning' ? ' is-warning' : ''}`, 'aria-hidden': 'true' })
            : null;
        const stateText = p.kind === 'cli' ? harnessStateText(snap) : p.kind === 'local' ? 'On this machine' : 'API key';
        const info = detail(p, snap);
        return h('label', { class: `harness${p.id === choice.provider ? ' is-selected' : ''}${enabled ? '' : ' is-unavailable'}` },
            h('input', { type: 'radio', name: 'aiProvider', value: p.id, checked: p.id === choice.provider, disabled: !enabled || !settings.editable }),
            h('span', { class: 'harness-name' }, h('b', {}, p.label), p.id === saved.provider ? h('span', { class: 'harness-tag' }, 'In use') : null),
            h('span', { class: 'harness-state' }, dot, stateText),
            info ? h('span', { class: 'harness-msg' }, info) : null);
    };

    const radios = () => [...form.querySelectorAll('input[name="aiProvider"]')];

    const paintRows = () => {
        const focused = radios().find((radio) => radio === document.activeElement)?.value;
        const clis = settings.providers.filter((p) => p.kind === 'cli');
        const installedFirst = [...clis].sort((a, b) => Number(!!snapshots.get(b.id)?.installed) - Number(!!snapshots.get(a.id)?.installed));
        clear(cliList).append(...installedFirst.map(row));
        clear(otherList).append(...settings.providers.filter((p) => p.kind !== 'cli').map(row));
        cliNote.textContent = snapshotError;
        cliNote.hidden = !snapshotError;
        // Rebuilding the rows drops focus; a keyboard user stays on the radio they were on.
        if (focused) radios().find((radio) => radio.value === focused)?.focus();
    };

    const paintEffort = (keep) => {
        const provider = providerOf();
        const model = modelInput.value.trim();
        const chosen = models.find((m) => model ? m.id === model : m.default);
        const levels = chosen?.efforts ?? provider?.efforts ?? [];
        clear(effortSel);
        if (!provider?.efforts) {
            effortSel.append(h('option', { value: '' }, provider?.id === 'cursor-cli' ? 'Set by the model' : 'Not available'));
            effortSel.disabled = true;
            clear(effortNote);
            if (provider?.id === 'cursor-cli') effortNote.append('Pick a model ending in ', h('code', {}, '-high'), ' or ', h('code', {}, '-xhigh'), '.');
            return;
        }
        effortSel.append(h('option', { value: '' }, 'Default'), ...levels.map((level) => h('option', { value: level }, level)));
        effortSel.value = levels.includes(keep) ? keep : '';
        effortSel.disabled = !settings.editable;
        clear(effortNote);
    };

    const paintModels = async (refresh = false) => {
        const request = ++modelRequest;
        const provider = providerOf();
        modelInput.placeholder = 'Default';
        models = [];
        clear(datalist);
        modelInput.disabled = !provider || !settings.editable;
        if (!provider) {
            legend.textContent = 'Model and thinking';
            modelNote.textContent = 'Pick a harness first.';
            paintEffort(choice.effort);
            sync();
            return;
        }
        legend.textContent = `Model and thinking for ${provider.label}`;
        modelNote.textContent = 'Loading models\u2026';
        paintEffort(choice.effort);
        const res = await loadModels(provider.id, refresh);
        if (request !== modelRequest) return;
        const list = res.success ? res.data : { models: [], error: res.error };
        models = list.models || [];
        datalist.append(...models.map((m) => h('option', { value: m.id }, [m.label, m.default ? '(default)' : ''].filter(Boolean).join(' '))));
        const fallback = models.find((m) => m.default);
        if (fallback) modelInput.placeholder = `Default (${fallback.label || fallback.id})`;
        const reload = h('button', { type: 'button', class: 'link-btn', onclick: () => void paintModels(true) }, 'Reload');
        clear(modelNote);
        if (list.error) modelNote.append(`Couldn\u2019t list models: ${list.error} Type a model id. `, reload);
        else if (!models.length) modelNote.append('Type a model id, or leave empty for the default.');
        else modelNote.append(`${models.length} model${models.length === 1 ? '' : 's'}. Leave empty for the default. `, reload);
        paintEffort(choice.effort);
        sync();
    };

    const sync = () => {
        const now = current();
        const dirty = !sameChoice(now, saved);
        saveBtn.disabled = saving || !dirty || !settings.editable;
        saveBtn.textContent = dirty && now.provider !== saved.provider ? `Save and use ${providerOf().label}` : 'Save';
        status.textContent = saving ? 'Saving\u2026' : dirty ? 'Unsaved changes' : message;
    };

    form.addEventListener('change', (event) => {
        if (event.target.name === 'aiProvider') {
            choice = { ...choice, provider: event.target.value };
            const back = choice.provider === saved.provider;
            modelInput.value = back ? saved.model : '';
            choice.effort = back ? saved.effort : '';
            effortSel.value = '';
            message = '';
            paintRows();
            void paintModels();
        } else if (event.target === effortSel) {
            choice.effort = effortSel.value;
        }
        sync();
    });
    modelInput.addEventListener('input', () => {
        paintEffort(choice.effort);
        sync();
    });

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (saving || saveBtn.disabled) return;
        const wanted = current();
        saving = true;
        form.inert = true;
        sync();
        const res = await apiPost('/settings', wanted);
        saving = false;
        form.inert = false;
        if (!res.success) {
            message = res.error || 'Could not save.';
            status.textContent = message;
            saveBtn.disabled = false;
            return;
        }
        const previousProvider = choice.provider;
        Object.assign(settings, res.data);
        saved = { provider: res.data.provider, model: res.data.model, effort: res.data.effort };
        choice = { ...saved };
        modelInput.value = saved.model;
        const savedProvider = byId.get(saved.provider);
        message = res.data.warning || res.data.providerError || `Saved. ${savedProvider.label} runs from the next request.`;
        if (savedProvider && savedProvider.kind !== 'cli') more.open = true;
        paintRows();
        if (previousProvider !== saved.provider) void paintModels();
        else paintEffort(saved.effort);
        sync();
        announce('AI settings saved.');
        const fresh = await apiGet('/status');
        if (fresh.success) {
            state.status = fresh.data;
            renderAiPill();
        }
    });

    if (!settings.editable) {
        modelInput.disabled = true;
        saveBtn.hidden = true;
        message = 'This server is reachable from other machines, so change these with diffstudy config.';
    } else if (settings.shellOverrides.length) {
        const keys = settings.shellOverrides;
        message = `Your shell sets ${keys.join(', ')}, which win${keys.length === 1 ? 's' : ''} over what you save here.`;
    } else if (settings.providerError) {
        message = 'Pick a harness and save to replace the saved provider.';
    }
    modelInput.value = saved.model;
    paintRows();
    void paintModels();

    return {
        el: form,
        setSnapshots(list, error) {
            snapshots = new Map(list.map((snap) => [snap.id, snap]));
            snapshotError = error ? `Couldn\u2019t check the CLIs: ${error}` : '';
            paintRows();
        },
    };
}

let harnessSeq = 0;

async function fillHarnesses(refresh = false) {
    const seq = ++harnessSeq;
    const body = $('#harnessBody');
    const foot = $('#harnessFoot');
    clear(body);
    clear(foot);
    const notice = state.status?.llm?.available ? null : state.status?.notice;

    const checkBtn = h('button', { type: 'button', class: 'sec-btn' }, icon('refresh'), h('span', { class: 'btn-label' }, 'Check CLIs again'));
    checkBtn.addEventListener('click', () => void fillHarnesses(true));
    const status = h('p', { class: 'dialog-foot-status', role: 'status' });
    const saveBtn = h('button', { type: 'submit', form: 'aiForm', class: 'pri-btn', disabled: true }, 'Save');
    foot.append(checkBtn, status, saveBtn);

    body.append(h('p', { class: 'ai-intro' }, 'DiffStudy runs a model only when you ask: Understand, Check, a skill, or a question. Without one, every action offers a brief to paste into your AI app.'));
    if (notice) body.append(h('p', { class: 'ai-notice' }, h('b', {}, notice.title), ' ', notice.reason || ''));

    const settingsRes = await apiGet('/settings');
    if (seq !== harnessSeq) return;
    if (!settingsRes.success) {
        body.append(h('p', { class: 'ai-notice' }, settingsRes.error || 'Could not read the AI settings.'));
        saveBtn.hidden = true;
        return;
    }
    if (settingsRes.data.providerError) body.append(h('p', { class: 'ai-notice' }, settingsRes.data.providerError));
    const form = aiSettingsForm(settingsRes.data, { saveBtn, status });
    body.append(form.el);

    checkBtn.disabled = true;
    const res = refresh ? await apiPost('/harnesses/refresh', {}) : await apiGet('/harnesses');
    if (seq !== harnessSeq) return;
    checkBtn.disabled = false;
    const harnesses = res.success ? res.data.harnesses || [] : [];
    form.setSnapshots(harnesses, res.success ? '' : res.error || 'no answer');
    const signedIn = harnesses.filter((x) => x.installed && x.auth?.status === 'authenticated').map((x) => x.displayName);
    announce(signedIn.length ? `${signedIn.join(', ')} signed in.` : 'No signed-in CLI found.');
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
    initResize({ openStudy, closeStudy, studyOpen });
    wireTheme();
    wireRepo();
    $('#aiStatus').addEventListener('click', openHarnesses);
    $('#helpBtn').addEventListener('click', openHelp);
    $('#repoBtn').addEventListener('click', openRepo);
}
