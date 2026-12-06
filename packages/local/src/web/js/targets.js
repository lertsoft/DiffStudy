// Choosing what to read: the target tabs, the commit / compare / branch
// pickers, the separate branch check-out, and the URL that records it all.

import { $, $$, h, append, clear, icon, spinner, relTime, plural, announce, emitEvent } from './dom.js';
import { apiGet, apiPost, getRepo } from './api.js';
import { state, actions, VIEWS, VIEW_LABELS, isNarrow } from './state.js';
import { showDialog } from './shell.js';

const HISTORY_LIMIT = 100;
/** Most commits the commit picker reads as one change. */
const MAX_STACK = 5;
let commits = null;
let branchData = null;

// ---------- URL ----------

/** Target and view from the query string; null target means "needs a pick". */
export function readUrl() {
    const q = new URLSearchParams(location.search);
    const flag = (name) => ['1', 'true', 'yes', 'on'].includes((q.get(name) || '').toLowerCase());
    const workspaceLink = ['view', 'commit', 'base', 'staged', 'project', 'demo', 'station', 'do'].some((key) => q.has(key));
    const out = { workspaceLink, repo: q.get('repo') || '', demo: flag('demo'), station: Number(q.get('station')) || null, run: q.get('do') || '' };
    if (flag('project')) return { ...out, view: 'project', target: { kind: 'project' } };
    if (flag('staged')) return { ...out, view: 'staged', target: { kind: 'staged' } };
    if (q.get('commit')) {
        const target = { kind: 'commit', commit: q.get('commit') };
        if (q.get('compare')) target.compare = q.get('compare');
        const span = Number(q.get('span'));
        if (target.compare && Number.isInteger(span) && span >= 2 && span <= MAX_STACK) target.span = span;
        return { ...out, view: target.compare && !target.span ? 'compare' : 'commit', target };
    }
    if (q.get('base')) {
        return { ...out, view: 'branch', target: { kind: 'branch', base: q.get('base'), head: q.get('head') || 'HEAD', direct: flag('direct') } };
    }
    const view = VIEWS.includes(q.get('view')) ? q.get('view') : 'local';
    return { ...out, view, target: view === 'local' ? { kind: 'local' } : null };
}

export function writeUrl() {
    const q = new URLSearchParams();
    const current = new URLSearchParams(location.search);
    if (getRepo()) q.set('repo', getRepo());
    if (current.get('theme')) q.set('theme', current.get('theme'));
    if (state.demo) {
        q.set('demo', '1');
    } else {
        const t = state.target;
        if (!t) {
            if (state.view !== 'local') q.set('view', state.view);
        } else if (t.kind === 'staged') q.set('staged', '1');
        else if (t.kind === 'project') q.set('project', '1');
        else if (t.kind === 'commit') {
            q.set('commit', t.commit);
            if (t.compare) q.set('compare', t.compare);
            if (t.compare && t.span) q.set('span', String(t.span));
        } else if (t.kind === 'branch') {
            q.set('base', t.base);
            if (t.head && t.head !== 'HEAD') q.set('head', t.head);
            if (t.direct) q.set('direct', '1');
        }
    }
    const station = state.route.stations[state.current];
    if (station?.number && state.current > 0) q.set('station', String(station.number));
    const search = q.toString();
    const url = `${location.pathname}${search ? `?${search}` : ''}${location.hash}`;
    if (url !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(history.state, '', url);
}

// ---------- Tabs ----------

export function paintTabs() {
    for (const tab of $$('#targetBar [role="tab"]')) {
        const on = tab.dataset.view === state.view && !state.demo;
        tab.setAttribute('aria-selected', on ? 'true' : 'false');
        tab.tabIndex = on || (state.demo && tab.dataset.view === 'local') ? 0 : -1;
    }
    const select = $('#targetSelect');
    select.querySelector('option[value="demo"]').hidden = !state.demo;
    select.value = state.demo ? 'demo' : state.view;
    $('#targetPanel').setAttribute('aria-labelledby', `tab-${state.view}`);
}

/** Switch view. Views that need a choice reuse the last one or open their picker. */
export function selectView(view, { openPicker: forcePicker = false } = {}) {
    if (!VIEWS.includes(view)) return;
    if (state.demo) actions.exitDemo({ silent: true });
    state.view = view;
    paintTabs();
    emitEvent('view-change', { view });
    if (view === 'local') return actions.setTarget({ kind: 'local' });
    if (view === 'staged') return actions.setTarget({ kind: 'staged' });
    if (view === 'project') return actions.setTarget({ kind: 'project' });
    const chosen = state.chosen[view];
    if (chosen && !forcePicker) return actions.setTarget(chosen);
    actions.setTarget(null);
    openPicker(view);
    return undefined;
}

export function stepView(delta) {
    const index = VIEWS.indexOf(state.view);
    selectView(VIEWS[(index + delta + VIEWS.length) % VIEWS.length]);
}

function wireTabs() {
    const bar = $('#targetBar');
    bar.addEventListener('click', (event) => {
        const tab = event.target.closest('[role="tab"]');
        if (!tab) return;
        const view = tab.dataset.view;
        if (view === state.view && !state.demo && ['commit', 'compare', 'branch'].includes(view)) openPicker(view);
        else selectView(view);
    });
    bar.addEventListener('keydown', (event) => {
        const tabs = $$('[role="tab"]', bar);
        const index = tabs.indexOf(document.activeElement);
        if (index < 0) return;
        let next = -1;
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabs.length - 1;
        if (next < 0) return;
        event.preventDefault();
        event.stopPropagation();
        tabs[next].focus();
        selectView(tabs[next].dataset.view);
    });
    $('#targetSelect').addEventListener('change', (event) => selectView(event.target.value));
    $('#changeTargetBtn').addEventListener('click', () => openPicker(state.view));
}

// ---------- Scope text for the sub band ----------

export function scopeParts() {
    if (state.demo) return { label: 'Demo PR', detail: state.fixture?.title?.replace(/^Demo PR:\s*/, '') || '' };
    const t = state.target;
    if (!t) {
        const ask = { commit: 'Pick a commit', compare: 'Pick two commits', branch: 'Pick two branches' };
        return { label: VIEW_LABELS[state.view], detail: ask[state.view] || '' };
    }
    const short = (ref) => (/^[0-9a-f]{12,40}$/i.test(ref) ? ref.slice(0, 7) : ref);
    if (t.kind === 'commit' && !t.compare) {
        return { label: `Commit ${short(t.commit)}`, detail: state.diff?.commitSubject || '' };
    }
    if (t.kind === 'commit' && t.span) return { label: `${t.span} commits`, detail: `Back to back, ending at ${short(t.compare)}` };
    if (t.kind === 'commit') return { label: 'Compare commits', detail: `${short(t.commit)} \u2192 ${short(t.compare)}` };
    if (t.kind === 'branch') {
        return { label: 'Branch', detail: `${t.base}${t.direct ? '..' : '...'}${t.head || 'HEAD'} \u00b7 ${t.direct ? 'direct' : 'since they split'}` };
    }
    return { label: VIEW_LABELS[t.kind] || state.diff?.scope || '', detail: '' };
}

// ---------- Pickers ----------

function picker() {
    return $('#pickerPop');
}

function placePicker() {
    const pop = picker();
    const anchor = isNarrow() ? $('#targetSelect') : $('#targetBar');
    const box = anchor.getBoundingClientRect();
    const width = pop.offsetWidth;
    const left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(box.bottom + 8)}px`;
}

function pickerShell(title, body, foot) {
    const pop = picker();
    clear(pop);
    append(pop, [
        h('div', { class: 'picker-head' },
            h('h2', { id: 'pickerTitle' }, title),
            h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: () => pop.hidePopover() }, icon('close'))),
        h('div', { class: 'picker-body' }, body),
        foot ? h('div', { class: 'picker-foot' }, foot) : null,
    ]);
    if (!pop.matches(':popover-open')) pop.showPopover();
    placePicker();
}

export function openPicker(view) {
    if (view === 'commit') void commitPicker();
    else if (view === 'compare') void comparePicker();
    else if (view === 'branch') void branchPicker();
}

function loadingBody(text) {
    return h('p', { class: 'picker-msg' }, spinner(), ' ', text);
}

async function loadCommits() {
    if (commits) return { success: true, data: commits };
    const res = await apiGet('/history', { limit: HISTORY_LIMIT });
    if (res.success) commits = res.data;
    return res;
}

function commitMeta(commit) {
    return [commit.author, relTime(commit.date), commit.files?.length ? plural(commit.files.length, 'file') : null].filter(Boolean).join(' \u00b7 ');
}

function subjectOf(commit) {
    return String(commit.message || '').split('\n')[0] || '(no message)';
}

function errorBody(res) {
    return h('div', { class: 'picker-msg' }, h('p', {}, res.error || 'Could not load the history.'), res.hint ? h('p', {}, res.hint) : null);
}

/** Return the first-parent path from newest to oldest within the loaded history. */
export function traceCommitStack(byHash, newest, oldest) {
    const path = [];
    for (let commit = byHash.get(newest); commit && path.length < MAX_STACK; commit = byHash.get(commit.parent)) {
        path.push(commit);
        if (commit.hash === oldest) return path;
    }
    return null;
}

function runTarget(run) {
    const newest = run[0];
    const oldest = run.at(-1);
    if (run.length === 1) return { kind: 'commit', commit: newest.hash };
    return { kind: 'commit', commit: oldest.parent, compare: newest.hash, span: run.length };
}

function currentRun(byHash, target) {
    if (!target?.span) return null;
    const newest = commits.find((c) => c.hash.startsWith(target.compare));
    const run = [];
    let commit = newest;
    while (commit && run.length < target.span) {
        run.push(commit);
        commit = byHash.get(commit.parent);
    }
    return run.length === target.span && run.at(-1).parent?.startsWith(target.commit) ? run : null;
}

async function commitPicker() {
    pickerShell('Pick a commit', loadingBody('Loading recent commits…'));
    const res = await loadCommits();
    if (!res.success) return pickerShell('Pick a commit', errorBody(res));
    if (!commits.length) return pickerShell('Pick a commit', h('p', { class: 'picker-msg' }, 'This repository has no commits yet.'));
    const target = state.target?.kind === 'commit' ? state.target : null;
    const current = target && !target.compare ? target.commit : null;
    const canStack = commits.length > 1 && commits.some((c) => c.parent);
    const byHash = new Map(commits.map((commit) => [commit.hash, commit]));
    let run = currentRun(byHash, target);

    const open = (chosen) => {
        picker().hidePopover();
        state.chosen.commit = chosen;
        state.view = 'commit';
        paintTabs();
        actions.setTarget(chosen);
    };

    const nextRun = (commit) => {
        if (!run) return { path: [commit] };
        const newest = run[0];
        const oldest = run.at(-1);
        if (run.includes(commit)) {
            if (commit === newest) return { path: run.slice(1) };
            if (commit === oldest) return { path: run.slice(0, -1) };
            return { reason: 'Remove commits from either end so the rest stay back to back.' };
        }

        const path = traceCommitStack(byHash, commit.hash, oldest.hash) || traceCommitStack(byHash, newest.hash, commit.hash);
        if (!path) return { reason: `Only up to ${MAX_STACK} commits on the same first-parent path.` };
        if (!path.at(-1).parent) return { reason: 'The first commit in the repository cannot be combined with others.' };
        return { path };
    };

    const toggles = commits.map((commit) => {
        if (!canStack) return null;
        const button = h('button', { type: 'button', class: 'icon-btn stack-toggle', 'aria-label': `Include ${commit.hash.slice(0, 7)} ${subjectOf(commit)}` });
        button.addEventListener('click', () => {
            const { path, reason } = nextRun(commit);
            if (reason) return announce(reason);
            run = path.length ? path : null;
            paint();
            return undefined;
        });
        return button;
    });

    const list = h('ul', { class: 'commit-list' }, commits.map((commit, index) => h('li', { class: 'stack-row' },
        h('button', {
            type: 'button',
            class: 'commit',
            'aria-current': current && commit.hash.startsWith(current) ? 'true' : 'false',
            onclick: () => open({ kind: 'commit', commit: commit.hash }),
        },
        h('span', { class: 'sha' }, commit.hash.slice(0, 7)),
        h('span', { class: 'subject' }, subjectOf(commit)),
        h('span', { class: 'meta' }, commitMeta(commit))),
        toggles[index])));

    const note = h('span', { class: 'dialog-note' }, `The ${plural(commits.length, 'most recent commit')}, newest first. Shows what the commit changed against its parent.`,
        canStack ? ` Use + to read up to ${MAX_STACK} back-to-back commits as one change.` : '');
    const summary = h('span', { class: 'stack-summary', 'aria-live': 'polite' });
    const clearRun = h('button', { type: 'button', class: 'sec-btn', onclick: () => { run = null; paint(); } }, 'Clear');
    const go = h('button', { type: 'button', class: 'pri-btn', onclick: () => run && open(runTarget(run)) });

    function paint() {
        toggles.forEach((button, index) => {
            if (!button) return;
            const commit = commits[index];
            const inRun = run?.includes(commit);
            const { reason } = nextRun(commit);
            button.replaceChildren(icon(!inRun ? 'plus' : reason ? 'check' : 'minus'));
            button.setAttribute('aria-pressed', inRun ? 'true' : 'false');
            button.setAttribute('aria-disabled', reason ? 'true' : 'false');
            button.title = reason || (inRun ? 'Take out of the set' : 'Add to the set');
            button.parentElement?.classList.toggle('is-stacked', inRun);
        });
        const count = run?.length ?? 0;
        note.hidden = count > 0;
        summary.hidden = count === 0;
        clearRun.hidden = count === 0;
        go.hidden = count === 0;
        if (!count) return;
        summary.textContent = count === 1
            ? '1 commit selected. Add the ones right before or after it to read them together.'
            : `${count} commits selected, read as one change from ${run.at(-1).hash.slice(0, 7)}'s parent to ${run[0].hash.slice(0, 7)}.`;
        go.textContent = count === 1 ? 'Open commit' : `Read ${count} commits`;
    }

    pickerShell('Pick a commit', list, canStack ? [note, summary, h('span', { class: 'band-gap' }), clearRun, go] : note);
    paint();
    const focusTarget = $('.commit[aria-current="true"]', picker()) || $('.is-stacked .commit', picker()) || $('.commit', picker());
    focusTarget?.focus();
}

async function comparePicker() {
    pickerShell('Compare two commits', loadingBody('Loading recent commits…'));
    const res = await loadCommits();
    if (!res.success) return pickerShell('Compare two commits', errorBody(res));
    if (commits.length < 2) return pickerShell('Compare two commits', h('p', { class: 'picker-msg' }, 'Comparing needs at least two commits.'));

    const indexOf = (ref) => commits.findIndex((c) => ref && c.hash.startsWith(ref));
    const previous = state.chosen.compare;
    let base = previous ? indexOf(previous.commit) : 1;
    let target = previous ? indexOf(previous.compare) : 0;
    if (base < 0) base = 1;
    if (target < 0) target = 0;

    const summary = h('div', { class: 'compare-summary', 'aria-live': 'polite' });
    const note = h('p', { class: 'dialog-note', id: 'compareNote' });
    const go = h('button', { type: 'button', class: 'pri-btn' }, 'Compare');
    const swap = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Swap base and target' }, icon('swap'));

    const ordered = () => (base >= target ? [base, target] : [target, base]);
    const paint = () => {
        const [older, newer] = ordered();
        clear(summary);
        if (base === target) {
            summary.append(h('span', {}, 'Pick two different commits.'));
            go.disabled = true;
            note.textContent = '';
        } else {
            summary.append(h('span', {}, 'Base (older)'), h('code', {}, commits[older].hash.slice(0, 7)), h('span', { 'aria-hidden': 'true' }, '\u2192'),
                h('span', {}, 'Target (newer)'), h('code', {}, commits[newer].hash.slice(0, 7)));
            go.disabled = false;
            note.textContent = base < target ? 'Your base is newer than your target. DiffStudy always compares the older commit to the newer one; use swap to line the columns up.' : '';
        }
        for (const radio of $$('input[name="cmpBase"]', picker())) radio.checked = Number(radio.value) === base;
        for (const radio of $$('input[name="cmpTarget"]', picker())) radio.checked = Number(radio.value) === target;
    };

    const rows = h('ul', { class: 'commit-list', role: 'list' }, commits.map((commit, index) => h('li', { class: 'commit-row' },
        h('input', { type: 'radio', name: 'cmpBase', value: String(index), 'aria-label': `Base: ${commit.hash.slice(0, 7)} ${subjectOf(commit)}`, onchange: () => { base = index; paint(); } }),
        h('input', { type: 'radio', name: 'cmpTarget', value: String(index), 'aria-label': `Target: ${commit.hash.slice(0, 7)} ${subjectOf(commit)}`, onchange: () => { target = index; paint(); } }),
        h('div', { class: 'commit' },
            h('span', { class: 'sha' }, commit.hash.slice(0, 7)),
            h('span', { class: 'subject' }, subjectOf(commit)),
            h('span', { class: 'meta' }, commitMeta(commit))))));

    swap.addEventListener('click', () => {
        [base, target] = [target, base];
        paint();
    });
    go.addEventListener('click', () => {
        const [older, newer] = ordered();
        const chosen = { kind: 'commit', commit: commits[older].hash, compare: commits[newer].hash };
        picker().hidePopover();
        state.chosen.compare = chosen;
        state.view = 'compare';
        paintTabs();
        actions.setTarget(chosen);
    });

    pickerShell('Compare two commits',
        [h('div', { class: 'compare-head', 'aria-hidden': 'true' }, h('span', {}, 'Base'), h('span', {}, 'Target'), h('span', {}, 'Commit, newest first')), rows],
        [summary, swap, go, note]);
    paint();
    $('input[name="cmpBase"]:checked', picker())?.focus();
}

async function loadBranches() {
    const res = await apiGet('/branches');
    if (res.success) branchData = res.data;
    return res;
}

function branchOptions(selected) {
    const groups = [['local', 'Local'], ['remote', 'Remote']];
    return groups.map(([kind, label]) => {
        const items = branchData.branches.filter((b) => b.kind === kind);
        if (!items.length) return null;
        return h('optgroup', { label }, items.map((b) => h('option', { value: b.name, selected: b.name === selected }, b.current ? `${b.name} (current)` : b.name)));
    });
}

async function branchPicker() {
    pickerShell('Compare branches', loadingBody('Loading branches…'));
    const res = await loadBranches();
    if (!res.success) return pickerShell('Compare branches', errorBody(res));
    const names = branchData.branches.map((b) => b.name);
    if (!names.length) return pickerShell('Compare branches', h('p', { class: 'picker-msg' }, 'No branches found.'));

    const previous = state.chosen.branch;
    const current = branchData.currentBranch;
    const defaultBase = ['main', 'master', 'origin/main', 'origin/master', 'develop'].find((n) => names.includes(n) && n !== current) || names.find((n) => n !== current) || names[0];
    const baseSel = h('select', { id: 'branchBase' }, branchOptions(previous?.base || defaultBase));
    const headSel = h('select', { id: 'branchHead' }, branchOptions(previous?.head && previous.head !== 'HEAD' ? previous.head : current || names[0]));
    const swap = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Swap base and head' }, icon('swap'));
    swap.addEventListener('click', () => {
        const b = baseSel.value;
        baseSel.value = headSel.value;
        headSel.value = b;
        paint();
    });
    const direct = previous?.direct || false;
    const mode = h('fieldset', { class: 'mode-pick' },
        h('legend', {}, 'What to show'),
        h('label', {}, h('input', { type: 'radio', name: 'branchMode', value: 'merge', checked: !direct }),
            h('span', {}, h('b', {}, 'What head added since it split from base'), h('small', {}, 'Like a pull request. Changes made on base after the split stay out. ', h('code', { class: 'mode-code' }, '')))),
        h('label', {}, h('input', { type: 'radio', name: 'branchMode', value: 'direct', checked: direct }),
            h('span', {}, h('b', {}, 'Every difference between the two tips'), h('small', {}, 'Includes changes made on base since the split, shown in reverse. ', h('code', { class: 'mode-code' }, '')))),
    );
    const go = h('button', { type: 'button', class: 'pri-btn' }, 'Compare');
    const paint = () => {
        const codes = $$('.mode-code', mode);
        codes[0].textContent = `${baseSel.value}...${headSel.value}`;
        codes[1].textContent = `${baseSel.value}..${headSel.value}`;
        go.disabled = baseSel.value === headSel.value;
    };
    baseSel.addEventListener('change', paint);
    headSel.addEventListener('change', paint);
    go.addEventListener('click', () => {
        const chosen = { kind: 'branch', base: baseSel.value, head: headSel.value, direct: $('input[name="branchMode"]:checked', mode).value === 'direct' };
        picker().hidePopover();
        state.chosen.branch = chosen;
        state.view = 'branch';
        paintTabs();
        actions.setTarget(chosen);
    });

    const form = h('div', { class: 'branch-form' },
        h('div', { class: 'branch-pair' },
            h('label', { class: 'field' }, 'Base', baseSel),
            swap,
            h('label', { class: 'field' }, 'Head', headSel)),
        mode,
        h('div', { class: 'field-row' }, h('span', { class: 'dialog-note' }, 'Read-only: nothing in your working tree changes.'), h('span', { class: 'band-gap' }), go));

    const checkoutSel = h('select', { id: 'checkoutBranch', 'aria-label': 'Branch to check out' }, branchOptions(current));
    const checkoutBtn = h('button', { type: 'button', class: 'danger-btn' }, 'Check out\u2026');
    checkoutBtn.addEventListener('click', () => void previewSwitch(checkoutSel.value, checkoutBtn));
    const danger = h('section', { class: 'danger-zone', 'aria-labelledby': 'dangerTitle' },
        h('h3', { id: 'dangerTitle' }, 'Check out a branch'),
        h('p', {}, `Changes your working tree (now on ${current || 'a detached HEAD'}). Uncommitted work is stashed first. You see exactly what will happen before anything runs.`),
        h('div', { class: 'field-row' }, checkoutSel, checkoutBtn));

    pickerShell('Compare branches', [form, danger]);
    paint();
    baseSel.focus();
}

async function previewSwitch(branch, button) {
    button.disabled = true;
    const res = await apiPost('/branches/switch', { branch });
    button.disabled = false;
    const body = $('#confirmBody');
    clear(body);
    const preview = res.preview;
    if (res.success || (res.code !== 'confirm-required' && !preview)) {
        body.append(h('div', { class: 'error-line', role: 'alert' }, icon('alert'),
            h('div', {}, h('p', {}, res.error || 'Could not preview the switch.'), res.hint ? h('p', { class: 'hint' }, res.hint) : null)),
        h('div', { class: 'dialog-actions' }, h('button', { type: 'button', class: 'sec-btn', 'data-close': '' }, 'Close')));
        $('#confirmTitle').textContent = 'Check out branch';
        picker().hidePopover();
        showDialog($('#confirmDialog'));
        return;
    }
    showSwitchPreview(branch, preview);
}

/**
 * The confirm button agrees to exactly this preview (its token). If the branch
 * or the uncommitted changes moved since, the server refuses and sends the new
 * preview, which replaces this one with a note saying what happened.
 */
function showSwitchPreview(branch, preview, changedNote = null) {
    const body = $('#confirmBody');
    clear(body);
    const already = preview.branch === preview.currentBranch;
    $('#confirmTitle').textContent = already ? `Already on ${preview.branch}` : `Check out ${preview.branch}?`;
    if (changedNote) {
        body.append(h('div', { class: 'error-line', role: 'alert' }, icon('alert'),
            h('div', {}, h('p', {}, changedNote), h('p', { class: 'hint' }, 'Here is what the switch would do now.'))));
    }
    body.append(h('p', {}, preview.message));
    const steps = [];
    if (preview.willFetch) steps.push(`Fetch ${branch} from its remote and create a local branch.`);
    if (preview.wouldStash) steps.push(`Stash ${plural(preview.changedFiles, 'changed file')}. Get them back later with git stash pop.`);
    else if (preview.changedFiles && !already) steps.push(`${plural(preview.changedFiles, 'changed file')} stay as they are.`);
    if (!already) steps.push(`Switch from ${preview.currentBranch || 'a detached HEAD'} to ${preview.branch}.`);
    if (steps.length) body.append(h('ul', { class: 'preview-list' }, steps.map((s) => h('li', {}, s))));
    const actionsRow = h('div', { class: 'dialog-actions' }, h('button', { type: 'button', class: 'sec-btn', 'data-close': '' }, already ? 'Close' : 'Cancel'));
    if (!already) {
        const confirm = h('button', { type: 'button', class: 'danger-btn is-solid' }, `Check out ${preview.branch}`);
        confirm.addEventListener('click', async () => {
            confirm.disabled = true;
            confirm.replaceChildren(spinner(), ' Switching…');
            const done = await apiPost('/branches/switch', { branch, confirm: true, expect: preview.token });
            if (!done.success && done.code === 'preview-changed' && done.preview) {
                showSwitchPreview(branch, done.preview, done.error);
                return;
            }
            if (!done.success) {
                confirm.remove();
                actionsRow.before(h('div', { class: 'error-line', role: 'alert' }, icon('alert'),
                    h('div', {}, h('p', {}, done.error || 'The switch failed.'), done.hint ? h('p', { class: 'hint' }, done.hint) : null)));
                return;
            }
            $('#confirmDialog').close();
            commits = null;
            branchData = null;
            announce(`Now on ${done.data.currentBranch}.`);
            await actions.branchSwitched(done.data);
        });
        actionsRow.append(confirm);
    }
    body.append(actionsRow);
    picker().hidePopover();
    showDialog($('#confirmDialog'), { focus: '[data-close]' });
    // Re-rendered inside an open dialog: the pressed button is gone, so focus moves to Cancel.
    if (changedNote) $('[data-close]', body)?.focus();
}

export function invalidateHistory() {
    commits = null;
    branchData = null;
}

export function initTargets() {
    wireTabs();
    window.addEventListener('resize', () => {
        if (picker().matches(':popover-open')) placePicker();
    });
}
