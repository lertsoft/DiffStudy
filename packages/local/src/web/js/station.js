// The current station: header, purpose line, and its unified diff. One station
// renders at a time; files past COLLAPSE_AT lines wait for "Show all".

import { $, h, clear, fmt, icon, plural } from './dom.js';
import { state, actions, currentStation } from './state.js';
import { stationLabel, countsText } from './rail.js';
import { leftOutReason } from './route.js';

const COLLAPSE_AT = 400;

function renderedLines(diff) {
    return diff.hunks.reduce((sum, hunk) => sum + 1 + hunk.lines.length, 0);
}

function lineRow(line) {
    const kind = line.type === 'add' ? 'a' : line.type === 'delete' ? 'd' : 'x';
    const sign = kind === 'a' ? '+' : kind === 'd' ? '\u2212' : ' ';
    const content = kind === 'a' ? h('ins', { class: 'c' }) : kind === 'd' ? h('del', { class: 'c' }) : h('span', { class: 'c' });
    content.textContent = line.content || ' ';
    const row = h('div', { class: `ln ${kind}` },
        h('span', { class: 'g', 'aria-hidden': 'true', dataset: { n: line.oldLineNumber ?? '' } }),
        h('span', { class: 'g', 'aria-hidden': 'true', dataset: { n: line.newLineNumber ?? '' } }),
        h('span', { class: 's' }, sign),
        content,
    );
    if (line.newLineNumber) row.dataset.new = String(line.newLineNumber);
    if (line.oldLineNumber) row.dataset.old = String(line.oldLineNumber);
    return row;
}

function renderHunks(diff, limit) {
    const code = h('div', { class: 'code', role: 'group', 'aria-label': 'Changes' });
    let budget = limit;
    for (const hunk of diff.hunks) {
        if (budget <= 0) break;
        const section = h('div', { class: 'hunk' }, h('div', { class: 'hh' }, hunk.header));
        budget -= 1;
        const fragment = document.createDocumentFragment();
        for (const line of hunk.lines) {
            if (budget <= 0) break;
            fragment.append(lineRow(line));
            budget -= 1;
        }
        section.append(fragment);
        code.append(section);
    }
    return code;
}

function purposeLine(station) {
    const diff = station.diff;
    const total = state.route.numbered;
    const bits = [];
    if (diff.untracked) bits.push(diff.isSymlink ? 'New symlink, untracked' : 'New file, untracked');
    else if (diff.isNew) bits.push('New file');
    else if (diff.isDeleted) bits.push('Deleted file');
    else if (diff.isRenamed) bits.push(`Renamed from ${diff.oldFile}`);
    else if (diff.isBinary) bits.push('Binary file');
    else bits.push('Changed');
    if (diff.hunks.length) bits.push(plural(diff.hunks.length, 'hunk'));
    bits.push(station.number ? `station ${station.number} of ${total}` : `left out (${leftOutReason(station)})`);

    const line = h('p', { class: 'why' }, bits.join(' · '));
    const labels = state.findings.get(station.path);
    if (labels && labels.length) {
        line.append(' · ', h('span', { class: 'why-hit' }, `${labels.join(' and ')} ${labels.length > 1 ? 'mention' : 'mentions'} this file`));
    }
    const evidence = evidenceFor(station.path);
    for (const item of evidence) {
        line.append(' · ', h('span', {}, `${item.label} signal at line${item.lines.length > 1 ? 's' : ''} ${item.lines.join(', ')}`));
    }
    return line;
}

/** Suggestion evidence (`path:line`) that points into this file. */
export function evidenceFor(path) {
    const out = [];
    for (const suggestion of state.suggestions?.suggestions || []) {
        const lines = (suggestion.evidence || [])
            .map((ref) => ref.match(/^(.*):(\d+)$/))
            .filter((match) => match && match[1] === path)
            .map((match) => match[2]);
        if (lines.length) out.push({ label: suggestion.label, lines });
    }
    return out;
}

function explanation(station) {
    const diff = station.diff;
    if (diff.isBinary) {
        return h('div', { class: 'station-note' },
            h('p', {}, 'Binary file: there is no text diff to show.'),
            h('p', {}, 'It stays out of the reading route and out of every brief.'));
    }
    if (diff.contentOmitted) {
        return h('div', { class: 'station-note' },
            h('p', {}, diff.contentOmitted === 'too-large'
                ? 'New untracked file over 256 KB: DiffStudy did not read it, so it is not shown here or sent in briefs and model runs.'
                : 'New untracked file past the first 300: DiffStudy did not read it, so it is not shown here or sent in briefs and model runs.'),
            h('p', {}, 'Briefs list it as left out and tell your AI app to read the file itself. Add build output to .gitignore to keep the list short.'));
    }
    if (diff.hunks.length === 0) {
        if (diff.isRenamed) {
            return h('div', { class: 'station-note' }, h('p', {}, `Renamed from ${diff.oldFile}, no content changes.`));
        }
        if (diff.isNew) return h('div', { class: 'station-note' }, h('p', {}, 'New empty file.'));
        if (diff.isDeleted) return h('div', { class: 'station-note' }, h('p', {}, 'Deleted an empty file.'));
        return h('div', { class: 'station-note' }, h('p', {}, 'Mode or metadata change only, no content changes.'));
    }
    if (station.leftOut) {
        return h('div', { class: 'station-note' },
            h('p', {}, `Left out of the route: ${leftOutReason(station)}. DiffStudy also leaves it out of briefs and model runs.`),
            h('p', {}, 'Its changes are below if you want them.'));
    }
    return null;
}

export function renderStation({ animate = true } = {}) {
    const pane = $('#stationPane');
    const body = $('#stationBody');
    const station = currentStation();
    if (!station) return;
    clear(body);

    const read = state.readStore?.has(station);
    const markBtn = h('button', {
        type: 'button',
        class: 'sec-btn mark-btn',
        id: 'markReadBtn',
        'aria-pressed': read ? 'true' : 'false',
        'aria-keyshortcuts': 'Space',
        onclick: () => actions.toggleRead(station.index),
    },
    read ? icon('check') : null,
    h('span', { class: 'btn-label' }, read ? 'Read' : 'Mark read'),
    read ? null : h('kbd', {}, 'Space'),
    );

    const head = h('div', { class: 'station-head' },
        h('div', { class: `big-bul${station.leftOut ? ' is-left' : ''}`, 'aria-hidden': 'true' }, stationLabel(station)),
        h('div', { class: 'station-title' },
            h('h1', { id: 'stationTitle' },
                h('span', { class: 'visually-hidden' }, station.number ? `Station ${station.number}: ` : 'Left out: '),
                station.dir ? h('span', { class: 'dir' }, station.dir) : null,
                station.base),
            h('span', { class: 'station-counts' },
                station.diff.additions ? h('span', { class: 'plus' }, `+${fmt(station.diff.additions)}`) : null,
                station.diff.deletions ? h('span', { class: 'minus' }, `\u2212${fmt(station.diff.deletions)}`) : null),
        ),
        markBtn,
    );

    const wrap = h('div', { class: animate ? 'station-swap' : '' }, head, purposeLine(station));
    const note = explanation(station);
    if (note) wrap.append(note);

    if (station.diff.hunks.length) {
        const total = renderedLines(station.diff);
        const showAll = state.expanded.has(station.path) || total <= COLLAPSE_AT + 50;
        const code = renderHunks(station.diff, showAll ? Infinity : COLLAPSE_AT);
        if (!showAll) {
            code.append(h('div', { class: 'code-more' },
                h('span', {}, `Showing ${fmt(COLLAPSE_AT)} of ${fmt(total)} lines.`),
                h('button', {
                    type: 'button',
                    class: 'small-btn',
                    onclick: () => {
                        state.expanded.add(station.path);
                        renderStation({ animate: false });
                    },
                }, `Show all ${fmt(total)} lines`)));
        }
        wrap.append(code);
    }

    wrap.append(stationNav(station));
    body.append(wrap);
    pane.scrollTop = 0;
    pane.classList.remove('is-scrolled');
}

function stationNav(station) {
    const stations = state.route.stations;
    const prev = stations[station.index - 1];
    const next = stations[station.index + 1];
    const nav = h('nav', { class: 'station-nav', 'aria-label': 'Previous and next station' });
    if (prev) {
        nav.append(h('button', { type: 'button', class: 'prev', onclick: () => actions.goToStation(prev.index) },
            icon('arrowLeft'),
            h('span', {}, h('span', { class: 'visually-hidden' }, 'Previous station '), `${stationLabel(prev)} `),
            h('b', {}, prev.base),
            h('kbd', { 'aria-hidden': 'true' }, 'k')));
    }
    if (next) {
        nav.append(h('button', { type: 'button', class: 'next', onclick: () => actions.goToStation(next.index, { markLeft: true }) },
            h('span', {}, 'Next station '),
            h('b', {}, `${stationLabel(next)} ${next.path}`),
            h('kbd', { 'aria-hidden': 'true' }, 'j'),
            icon('arrowRight')));
    } else {
        nav.append(h('span', { class: 'next' }, station.leftOut ? 'End of the list.' : 'End of the route.'));
    }
    return nav;
}

/** Scroll to a line of the current station and outline it briefly. */
export function revealLine(line) {
    if (!line) return;
    const station = currentStation();
    if (!station) return;
    let row = $(`#stationBody .ln[data-new="${line}"]`) || $(`#stationBody .ln[data-old="${line}"]`);
    if (!row && !state.expanded.has(station.path)) {
        state.expanded.add(station.path);
        renderStation({ animate: false });
        row = $(`#stationBody .ln[data-new="${line}"]`) || $(`#stationBody .ln[data-old="${line}"]`);
    }
    if (!row) return;
    row.classList.add('is-target');
    row.scrollIntoView({ block: 'center' });
    setTimeout(() => row.classList.remove('is-target'), 2400);
}

export function renderStationState(node) {
    const body = $('#stationBody');
    clear(body);
    body.append(node);
    $('#stationPane').scrollTop = 0;
}

export function countsSummary(diff) {
    return countsText(diff);
}
