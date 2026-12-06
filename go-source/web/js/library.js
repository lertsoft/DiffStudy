// The Library drawer and the result viewer. A saved result is referred to by
// its file name on every surface (CLI, MCP, Web): list numbers shift as
// results are saved and filtered, names do not.

import { $, h, clear, relTime, announce, copyText, flashCopied, resetCopyFlash, emitEvent } from './dom.js';
import { apiGet, apiText } from './api.js';
import { renderMarkdown } from './markdown.js';
import { state } from './state.js';
import { showDialog } from './shell.js';

let entries = [];
let viewerSeq = 0;
let refreshSeq = 0;
let viewerCopyContent = '';

function entryTime(entry) {
    const time = new Date(entry.modifiedAt || 0).getTime();
    return Number.isFinite(time) ? time : 0;
}

export async function refreshLibrary() {
    const seq = ++refreshSeq;
    const demo = state.demo;
    const res = await apiGet('/artifacts', { limit: 0 });
    if (seq !== refreshSeq || demo !== state.demo) return entries;
    entries = res.success && Array.isArray(res.data) ? res.data : [];
    entries.sort((a, b) => entryTime(b) - entryTime(a) || b.name.localeCompare(a.name));
    state.artifacts = entries;
    $('#libraryCount').textContent = entries.length ? String(entries.length) : '';
    $('#libraryBtn').setAttribute('aria-label', `Library, ${entries.length} saved result${entries.length === 1 ? '' : 's'}`);
    if ($('#libraryDrawer').open) renderLibrary();
    return entries;
}

function fillFilters() {
    const skill = $('#libSkill');
    const project = $('#libProject');
    const keepSkill = skill.value;
    const keepProject = project.value;
    const labels = new Map();
    const projects = new Set();
    for (const entry of entries) {
        labels.set(entry.skillId || entry.kind, entry.label || entry.kind);
        if (entry.project) projects.add(entry.project);
    }
    skill.replaceChildren(h('option', { value: '' }, 'All kinds'),
        ...[...labels].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => h('option', { value }, label)));
    project.replaceChildren(h('option', { value: '' }, 'All projects'),
        ...[...projects].sort().map((name) => h('option', { value: name }, name)));
    if ([...skill.options].some((o) => o.value === keepSkill)) skill.value = keepSkill;
    if ([...project.options].some((o) => o.value === keepProject)) project.value = keepProject;
}

function renderLibrary() {
    fillFilters();
    const body = $('#libraryBody');
    clear(body);
    const skill = $('#libSkill').value;
    const project = $('#libProject').value;
    const shown = entries.filter((entry) => (!skill || (entry.skillId || entry.kind) === skill) && (!project || entry.project === project));

    if (!entries.length) {
        body.append(h('div', { class: 'lib-empty' },
            h('p', {}, 'Nothing saved yet.'),
            h('p', {}, 'Study guides and visual diagrams land here as soon as they are built, from this page, the terminal, or your AI app through MCP.')));
        return;
    }
    if (!shown.length) {
        body.append(h('div', { class: 'lib-empty' }, h('p', {}, 'No saved results match these filters.')));
        return;
    }
    body.append(h('ol', { class: 'lib-list' }, shown.map((entry) => {
        const sub = [entry.project, entry.scope, entry.focus ? `focus: ${entry.focus}` : null, entry.source === 'agent' ? 'built by your AI app' : null]
            .filter(Boolean).join(' · ');
        return h('li', {}, h('button', {
            type: 'button',
            class: 'lib-item',
            onclick: () => openArtifact(entry),
        },
        h('span', { class: 'ds-num' }, entry.format === 'markdown' ? 'MD' : 'HTML'),
        h('b', {}, entry.label || entry.kind),
        h('span', { class: 'lib-when' }, relTime(entry.modifiedAt)),
        h('span', { class: 'lib-sub', title: entry.name }, sub || entry.name)));
    })));
}

export async function openLibrary() {
    const drawer = $('#libraryDrawer');
    if (!drawer.open) {
        renderLibrary();
        showDialog(drawer);
        setHash('library');
        emitEvent('library-open');
    }
    await refreshLibrary();
}

export function openLatest() {
    if (!entries.length) {
        announce('Nothing saved yet.');
        void openLibrary();
        return;
    }
    openArtifact(entries[0]);
}

/** Accepts a list entry or an `Artifact` from a model response. */
export function openArtifact(artifact) {
    if (!artifact) return;
    const dialog = $('#viewerDialog');
    const entry = entries.find((e) => e.name === artifact.name) || artifact;
    const url = artifact.url || `/artifacts/${encodeURIComponent(artifact.name)}`;
    const isMarkdown = entry.format === 'markdown' || /\.md$/i.test(entry.name);

    $('#viewerTitle').textContent = entry.label || 'Saved result';
    $('#viewerMeta').textContent = entry.name || '';
    const tab = $('#viewerOpenTab');
    tab.href = url;
    const dl = $('#viewerDownload');
    dl.href = url;
    dl.setAttribute('download', entry.name || 'result.html');

    const seq = ++viewerSeq;
    viewerCopyContent = '';
    const copyBtn = $('#viewerCopy');
    resetCopyFlash(copyBtn);
    copyBtn.hidden = !isMarkdown;
    copyBtn.disabled = true;

    const body = $('#viewerBody');
    clear(body);
    if (isMarkdown) {
        const host = h('div', { class: 'viewer-md' }, h('p', { class: 'dialog-note' }, 'Loading…'));
        body.append(host);
        void apiText(url.split('?')[0]).then((res) => {
            if (seq !== viewerSeq) return;
            clear(host);
            if (res.success) {
                viewerCopyContent = res.data;
                copyBtn.disabled = !String(res.data || '').trim();
                host.append(renderMarkdown(res.data, { headingBase: 2 }));
            } else {
                host.append(h('p', {}, res.error || 'Could not load this result.'));
            }
        });
    } else {
        body.append(h('iframe', {
            src: url,
            title: entry.label || 'Saved result',
            sandbox: 'allow-scripts',
            referrerpolicy: 'no-referrer',
        }));
    }
    const library = $('#libraryDrawer');
    if (library.open) library.close();
    if (!dialog.open) showDialog(dialog);
    setHash(`result=${encodeURIComponent(entry.name)}`);
    emitEvent('viewer-open', { name: entry.name, skillId: entry.skillId || null });
}

function setHash(value) {
    const next = value ? `#${value}` : ' ';
    if (location.hash !== next) history.replaceState(history.state, '', value ? next : location.pathname + location.search);
}

export function hashTarget() {
    const hash = location.hash.slice(1);
    if (hash === 'library') return { library: true };
    if (hash.startsWith('result=')) return { result: decodeURIComponent(hash.slice(7)) };
    return null;
}

export function initLibrary() {
    $('#libSkill').addEventListener('change', renderLibrary);
    $('#libProject').addEventListener('change', renderLibrary);
    $('#viewerCopy').addEventListener('click', async () => {
        if (!viewerCopyContent) return;
        const btn = $('#viewerCopy');
        if (await copyText(viewerCopyContent)) {
            flashCopied(btn);
            announce('Saved result copied.');
        } else {
            announce('Could not copy to clipboard.');
        }
    });
    for (const id of ['#libraryDrawer', '#viewerDialog']) {
        $(id).addEventListener('close', () => {
            if (/^#(library|result=)/.test(location.hash)) setHash('');
            if (id === '#viewerDialog') {
                viewerSeq++;
                viewerCopyContent = '';
                resetCopyFlash($('#viewerCopy'));
                clear($('#viewerBody'));
            }
        });
    }
}
