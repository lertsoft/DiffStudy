// The reading route rail. Stations render once per diff; moving, reading and
// findings update single rows so a 300-file route stays cheap.

import { $, h, clear, fmt, pad, plural } from './dom.js';
import { state, actions, isPhone } from './state.js';
import { leftOutReason } from './route.js';

const rows = new Map();

export function stationLabel(station) {
    return station.number ? pad(station.number, state.route.numbered) : '—';
}

export function countsText(diff) {
    const parts = [];
    if (diff.additions) parts.push(`+${fmt(diff.additions)}`);
    if (diff.deletions) parts.push(`\u2212${fmt(diff.deletions)}`);
    return parts.join(' ') || (diff.contentOmitted ? 'not read' : diff.isRenamed ? 'renamed' : diff.isBinary ? 'binary' : '0');
}

function stationState(station) {
    if (station.index === state.current) return 'here';
    if (state.readStore && state.readStore.has(station)) return 'read';
    return state.seen.has(station.path) ? 'seen' : 'unread';
}

const STATE_WORDS = { here: 'current station', read: 'read', seen: 'opened, not marked read', unread: 'unread' };

function buildRow(station) {
    // The directory is styled direction: rtl so any overflow clips its start, not the
    // file name; the LRM marks keep the slashes in reading order.
    const name = h('span', { class: 'st-name' },
        station.dir ? h('span', { class: 'dir' }, `\u200e${station.dir}\u200e`) : null,
        h('span', { class: 'base' }, station.base),
    );
    name.title = station.path;
    const status = h('span', { class: 'visually-hidden st-status' });
    const button = h('button', {
        type: 'button',
        class: 'st-btn',
        tabindex: '-1',
        onclick: () => actions.goToStation(station.index, { focusRail: true, markLeft: true }),
    },
    h('span', { class: 'st-n', 'aria-hidden': 'true' }, stationLabel(station)),
    h('span', { class: 'bul', 'aria-hidden': 'true' }),
    name,
    h('span', { class: 'st-d' }, station.leftOut ? leftOutReason(station) : countsText(station.diff)),
    status,
    );
    const li = h('li', { class: 'st', dataset: { index: String(station.index) } }, button);
    rows.set(station.index, { li, button, name, status });
    paintRow(station);
    return li;
}

function paintRow(station) {
    const row = rows.get(station.index);
    if (!row) return;
    const now = stationState(station);
    row.li.className = `st is-${now}${station.leftOut ? ' is-left' : ''}`;
    if (now === 'here') {
        row.button.setAttribute('aria-current', 'step');
        row.button.tabIndex = 0;
    } else {
        row.button.removeAttribute('aria-current');
        row.button.tabIndex = -1;
    }

    const labels = state.findings.get(station.path);
    let dot = row.name.querySelector('.xfer');
    if (labels && labels.length) {
        if (!dot) {
            dot = h('span', { class: 'xfer', 'aria-hidden': 'true' });
            row.name.append(dot);
        }
        dot.title = `Mentioned by ${labels.join(' and ')}`;
    } else if (dot) {
        dot.remove();
    }

    const number = station.number ? `Station ${station.number}` : 'Left out';
    const finding = labels && labels.length ? `, ${labels.join(' and ')} finding` : '';
    row.status.textContent = `, ${number}, ${STATE_WORDS[now]}${finding}`;
}

// ---------- Fitting directory names ----------
// Directories shorten at segment boundaries ("…/jobs/", then "…/") so a file
// name keeps every character unless it alone is wider than the row.

const measure = document.createElement('canvas').getContext('2d');
const pendingFit = new Set();
let fitFrame = 0;

function textWidth(text, font) {
    measure.font = font;
    return measure.measureText(text).width;
}

function fittedDir(dir, room, font) {
    if (textWidth(dir, font) <= room) return dir;
    const segments = dir.split('/').filter(Boolean);
    for (let keep = segments.length - 1; keep >= 1; keep--) {
        const candidate = `\u2026/${segments.slice(-keep).join('/')}/`;
        if (textWidth(candidate, font) <= room) return candidate;
    }
    return '\u2026/';
}

function fitRows() {
    fitFrame = 0;
    if (isPhone()) {
        pendingFit.clear();
        return;
    }
    const jobs = [];
    for (const index of pendingFit) {
        const station = state.route.stations[index];
        const row = rows.get(index);
        if (!station?.dir || !row) continue;
        const dirEl = row.name.querySelector('.dir');
        // The `font` shorthand serializes empty when font-variant-numeric is set, so build it.
        const style = getComputedStyle(dirEl);
        const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        jobs.push({ station, dirEl, width: row.name.clientWidth, dot: row.name.querySelector('.xfer') ? 16 : 0, font });
    }
    pendingFit.clear();
    for (const { station, dirEl, width, dot, font } of jobs) {
        if (!width) continue;
        const room = width - dot - textWidth(station.base, font) - 1;
        const gone = room < textWidth('\u2026/', font);
        dirEl.classList.toggle('is-gone', gone);
        dirEl.textContent = gone ? '' : `\u200e${fittedDir(station.dir, room, font)}\u200e`;
    }
}

function scheduleFit(indices) {
    for (const index of indices) pendingFit.add(index);
    if (!fitFrame) fitFrame = requestAnimationFrame(fitRows);
}

export function paintStation(index) {
    const station = state.route.stations[index];
    if (!station) return;
    paintRow(station);
    scheduleFit([index]);
}

export function paintAll() {
    for (const station of state.route.stations) paintRow(station);
    scheduleFit(rows.keys());
}

new ResizeObserver(() => scheduleFit(rows.keys())).observe($('#railBody'));

export function renderRail() {
    const body = $('#railBody');
    clear(body);
    rows.clear();
    const count = $('#railCount');
    const legend = $('#railLegend');

    if (state.loading) {
        count.textContent = '';
        body.append(h('div', { class: 'rail-skeleton', 'aria-hidden': 'true' },
            Array.from({ length: 8 }, (_, i) => h('span', { style: `width:${55 + ((i * 37) % 40)}%` }))));
        legend.hidden = true;
        return;
    }

    const { groups, stations, numbered } = state.route;
    if (!state.target || state.target.kind === 'project' || stations.length === 0) {
        count.textContent = '';
        legend.hidden = true;
        const text = !state.target
            ? 'Choose what to read and the route appears here.'
            : state.target.kind === 'project'
                ? 'A whole project has no route: there is no diff to walk.'
                : state.diffError ? 'No route: the diff could not be loaded.' : 'No stations: nothing changed here.';
        body.append(h('p', { class: 'rail-empty' }, text));
        return;
    }

    legend.hidden = false;
    const left = stations.length - numbered;
    count.textContent = left ? `${plural(numbered, 'station')} · ${fmt(left)} left out` : plural(numbered, 'station');

    for (const group of groups) {
        const headingId = `grp-${group.id}`;
        // Rows in a group skipped by content-visibility have no width until it is shown.
        body.append(h('section', {
            class: 'rail-group',
            'aria-labelledby': headingId,
            oncontentvisibilityautostatechange: (event) => {
                if (!event.skipped) scheduleFit(group.stations.map((s) => s.index));
            },
        },
        h('h3', { id: headingId }, group.label, h('span', { class: 'grp-count' }, ` · ${fmt(group.stations.length)}`)),
        h('ol', {}, group.stations.map(buildRow)),
        ));
    }
    scheduleFit(rows.keys());
}

export function revealStation(index, { focus = false } = {}) {
    const row = rows.get(index);
    if (!row) return;
    row.li.scrollIntoView({ block: 'nearest', inline: isPhone() ? 'center' : 'nearest' });
    if (focus) row.button.focus({ preventScroll: true });
}

export function railHasFocus() {
    return $('#routeRail').contains(document.activeElement);
}
