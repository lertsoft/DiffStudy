// The Study panel: Understand and Check, the results thread, suggestions and
// the ask box. Every model endpoint can answer `llmAvailable: false`; those
// answers all go through renderUnavailable and are never shown as a result.

import { $, $$, h, clear, icon, spinner, announce, copyText, confirmOn, flashCopied, createCopyButton, download, plural, emitEvent } from './dom.js';
import { apiGet, apiPost, apiStream, apiText, targetParams } from './api.js';
import { renderMarkdown } from './markdown.js';
import { state, actions, currentStation, hasDiff } from './state.js';
import { findingsByFile, routeIdentity, targetKey } from './route.js';
import { stationLabel } from './rail.js';

const CHECK_SKILLS = new Set(['security-audit', 'audit-state-machines']);
const SKILL_GOAL = {
    'explain-diff': 'u',
    'visualize-diff': 'u',
    'socratic-tutor': 'u',
    'security-audit': 'c',
    'audit-state-machines': 'c',
};
const SKILL_LABEL = {
    'explain-diff': 'Study guide',
    'visualize-diff': 'Visual diagram',
    'socratic-tutor': 'Quiz me',
    'security-audit': 'Security check',
    'audit-state-machines': 'State & workflow check',
};
const PROJECT_BRIEFS = [
    ['explain-diff', 'Study guide', 'A guided walkthrough of the codebase'],
    ['visualize-diff', 'Visual diagram', 'The main flow, drawn with real files and scenarios'],
    ['socratic-tutor', 'Quiz me', 'Questions until you know the project'],
    ['security-audit', 'Security check', 'Trust boundaries and risky code'],
    ['audit-state-machines', 'State & workflow check', 'States, transitions and races'],
];
// v2: every saved message carries the diff it answered (diffId).
const THREAD_KEY = 'diffstudy.thread.v2:';
const MAX_SAVED_MESSAGES = 40;

let messages = [];
// Message ids are unique for the whole page, never reset per thread, so a late
// answer can never land on another thread's message with the same number.
let seq = 0;
const elements = new Map();
let busy = 0;
// Bumped whenever the thread on screen is swapped for another one. A request
// remembers the generation, thread and diff it started from (see `origins`).
let generation = 0;
const origins = new WeakMap();
// Runs in flight on this thread, by key, with the busy label to show.
const running = new Map();

// ---------- Helpers ----------

function params(extra = {}) {
    return { ...targetParams(state.target), ...extra };
}

function theme() {
    const forced = document.documentElement.dataset.theme;
    if (forced === 'dark' || forced === 'light') return forced;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function threadKey() {
    return THREAD_KEY + targetKey(state.repo, state.target, state.demo);
}

/** The diff on screen; local changes get a new id whenever a file changes. */
function currentDiffId() {
    return state.target?.kind === 'project' ? 'project' : routeIdentity(state.route);
}

export function isSavedMessage(message) {
    return Boolean(message?.kind && message.kind !== 'loading' && !(message.kind === 'check' && message.pending));
}

function writeThread(key, list, quiz) {
    try {
        const keep = list.filter(isSavedMessage).slice(-MAX_SAVED_MESSAGES);
        sessionStorage.setItem(key, JSON.stringify({ messages: keep, quiz }));
    } catch {
        // Session storage is optional.
    }
}

function saveThread() {
    if (!state.demoTutorial) writeThread(threadKey(), messages, state.quiz);
}

function loadThread(key = threadKey()) {
    try {
        const raw = JSON.parse(sessionStorage.getItem(key) || 'null');
        if (raw && Array.isArray(raw.messages)) {
            return { messages: raw.messages.filter(isSavedMessage), quiz: raw.quiz || null };
        }
    } catch {
        // Ignore unreadable state.
    }
    return { messages: [], quiz: null };
}

/** True while the thread a message was posted to is still the one on screen. */
function isCurrent(message) {
    const origin = origins.get(message);
    return !origin || (origin.generation === generation && origin.key === threadKey());
}

/** A message answered an earlier version of the diff on screen. */
function isOutdated(message) {
    return Boolean(message.diffId) && message.diffId !== currentDiffId();
}

/**
 * An answer that arrived after its thread was swapped out. It goes to the
 * thread it was asked in: on screen when that thread is back, otherwise into
 * its saved copy for when the user returns. It never touches this thread.
 */
function keepLate(origin, next, quiz) {
    if (origin.key === THREAD_KEY + 'demo') return;
    if (origin.key === threadKey() && next.diffId === currentDiffId()) {
        messages = messages.filter((m) => m.id !== next.id);
        messages.push(next);
        origins.set(next, { generation, key: origin.key });
        const li = renderMessage(next);
        const old = elements.get(next.id);
        elements.set(next.id, li);
        if (old) old.replaceWith(li);
        else $('#thread').append(li);
        if (quiz !== undefined) {
            state.quiz = quiz;
            paintQuiz();
        }
        saveThread();
        return;
    }
    const saved = loadThread(origin.key);
    const list = saved.messages.filter((m) => m.id !== next.id);
    list.push(next);
    writeThread(origin.key, list, quiz !== undefined ? quiz : saved.quiz);
}

function stationByRef(ref) {
    const match = String(ref).trim().match(/^(.+?)(?::(\d+)(?:[-–]\d+)?)?$/);
    if (!match) return null;
    const path = match[1].replace(/^\.\//, '');
    const stations = state.route.stations;
    let station = stations.find((s) => s.path === path);
    if (!station && !path.includes('/')) {
        const same = stations.filter((s) => s.base === path);
        if (same.length === 1) station = same[0];
    }
    if (!station && path.includes('/')) station = stations.find((s) => s.path.endsWith(`/${path}`));
    return station ? { station, line: match[2] ? Number(match[2]) : null } : null;
}

/** Inline code that names a file on the route becomes a jump to that station. */
export function linkCode(value) {
    if (!/[\w-]\.[\w]+(?::\d+)?/.test(value) || value.length > 200 || /\s/.test(value)) return null;
    const hit = stationByRef(value);
    if (!hit) return null;
    return h('button', {
        type: 'button',
        class: 'code-link',
        title: `Go to station ${stationLabel(hit.station)}${hit.line ? `, line ${hit.line}` : ''}`,
        onclick: () => actions.jumpTo(hit.station.path, hit.line),
    }, value);
}

function md(text) {
    return renderMarkdown(text, { linkCode });
}

function bullet(goal) {
    if (goal === 'u') return h('span', { class: 'goal-bul u', 'aria-hidden': 'true' }, 'U');
    if (goal === 'c') return h('span', { class: 'goal-bul c', 'aria-hidden': 'true' }, 'C');
    return h('span', { class: 'who-plain', 'aria-hidden': 'true' });
}

function errorBlock(error, hint) {
    return h('div', { class: 'error-line', role: 'alert' },
        icon('alert'),
        h('div', {}, h('p', {}, error || 'Something went wrong.'), hint ? h('p', { class: 'hint' }, hint) : null));
}

function goalButtons() {
    return [$('#btnUnderstand'), $('#btnCheck')];
}

// ---------- The one no-provider card ----------

/**
 * @param data `{ notice, matched?, brief?, plan? }` from any model endpoint, or `{ notice }` from /status.
 * @param options.briefSkill fetch this brief on demand when the response carried none.
 */
export function renderUnavailable(data, options = {}) {
    const notice = data.notice || {};
    const card = h('div', { class: 'note' });
    card.append(h('h3', {}, notice.title || 'No AI provider is set up yet.'));
    const matched = data.matched || notice.matched;
    if (matched) card.append(h('p', { class: 'note-line' }, matched.endsWith('.') ? matched : `${matched}.`));
    if (notice.reason) card.append(h('p', { class: 'note-line' }, notice.reason));
    if (data.plan) {
        const run = (data.plan.run || []).map((id) => (id === 'review' ? 'Code review' : SKILL_LABEL[id] || id));
        if (run.length) card.append(h('p', { class: 'note-line' }, `Check would run ${joinWords(run)}.`));
    }
    if (notice.foundLine) card.append(h('p', { class: 'note-muted' }, notice.foundLine));
    if (notice.fix) {
        const command = notice.fixCommand || 'diffstudy config';
        const index = notice.fix.indexOf(command);
        card.append(index >= 0
            ? h('p', {}, notice.fix.slice(0, index), h('code', {}, command), notice.fix.slice(index + command.length))
            : h('p', {}, notice.fix));
    }

    const actionsRow = h('div', { class: 'note-actions' });
    const brief = data.brief;
    const canBrief = brief || options.briefSkill;
    if (canBrief) {
        const copyBtn = h('button', { type: 'button', class: 'pri-btn' }, h('span', { class: 'btn-label' }, 'Copy brief for your AI app'));
        copyBtn.addEventListener('click', async () => {
            let text = brief?.text;
            if (!text) {
                copyBtn.disabled = true;
                const res = await apiPost('/brief', params({ skill: options.briefSkill }));
                copyBtn.disabled = false;
                if (!res.success) {
                    card.append(errorBlock(res.error, res.hint));
                    return;
                }
                text = res.data.text;
                if (!card.querySelector('.note-cli')) card.append(cliLine(res.data.command));
            }
            if (await copyText(text)) {
                confirmOn(copyBtn, 'Brief copied');
                announce('Brief copied. Paste it into your AI app.');
            }
        });
        actionsRow.append(copyBtn);
    }
    if (!state.demo) {
        actionsRow.append(h('button', { type: 'button', class: 'sec-btn', onclick: () => actions.startDemo() }, 'Try the demo'));
    }
    card.append(actionsRow);
    if (brief?.command) card.append(cliLine(brief.command));
    return card;
}

function cliLine(command) {
    const copy = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Copy command', title: 'Copy command' }, icon('copy'));
    copy.addEventListener('click', async () => {
        if (await copyText(command)) {
            flashCopied(copy);
            announce('Command copied.');
        }
    });
    return h('div', { class: 'note-cli' }, h('span', {}, 'Or in a terminal'), h('code', { title: command }, command), copy);
}

function joinWords(list) {
    if (list.length <= 1) return list[0] || '';
    return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

// ---------- Thread rendering ----------

export function renderMessage(message) {
    const li = h('li', { class: `msg msg-${message.kind}`, dataset: { id: String(message.id) } });
    switch (message.kind) {
        case 'user':
            li.append(
                h('div', { class: 'msg-head' }, h('span', { class: 'who-you', 'aria-hidden': 'true' }, 'You'), h('span', { class: 'visually-hidden' }, 'You asked')),
                h('p', { class: 'msg-text' }, message.text));
            break;
        case 'loading':
            li.append(
                h('div', { class: 'msg-head' }, bullet(message.goal), message.title),
                h('p', { class: 'msg-loading' }, spinner(), message.text || 'Working…'));
            li.setAttribute('aria-busy', 'true');
            break;
        case 'unavailable':
            li.append(h('div', { class: 'msg-head' }, bullet(message.goal), message.title), renderUnavailable(message.data));
            break;
        case 'error':
            li.append(h('div', { class: 'msg-head' }, bullet(message.goal), message.title), errorBlock(message.error, message.hint));
            break;
        case 'brief':
            li.append(h('div', { class: 'msg-head' }, bullet(message.goal), message.title), renderBrief(message.brief));
            break;
        case 'check':
            renderCheck(li, message);
            break;
        default:
            renderAnswer(li, message);
    }
    return li;
}

function renderAnswer(li, message) {
    const title = message.title || 'Answer';
    const head = h('div', { class: 'msg-head' }, bullet(message.goal), h('span', { class: 'msg-title' }, title));
    if (message.content && !message.html && String(message.content).trim()) {
        head.append(createCopyButton(message.content, {
            ariaLabel: `Copy ${title}`,
            announced: `${title} copied.`,
        }));
    }
    li.append(head);
    if (message.route && message.route.matched) {
        li.append(h('p', { class: 'msg-route' }, `Answered with ${message.route.label} (matched \u201c${message.route.matched}\u201d)`));
    } else if (message.route && message.route.label && message.routeExplicit) {
        li.append(h('p', { class: 'msg-route' }, `Answered with ${message.route.label}`));
    }
    if (message.provenance && isOutdated(message)) li.append(outdatedNote());
    // A Markdown result reads here and is also kept in the Library; an HTML page only opens there.
    if (message.content && !message.html) li.append(md(message.content));
    if (message.artifact) {
        li.append(artifactCard(message.artifact, message.title));
    } else if (message.html) {
        li.append(h('p', {}, 'This result is HTML but was not saved to the Library.'));
    }
    if (message.followUps && message.followUps.length) {
        li.append(h('div', { class: 'chips', role: 'group', 'aria-label': 'Go deeper' },
            h('span', { class: 'chips-label' }, 'Go deeper'),
            message.followUps.map((f) => h('button', {
                type: 'button',
                class: 'chip',
                title: f.summary || '',
                onclick: () => runSkill(f.id, f.label),
            }, h('span', { class: 'chip-bul', 'aria-hidden': 'true' }), f.label))));
    }
    if (message.provenance?.text) li.append(h('p', { class: 'msg-meta' }, message.provenance.text));
}

function artifactCard(artifact, title) {
    return h('div', { class: 'artifact-card' },
        h('div', { class: 'art-text' },
            h('b', {}, `${artifact.label || title} saved to the Library`),
            h('small', { title: artifact.name }, artifact.name)),
        h('button', { type: 'button', class: 'sec-btn', onclick: () => actions.openArtifact(artifact) }, 'Open'));
}

function outdatedNote() {
    return h('p', { class: 'msg-route' }, 'For an earlier version of these changes. Run it again for the diff on screen.');
}

function renderBrief(brief) {
    const card = h('div', { class: 'note' },
        h('h3', {}, brief.title ? `Brief: ${brief.title}` : 'Brief'),
        h('p', {}, 'Paste it into your AI app (Claude Code, Codex, Cursor…). Its model builds the result; DiffStudy runs no model for this.'));
    const copyBtn = h('button', { type: 'button', class: 'pri-btn' }, h('span', { class: 'btn-label' }, 'Copy brief for your AI app'));
    copyBtn.addEventListener('click', async () => {
        if (await copyText(brief.text)) {
            confirmOn(copyBtn, 'Brief copied');
            announce('Brief copied.');
        }
    });
    card.append(h('div', { class: 'note-actions' }, copyBtn));
    if (brief.command) card.append(cliLine(brief.command));
    if (brief.omittedFiles && brief.omittedFiles.length) {
        card.append(h('p', { class: 'note-muted' }, `${plural(brief.omittedFiles.length, 'file')} left out to keep the brief short; it says how to read them.`));
    }
    return card;
}

function rowState(row) {
    if (row.state === 'pending') return [h('span', { class: 'row-state' }, spinner(), 'Running')];
    if (row.state === 'error') return [h('span', { class: 'row-state' }, 'Failed')];
    if (row.state === 'skipped') return [h('span', { class: 'row-state' }, 'Not needed')];
    return [h('span', { class: 'row-state' }, row.cached ? 'Done · cached' : 'Done')];
}

/** Format a completed Check message as Markdown suitable for copying. */
export function formatCheckCopyText(message) {
    const parts = [];
    if (message.verdict && String(message.verdict).trim()) {
        parts.push(`**Verdict:** ${String(message.verdict).trim()}`);
    }
    for (const row of message.rows || []) {
        if ((row.state === 'done' || row.state === 'error') && row.content && String(row.content).trim()) {
            parts.push(`## ${row.label}\n\n${String(row.content).trim()}`);
        }
    }
    if (message.skipped && message.skipped.length) {
        parts.push(`---\nSkipped: ${message.skipped.map((s) => `${s.label} (${s.reason})`).join('; ')}.`);
    }
    return parts.join('\n\n');
}

function renderCheckRow(row) {
    const dotClass = row.state === 'pending' || row.state === 'skipped' ? ' is-pending' : row.state === 'error' ? ' is-error' : '';
    const li = h('li', { class: 'check-row', dataset: { row: row.id } });
    const summaryInner = [h('span', { class: `row-dot${dotClass}`, 'aria-hidden': 'true' }), h('span', {}, row.label), ...rowState(row)];
    if (row.state === 'done' || row.state === 'error') {
        const details = h('details', {}, h('summary', {}, summaryInner));
        const body = h('div', { class: 'row-body' });
        // A failed part carries its error text in `content` ("Failed: …").
        if (row.state === 'error') body.append(errorBlock(row.content || 'This part of the check failed.', 'Run the check again to retry it.'));
        else if (row.content && String(row.content).trim()) {
            body.append(
                h('div', { class: 'row-actions' }, createCopyButton(row.content, {
                    ariaLabel: `Copy ${row.label}`,
                    announced: `${row.label} copied.`,
                })),
                md(row.content),
            );
        }
        details.append(body);
        if (row.open) details.open = true;
        li.append(details);
    } else {
        li.append(h('div', { class: 'row-static' }, summaryInner));
    }
    return li;
}

function renderCheck(li, message) {
    const title = message.title || 'Check';
    const head = h('div', { class: 'msg-head' }, bullet('c'), h('span', { class: 'msg-title' }, title));
    if (!message.pending) {
        const report = formatCheckCopyText(message);
        if (report) {
            head.append(createCopyButton(report, {
                ariaLabel: `Copy ${title} report`,
                announced: `${title} report copied.`,
            }));
        }
    }
    li.append(head);
    if (message.route && message.route.matched) {
        li.append(h('p', { class: 'msg-route' }, `Answered with Check (matched \u201c${message.route.matched}\u201d)`));
    }
    const outdated = !message.pending && isOutdated(message);
    if (outdated) li.append(outdatedNote());
    const level = message.verdictLevel ? ` is-${message.verdictLevel}` : '';
    const verdict = message.pending
        ? h('p', { class: 'verdict is-pending' }, pendingVerdict(message))
        : h('p', { class: `verdict${outdated ? ' is-outdated' : level}` },
            message.verdict || 'Incomplete: no part of this check gave a verdict, so it cannot call the change ready to merge. Read the sections below.');
    li.append(verdict);
    li.append(h('ul', { class: 'check-rows', 'aria-label': 'Check sections' }, message.rows.map(renderCheckRow)));
    if (message.skipped && message.skipped.length) {
        li.append(h('p', { class: 'skipped' }, `Skipped: ${message.skipped.map((s) => `${s.label} (${s.reason})`).join('; ')}.`));
    }
    if (message.artifact) li.append(artifactCard(message.artifact, 'Check'));
    if (message.provenance?.text) li.append(h('p', { class: 'msg-meta' }, message.provenance.text));
}

/** What a running Check says before its verdict: which parts it still waits for. */
function pendingVerdict(message) {
    const waiting = message.rows.filter((row) => row.state === 'pending').map((row) => row.label);
    if (!message.progress || !waiting.length) return 'Running the code review and the checks this diff calls for…';
    return `${message.progress.done} of ${plural(message.progress.total, 'part')} done. Still running: ${joinWords(waiting)}.`;
}

/** Patch a running Check in place: verdict, then each changed row. */
function updateCheck(message, previousRows) {
    const li = elements.get(message.id);
    if (!li) return;
    const fresh = renderMessage(message);
    for (const rowEl of $$('.check-row', fresh)) {
        const before = previousRows.find((r) => r.id === rowEl.dataset.row);
        const after = message.rows.find((r) => r.id === rowEl.dataset.row);
        if (!before || before.state !== after.state) rowEl.classList.add('is-updated');
    }
    li.replaceChildren(...Array.from(fresh.childNodes));
}

function paintThread() {
    const list = $('#thread');
    clear(list);
    elements.clear();
    for (const message of messages) {
        const li = renderMessage(message);
        elements.set(message.id, li);
        list.append(li);
    }
    paintSuggestionsMode();
}

function push(message) {
    message.id = ++seq;
    message.diffId = currentDiffId();
    origins.set(message, { generation, key: threadKey() });
    messages.push(message);
    const li = renderMessage(message);
    elements.set(message.id, li);
    $('#thread').append(li);
    $('#studyNotice').replaceChildren();
    paintSuggestionsMode();
    scrollToMessage(li);
    return message;
}

function replace(message, next) {
    next.id = message.id;
    next.diffId = message.diffId;
    if (!isCurrent(message)) {
        keepLate(origins.get(message), next);
        return next;
    }
    origins.set(next, origins.get(message));
    const index = messages.indexOf(message);
    if (index >= 0) messages[index] = next;
    const old = elements.get(message.id);
    const li = renderMessage(next);
    elements.set(next.id, li);
    if (old) old.replaceWith(li);
    saveThread();
    scrollToMessage(li);
    return next;
}

function scrollToMessage(li) {
    requestAnimationFrame(() => {
        const scroller = $('#studyScroll');
        const top = li.offsetTop - scroller.offsetTop - 8;
        scroller.scrollTo({ top: Math.max(0, top), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    });
}

function settle(loading, res, { title, goal, onAnswer }) {
    if (res.code === 'demo-ended') return null;
    const current = isCurrent(loading);
    if (!res.success) {
        replace(loading, { kind: 'error', title, goal, error: res.error, hint: res.hint });
        if (current) announce(`${title}: ${res.error}`);
        return null;
    }
    const data = res.data;
    if (data.llmAvailable === false) {
        replace(loading, { kind: 'unavailable', title, goal, data });
        if (current) announce('No AI provider is set up. A brief is ready to copy.');
        return null;
    }
    return onAnswer(data);
}

function runKey(key) {
    return `${generation}|${key}`;
}

/** Goal buttons show busy only for runs on the thread on screen. */
function paintBusy() {
    $('#askBtn').disabled = running.has(runKey('ask'));
    for (const button of goalButtons()) {
        const label = running.get(runKey(button.id));
        const text = button.querySelector('.btn-label');
        if (text && text.dataset.idle === undefined) text.dataset.idle = text.textContent;
        button.classList.toggle('is-busy', label !== undefined);
        if (label !== undefined) button.setAttribute('aria-busy', 'true');
        else button.removeAttribute('aria-busy');
        if (text) text.textContent = label || text.dataset.idle;
    }
}

/**
 * Run one model request per key and thread: a second click while the first
 * is still running is ignored, so the same question never runs (and bills) twice.
 */
async function withBusy(key, label, run) {
    const slot = runKey(key);
    if (running.has(slot)) {
        announce('Still working on that. The result will appear in the thread.');
        return undefined;
    }
    running.set(slot, label || '');
    busy++;
    paintBusy();
    try {
        return await run();
    } finally {
        running.delete(slot);
        busy--;
        paintBusy();
    }
}

// ---------- Actions ----------

export async function understand() {
    if (state.target?.kind === 'project') return projectBrief('explain-diff', 'Study guide');
    if (!hasDiff()) return;
    await withBusy('btnUnderstand', 'Understanding…', async () => {
        const loading = push({ kind: 'loading', title: 'Understand', goal: 'u', text: 'Explaining the change…' });
        const res = await apiPost('/explain', params());
        settle(loading, res, {
            title: 'Understand',
            goal: 'u',
            onAnswer: (data) => {
                replace(loading, {
                    kind: 'answer', goal: 'u', title: 'Understand',
                    content: data.content, provenance: data.provenance, followUps: data.followUps || [],
                });
                if (isCurrent(loading)) {
                    announce('Explanation ready. Go deeper with a study guide, diagram or quiz.');
                    emitEvent('understand-done');
                }
            },
        });
    });
}

function expectedCheckRows() {
    const rows = [{ id: 'review', label: 'Code review', state: 'pending' }];
    for (const s of state.suggestions?.suggestions || []) {
        if (CHECK_SKILLS.has(s.skillId) && !rows.some((r) => r.id === s.skillId)) rows.push({ id: s.skillId, label: s.label, state: 'pending' });
    }
    return rows;
}

function rowFrom(section) {
    return {
        id: section.id,
        label: section.label,
        content: section.content,
        cached: section.cached,
        error: Boolean(section.error),
        verdict: section.verdict,
        state: section.error ? 'error' : 'done',
    };
}

function checkMessageFrom(data, base = {}) {
    const rows = (data.sections || []).map(rowFrom);
    return {
        kind: 'check',
        title: base.title || 'Check',
        route: base.route,
        pending: false,
        verdict: data.verdict,
        verdictLevel: data.verdictLevel || null,
        artifact: data.artifact || base.artifact,
        rows,
        skipped: data.plan?.skipped || [],
        provenance: data.provenance,
    };
}

/** Findings mark the route only when they answer the diff on screen. */
function applyFindings(sections, message) {
    if (message && (!isCurrent(message) || isOutdated(message))) return;
    state.findings = findingsByFile(sections, state.route.stations);
    actions.findingsChanged();
}

/**
 * Show a running Check's progress (the `start` and `section` events of the
 * stream): the parts it will run, then each part as it finishes. Findings mark
 * the route as soon as a part names a file.
 */
function progressCheck(message, event) {
    const before = message.rows;
    if (event.event === 'start' && Array.isArray(event.parts)) {
        message.rows = event.parts.map((part) => before.find((row) => row.id === part.id && row.state !== 'pending')
            || { id: part.id, label: part.label, state: 'pending' });
        message.skipped = event.plan?.skipped || [];
    } else if (event.event === 'section' && event.section) {
        const row = rowFrom(event.section);
        message.rows = before.some((r) => r.id === row.id) ? before.map((r) => (r.id === row.id ? row : r)) : [...before, row];
        message.progress = { done: event.done, total: event.total };
    } else {
        return;
    }
    if (!isCurrent(message)) return;
    updateCheck(message, before);
    if (event.event === 'section') {
        announce(`${event.section.label} ${event.section.error ? 'failed' : 'done'}, ${event.done} of ${event.total}.`);
        applyFindings(message.rows.filter((row) => row.state === 'done'), message);
    }
}

/** Settle a running Check with the final answer, patching it in place when it is on screen. */
function finishCheck(message, done) {
    if (!isCurrent(message)) {
        replace(message, done);
        return false;
    }
    const before = message.rows;
    Object.assign(message, done, { id: message.id, progress: undefined });
    updateCheck(message, before);
    saveThread();
    return true;
}

export async function check() {
    if (!hasDiff()) return;
    const startedOn = generation;
    const demo = state.demo;
    await withBusy('btnCheck', 'Checking…', async () => {
        if (!state.suggestions && suggestionsPending) {
            await Promise.race([suggestionsPending, new Promise((resolve) => setTimeout(resolve, 1500))]);
        }
        if (startedOn !== generation || state.demo !== demo || !hasDiff()) return;
        const message = push({ kind: 'check', title: 'Check', pending: true, rows: expectedCheckRows(), skipped: [] });
        const res = await apiStream('/check', params(), (event) => progressCheck(message, event));
        if (!res.success || res.data.llmAvailable === false) {
            settle(message, res, { title: 'Check', goal: 'c', onAnswer: () => null });
            return;
        }
        if (res.data.artifact) void actions.refreshLibrary();
        if (!finishCheck(message, checkMessageFrom(res.data))) return;
        applyFindings(res.data.sections, message);
        announce(`Check finished. ${res.data.verdict || ''}`.trim());
        emitEvent('check-done', { verdict: res.data.verdict || '' });
    });
}

export async function runSkill(skillId, label = SKILL_LABEL[skillId] || 'Result') {
    if (state.target?.kind === 'project') return projectBrief(skillId, label);
    if (!hasDiff()) return;
    const goal = SKILL_GOAL[skillId] || null;
    await withBusy(`skill:${skillId}`, null, async () => {
        const loading = push({ kind: 'loading', title: label, goal, text: `Building the ${label.toLowerCase()}…` });
        const res = await apiPost('/run', params({ skill: skillId, theme: theme() }));
        await settle(loading, res, {
            title: label,
            goal,
            onAnswer: async (data) => {
                if (data.artifact) await actions.refreshLibrary();
                const next = replace(loading, {
                    kind: 'answer', goal, title: data.label || label,
                    content: data.content, html: Boolean(data.html), artifact: data.artifact, provenance: data.provenance,
                });
                if (!isCurrent(loading)) {
                    // The quiz belongs to the thread it started in.
                    if (data.quiz) keepLate(origins.get(loading), next, quizFrom(data.content, next.diffId));
                    return;
                }
                if (data.quiz) startQuiz(data.content);
                if (data.artifact && data.html) actions.openArtifact(data.artifact);
                if (CHECK_SKILLS.has(skillId)) applyFindings([{ id: skillId, label: data.label || label, content: data.content }], loading);
                announce(`${data.label || label} ready.`);
                emitEvent('skill-run', { skillId });
            },
        });
    });
}

async function projectBrief(skillId, label, focus) {
    const loading = push({ kind: 'loading', title: label, goal: SKILL_GOAL[skillId], text: 'Writing the brief…' });
    const res = await apiPost('/brief', params({ skill: skillId, theme: theme(), ...(focus ? { focus } : {}) }));
    if (!res.success) {
        replace(loading, { kind: 'error', title: label, goal: SKILL_GOAL[skillId], error: res.error, hint: res.hint });
        return;
    }
    replace(loading, { kind: 'brief', title: label, goal: SKILL_GOAL[skillId], brief: res.data });
}

function quizFrom(firstQuestion, diffId = currentDiffId()) {
    return { diffId, history: [{ role: 'assistant', content: firstQuestion }] };
}

function startQuiz(firstQuestion) {
    state.quiz = quizFrom(firstQuestion);
    paintQuiz();
    saveThread();
    emitEvent('quiz-start');
}

export function endQuiz() {
    if (!state.quiz) return;
    state.quiz = null;
    paintQuiz();
    saveThread();
    announce('Quiz ended.');
}

function paintQuiz() {
    $('#quizBanner').hidden = !state.quiz;
    updatePlaceholder();
}

const SLASH = {
    '/explain': () => understand(),
    '/check': () => check(),
    '/study': () => runSkill('explain-diff'),
    '/diagram': () => runSkill('visualize-diff'),
    '/quiz': () => runSkill('socratic-tutor'),
    '/security-check': () => runSkill('security-audit'),
    '/state-check': () => runSkill('audit-state-machines'),
    '/review': () => review(),
    '/summary': () => summary(),
    '/export': () => exportMarkdown(),
    '/library': () => actions.openLibrary(),
    '/history': () => actions.selectView('commit'),
    '/local': () => actions.selectView('local'),
    '/staged': () => actions.selectView('staged'),
    '/compare': () => actions.selectView(state.view === 'branch' ? 'branch' : 'compare'),
    '/web': () => note('/web', 'You are in the Web UI. From a terminal, `diffstudy web` opens it.'),
    '/config': () => actions.openHarnesses(),
    '/update': () => note('/update', 'Check for a newer DiffStudy in a terminal: `diffstudy update`.'),
    '/skills': () => note('/skills', SKILL_LIST),
    '/guide': () => actions.openGuide(),
    '/help': () => actions.openHelp(),
    '/clear': () => clearThread(),
    '/end': () => endQuiz(),
};

const SKILL_LIST = [
    '- **Study guide** (`/study`): a guided walkthrough with diagrams and a short quiz.',
    '- **Visual diagram** (`/diagram`): one mechanism drawn as an interactive figure.',
    '- **Quiz me** (`/quiz`): questions until you know the change.',
    '- **Security check** (`/security-check`): trust boundaries and risky code.',
    '- **State & workflow check** (`/state-check`): states, transitions and races.',
].join('\n');

function note(title, content) {
    push({ kind: 'answer', goal: null, title, content });
    saveThread();
}

export async function ask(raw) {
    const question = raw.trim();
    if (!question) return;
    if (question.startsWith('/')) {
        const command = SLASH[question.split(/\s+/)[0].toLowerCase()];
        if (command) return command();
        push({ kind: 'error', title: question, error: `Unknown command ${question.split(/\s+/)[0]}.`, hint: `Try ${Object.keys(SLASH).slice(0, 8).join(' ')} …` });
        return;
    }
    return withBusy('ask', null, () => askOnThread(question));
}

async function askOnThread(question) {
    if (state.target?.kind === 'project') {
        push({ kind: 'user', text: question });
        // The question becomes the brief's focus, so the agent answers it.
        return projectBrief('explain-diff', 'Study guide', question);
    }
    if (!hasDiff()) {
        push({ kind: 'error', title: 'Ask', error: 'There is no diff to ask about here.', hint: 'Pick Local, Staged, a commit or a branch with changes, or try the demo.' });
        return;
    }

    push({ kind: 'user', text: question });
    const quiz = state.quiz;
    const station = currentStation();
    const body = quiz
        ? { question, skill: 'quiz', history: quiz.history }
        : { question: station && !question.includes(station.base) ? `${question}\n\n(I am reading ${station.path}.)` : question, theme: theme() };
    let loading = push({ kind: 'loading', title: quiz ? 'Quiz me' : 'Answer', goal: quiz ? 'u' : null, text: quiz ? 'Checking your answer…' : 'Thinking…' });
    // A question that routes to Check streams its parts; the "Thinking…" line
    // becomes the running Check when the first event arrives.
    let liveCheck = null;
    const res = await apiStream('/ask', params(body), (event) => {
        if (event.event === 'start' && !liveCheck && isCurrent(loading)) {
            liveCheck = replace(loading, { kind: 'check', title: 'Check', route: event.route, pending: true, rows: [], skipped: [] });
            loading = liveCheck;
        }
        if (liveCheck) progressCheck(liveCheck, event);
    });

    return settle(loading, res, {
        title: quiz ? 'Quiz me' : 'Answer',
        goal: quiz ? 'u' : null,
        onAnswer: async (data) => {
            if (data.check) {
                const next = checkMessageFrom(data.check, { title: 'Check', route: data.route, artifact: data.artifact });
                next.provenance = data.provenance;
                if (data.artifact) void actions.refreshLibrary();
                if (liveCheck) finishCheck(liveCheck, next);
                else replace(loading, next);
                if (!isCurrent(loading) || isOutdated(loading)) return;
                applyFindings(data.check.sections, loading);
                emitEvent('check-done', { verdict: data.check.verdict || '' });
                emitEvent('ask-done', { question, route: data.route || null });
                return;
            }
            if (data.artifact) await actions.refreshLibrary();
            const routed = data.route && data.route.kind === 'skill' ? data.route : null;
            const goal = routed ? SKILL_GOAL[routed.skillId] : quiz ? 'u' : null;
            const next = replace(loading, {
                kind: 'answer', goal,
                title: data.label || routed?.label || (quiz ? 'Quiz me' : 'Answer'),
                route: data.route, content: data.content, html: Boolean(data.html), artifact: data.artifact, provenance: data.provenance,
            });
            if (data.quiz) {
                const nextQuiz = quiz
                    ? { ...quiz, history: [...quiz.history, { role: 'user', content: question }, { role: 'assistant', content: data.content }] }
                    : quizFrom(data.content, next.diffId);
                if (!isCurrent(loading)) {
                    keepLate(origins.get(loading), next, nextQuiz);
                    return;
                }
                state.quiz = nextQuiz;
                paintQuiz();
                saveThread();
                if (!quiz) emitEvent('quiz-start');
            }
            if (!isCurrent(loading)) return;
            if (data.artifact && data.html) actions.openArtifact(data.artifact);
            if (routed && CHECK_SKILLS.has(routed.skillId)) applyFindings([{ id: routed.skillId, label: routed.label, content: data.content }], loading);
            emitEvent('ask-done', { question, route: data.route || null });
        },
    });
}

export async function summary() {
    if (!hasDiff()) return;
    const loading = push({ kind: 'loading', title: 'Summary', goal: null, text: 'Summarizing…' });
    const res = await apiPost('/summary', params());
    settle(loading, res, {
        title: 'Summary',
        goal: null,
        onAnswer: (data) => replace(loading, { kind: 'answer', goal: null, title: 'Summary', content: data.content, provenance: data.provenance }),
    });
}

export async function review() {
    if (!hasDiff()) return;
    const loading = push({ kind: 'loading', title: 'Code review', goal: 'c', text: 'Reviewing…' });
    const res = await apiPost('/review', params());
    settle(loading, res, {
        title: 'Code review',
        goal: 'c',
        onAnswer: (data) => {
            replace(loading, { kind: 'answer', goal: 'c', title: 'Code review', content: data.content, provenance: data.provenance });
            applyFindings([{ id: 'review', label: 'Code review', content: data.content }], loading);
        },
    });
}

export async function exportMarkdown() {
    if (!hasDiff()) return;
    const slug = (state.diff.scope || 'diff').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    let text;
    if (state.demo) {
        text = demoMarkdown();
    } else {
        const res = await apiText('/diff', params({ format: 'markdown' }));
        if (!res.success) {
            push({ kind: 'error', title: 'Export Markdown', error: res.error, hint: res.hint });
            return;
        }
        text = res.data;
    }
    download(`diffstudy-${slug}.md`, text);
    announce('Markdown export downloaded.');
}

function demoMarkdown() {
    const parts = [`# ${state.fixture?.title || 'Demo PR'}`, ''];
    for (const file of state.diff.files) {
        parts.push(`## ${file.newFile} (+${file.additions} -${file.deletions})`, '', '```diff');
        for (const hunk of file.hunks) {
            parts.push(hunk.header);
            for (const line of hunk.lines) parts.push(`${line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' '}${line.content}`);
        }
        parts.push('```', '');
    }
    return parts.join('\n');
}

export async function copyBrief(skill, label) {
    if (!state.target) return;
    const res = await apiPost('/brief', params({ skill, theme: theme() }));
    if (res.code === 'demo-ended') return;
    if (!res.success) {
        push({ kind: 'error', title: `Brief: ${label}`, error: res.error, hint: res.hint });
        return;
    }
    if (await copyText(res.data.text)) announce(`Brief for ${label} copied.`);
    push({ kind: 'brief', title: label, goal: skill === 'check' ? 'c' : 'u', brief: res.data });
}

export function clearThread() {
    // Answers still on their way go back to the thread they were asked in.
    generation++;
    paintBusy();
    messages = [];
    state.quiz = null;
    paintQuiz();
    paintThread();
    saveThread();
    renderStandingNotice();
}

// ---------- Standing content: notice, project briefs, suggestions ----------

export function renderStandingNotice() {
    const host = $('#studyNotice');
    clear(host);
    if (messages.length) return;

    if (state.target?.kind === 'project') {
        host.append(h('div', { class: 'note' },
            h('h3', {}, 'Whole project: briefs for your AI app'),
            h('p', {}, 'There is no diff, so DiffStudy\u2019s own model does not run here. Pick a brief, paste it into your AI app, and its model builds the explainer from the code as it is.')));
        host.append(h('ul', { class: 'project-briefs' }, PROJECT_BRIEFS.map(([id, label, text]) => h('li', { class: 'sug' },
            h('div', { class: 'sug-top' }, h('b', {}, label), h('button', { type: 'button', class: 'small-btn', onclick: () => projectBrief(id, label) }, 'Get brief')),
            h('p', {}, text)))));
        return;
    }
    if (state.demo) {
        host.append(h('p', { class: 'dialog-note' }, 'Demo PR: answers here are prepared samples. No model runs and nothing is spent.'));
        return;
    }
    if (state.status && !state.status.llm?.available && state.status.notice && hasDiff()) {
        host.append(renderUnavailable({ notice: state.status.notice }, { briefSkill: 'explain-diff' }));
    }
}

let suggestionsPending = null;

export async function refreshSuggestions() {
    const host = $('#suggestions');
    state.suggestions = null;
    clear(host);
    host.hidden = true;
    if (!hasDiff()) {
        suggestionsPending = null;
        return;
    }
    const key = threadKey();
    const pending = apiGet('/skills/suggest', params());
    suggestionsPending = pending;
    const res = await pending;
    if (suggestionsPending !== pending) return;
    suggestionsPending = null;
    if (key !== threadKey()) return;
    if (!res.success) return;
    state.suggestions = res.data;
    paintSuggestions();
    actions.suggestionsChanged();
}

function paintSuggestions() {
    const host = $('#suggestions');
    clear(host);
    const list = state.suggestions?.suggestions || [];
    if (!list.length) {
        host.hidden = true;
        return;
    }
    host.hidden = false;
    const items = h('ul', { class: 'sug-list', role: 'list' }, list.map((s) => h('li', { class: 'sug' },
        h('div', { class: 'sug-top' },
            h('b', {}, s.label),
            h('button', { type: 'button', class: 'small-btn', onclick: () => runSkill(s.skillId, s.label) }, `Run`, h('span', { class: 'visually-hidden' }, ` ${s.label}`))),
        h('p', {}, s.reason),
        s.evidence?.length ? h('ul', { class: 'evidence', 'aria-label': 'Evidence' }, s.evidence.map((ref) => {
            const hit = stationByRef(ref);
            return h('li', {}, hit
                ? h('button', { type: 'button', class: 'ev', title: `Go to ${ref}`, onclick: () => actions.jumpTo(hit.station.path, hit.line) }, ref)
                : h('code', { class: 'ev' }, ref));
        })) : null)));

    host.append(h('details', { open: true },
        h('summary', {}, h('h2', { class: 'sec-title', id: 'suggestionsTitle' }, `Suggested for this diff · ${list.length}`, icon('chevronDown'))),
        items));
    paintSuggestionsMode();
}

/** Once results arrive, suggestions fold so the thread stays in view. */
function paintSuggestionsMode() {
    const details = $('#suggestions details');
    if (details && messages.length && !details.dataset.touched) details.open = false;
}

export function updatePlaceholder() {
    const input = $('#askInput');
    const station = currentStation();
    if (state.quiz) input.placeholder = 'Your answer…';
    else if (state.target?.kind === 'project') input.placeholder = 'Ask about the project';
    else if (station && station.number) input.placeholder = `Ask about station ${stationLabel(station)}`;
    else input.placeholder = 'Ask about this change';
}

export function updateGoals() {
    const project = state.target?.kind === 'project';
    const enabled = hasDiff() || project;
    const [u, c] = goalButtons();
    u.disabled = !enabled;
    c.disabled = !hasDiff();
    c.title = project ? 'Check needs a diff, not the whole project.' : '';
    u.querySelector('small').textContent = project ? 'Brief for your AI app' : 'Explain, then go deeper';
    c.querySelector('small').textContent = project ? 'Needs a diff' : 'Review + audits, verdict';
    for (const item of $$('#moreMenu [data-action]')) {
        item.disabled = item.dataset.action === 'brief-study' || item.dataset.action === 'visualize' ? !enabled : !hasDiff();
    }
}

/** A new target: restore its thread, reset quiz, fetch suggestions. */
export function resetStudy() {
    generation++;
    const saved = state.demoTutorial ? { messages: [], quiz: null } : loadThread();
    messages = saved.messages;
    seq = messages.reduce((max, m) => Math.max(max, m.id || 0), seq);
    const key = threadKey();
    for (const message of messages) origins.set(message, { generation, key });
    // A quiz or findings from an earlier version of this diff would be about
    // code that is no longer there; the messages stay, marked as earlier.
    state.quiz = saved.quiz && saved.quiz.diffId === currentDiffId() ? saved.quiz : null;
    paintQuiz();
    paintThread();
    paintBusy();
    renderStandingNotice();
    updateGoals();
    updatePlaceholder();
    const checks = messages.filter((m) => m.kind === 'check' && !m.pending && !isOutdated(m));
    if (checks.length) state.findings = findingsByFile(checks[checks.length - 1].rows, state.route.stations);
    return refreshSuggestions();
}

export function isBusy() {
    return busy > 0;
}

export function initStudy() {
    $('#btnUnderstand').addEventListener('click', () => void understand());
    $('#btnCheck').addEventListener('click', () => void check());
    $('#endQuizBtn').addEventListener('click', endQuiz);
    $('#askForm').addEventListener('submit', (event) => {
        event.preventDefault();
        const input = $('#askInput');
        const value = input.value;
        input.value = '';
        void ask(value);
    });
    $('#suggestions').addEventListener('toggle', (event) => {
        if (event.target.tagName === 'DETAILS') event.target.dataset.touched = '1';
    }, true);

    const menu = $('#moreMenu');
    menu.addEventListener('click', (event) => {
        const item = event.target.closest('[data-action]');
        if (!item || item.disabled) return;
        menu.hidePopover();
        const action = item.dataset.action;
        if (action === 'visualize') void runSkill('visualize-diff');
        else if (action === 'summary') void summary();
        else if (action === 'review') void review();
        else if (action === 'export') void exportMarkdown();
        else if (action === 'brief-study') void copyBrief('explain-diff', 'Study guide');
        else if (action === 'brief-check') void copyBrief('check', 'Check');
    });
}
