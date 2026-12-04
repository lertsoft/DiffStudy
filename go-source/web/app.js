// DiffStudy Web: entry module. Wires the shell, the target bar, the reading
// route, the current station and the Study panel to the REST API.

import { $, h, fmt, plural, hydrateIcons, isTypingTarget, announce, icon, emitEvent } from './js/dom.js';
import { apiGet, setDemoHandler, setRepo, getRepo, targetParams } from './js/api.js';
import { state, actions, VIEW_LABELS, isNarrow, isPhone, currentStation, hasDiff } from './js/state.js';
import { buildRoute, ReadStore, targetKey } from './js/route.js';
import { renderRail, paintStation, paintAll, revealStation, railHasFocus } from './js/rail.js';
import { renderStation, renderStationState, revealLine } from './js/station.js';
import * as study from './js/study.js';
import { initShell, overlayOpen, closeDialogs, openStudy, closeStudy, studyOpen, renderAiPill, openHarnesses, openHelp } from './js/shell.js';
import { initTargets, readUrl, writeUrl, paintTabs, selectView, stepView, scopeParts, openPicker, invalidateHistory } from './js/targets.js';
import { initLibrary, refreshLibrary, openLibrary, openLatest, openArtifact, hashTarget } from './js/library.js';

const guide = () => window.DiffStudyGuide;
let demoSession = null;
let loadSeq = 0;

// ---------- Sub band ----------

function renderSub() {
    const { label, detail } = scopeParts();
    $('#scopeLabel').textContent = label;
    const detailEl = $('#scopeDetail');
    detailEl.textContent = detail;
    detailEl.title = detail;
    $('#changeTargetBtn').hidden = state.demo || !['commit', 'compare', 'branch'].includes(state.view);
    $('#changeTargetBtn').textContent = state.target ? 'Change' : 'Choose';

    const stats = hasDiff() ? state.diff.stats : null;
    $('#fileCount').textContent = stats ? plural(stats.files, 'file') : '';
    $('#statAdd').textContent = stats ? `+${fmt(stats.additions)}` : '';
    $('#statDel').textContent = stats ? `\u2212${fmt(stats.deletions)}` : '';
    $('#statAdd').setAttribute('aria-label', stats ? `${fmt(stats.additions)} lines added` : '');
    $('#statDel').setAttribute('aria-label', stats ? `${fmt(stats.deletions)} lines removed` : '');
    renderProgress();

    $('#demoTag').hidden = !state.demo;
    $('#repoBtn').hidden = state.demo;
    $('#menuExitDemo').hidden = !state.demo;
    const repoName = state.demo ? 'acme-worker-service' : state.status?.repoName || getRepo().split('/').filter(Boolean).pop() || '…';
    $('#repoName').textContent = repoName;
    document.title = state.demo ? 'Demo PR · DiffStudy' : `${label} · ${repoName} · DiffStudy`;
}

function renderProgress() {
    const numbered = state.route.stations.filter((s) => s.number);
    const wrap = $('#routeProgress');
    if (!hasDiff() || !numbered.length) {
        wrap.hidden = true;
        return;
    }
    wrap.hidden = false;
    const read = numbered.filter((s) => state.readStore?.has(s)).length;
    $('#progressText').textContent = `${fmt(read)} of ${fmt(numbered.length)} read`;
    const bar = $('#progressBar');
    bar.setAttribute('aria-valuemax', String(numbered.length));
    bar.setAttribute('aria-valuenow', String(read));
    bar.setAttribute('aria-valuetext', `${read} of ${numbered.length} stations read`);
    $('#progressFill').style.width = `${(read / numbered.length) * 100}%`;
}

// ---------- Station pane states ----------

function emptyActions(buttons) {
    return h('div', { class: 'empty-actions' }, buttons.map(([label, run, primary]) => h('button', { type: 'button', class: primary ? 'pri-btn' : 'sec-btn', onclick: run }, label)));
}

function demoButton(primary = false) {
    return ['Try the demo', () => startDemo(), primary];
}

function renderLoading() {
    renderStationState(h('div', { class: 'station-loading', 'aria-hidden': 'true' },
        h('div', { class: 'skeleton-line', style: 'width:42%;height:22px;margin-top:24px' }),
        h('div', { class: 'skeleton-line', style: 'width:28%' }),
        ...Array.from({ length: 12 }, (_, i) => h('div', { class: 'skeleton-line', style: `width:${60 + ((i * 29) % 35)}%` }))));
}

function renderNeedsPick() {
    const copy = {
        commit: ['Pick a commit', 'Read what one commit changed against its parent. Recent commits are listed with their subjects.', 'Open the commit list'],
        compare: ['Pick two commits', 'Read everything that changed from an older commit to a newer one, as one route.', 'Choose two commits'],
        branch: ['Pick two branches', 'Read a branch the way a pull request shows it, or compare two branch tips directly. Nothing in your working tree changes.', 'Choose branches'],
    }[state.view];
    renderStationState(h('div', { class: 'empty' },
        h('h1', {}, copy[0]),
        h('p', {}, copy[1]),
        emptyActions([[copy[2], () => openPicker(state.view), true], ['Local changes', () => selectView('local')], demoButton()])));
}

function renderProject() {
    renderStationState(h('div', { class: 'empty' },
        h('h1', {}, `Whole project: ${state.status?.repoName || 'this repository'}`),
        h('p', {}, 'There is no diff here, so there is no route to walk. Use the Study panel to get a brief: paste it into your AI app and its model builds a study guide, diagram, quiz or check of the code as it is.'),
        h('p', {}, 'DiffStudy\u2019s own model does not run on a whole project.'),
        emptyActions([['Get a brief', () => { openStudy(); }, true], ['Local changes', () => selectView('local')]])));
}

function renderError() {
    const { error, hint, code } = state.diffError;
    const next = code === 'ref-not-found'
        ? [['Pick a commit', () => selectView('commit', { openPicker: true }), true], ['Local changes', () => selectView('local')]]
        : code === 'not-a-repo' || code === 'repo-not-found' || code === 'repo-not-allowed'
            ? [['Open another repository', () => $('#repoBtn').click(), true], demoButton()]
            : [['Try again', () => loadTarget(), true], ['Local changes', () => selectView('local')]];
    renderStationState(h('div', { class: 'empty' },
        h('h1', {}, 'This diff could not be loaded'),
        h('div', { class: 'error-line', role: 'alert' }, icon('alert'), h('div', {}, h('p', {}, error || 'Something went wrong.'), hint ? h('p', { class: 'hint' }, hint) : null)),
        emptyActions(next)));
}

function renderEmpty() {
    const scope = state.diff?.scope || VIEW_LABELS[state.view] || 'this view';
    const tips = {
        local: 'Nothing is changed in the working tree, including untracked files. Read something else instead:',
        staged: 'Nothing is staged. Stage files with git add, or read something else:',
    };
    renderStationState(h('div', { class: 'empty' },
        h('h1', {}, `No changes in ${scope.charAt(0).toLowerCase()}${scope.slice(1)}`),
        h('p', {}, tips[state.target?.kind] || 'These two points are identical. Pick something else to read:'),
        emptyActions([
            ['Pick a commit', () => selectView('commit', { openPicker: true }), true],
            ['Compare branches', () => selectView('branch', { openPicker: true })],
            state.target?.kind === 'staged' ? ['Local changes', () => selectView('local')] : ['Staged', () => selectView('staged')],
            demoButton(),
        ]),
        h('p', { class: 'dialog-note' }, 'The demo is a prepared pull request with answers built in: no model runs and nothing is spent.')));
}

function renderPane() {
    if (state.loading) return renderLoading();
    if (!state.target) return renderNeedsPick();
    if (state.target.kind === 'project') return renderProject();
    if (state.diffError) return renderError();
    if (!hasDiff()) return renderEmpty();
    return renderStation();
}

// ---------- Loading a target ----------

function setTarget(target) {
    state.target = target;
    if (target && ['commit', 'branch'].includes(target.kind)) {
        const view = target.kind === 'commit' ? (target.compare && !target.span ? 'compare' : 'commit') : 'branch';
        state.chosen[view] = target;
        state.view = view;
    } else if (target) {
        state.view = target.kind;
    }
    state.current = -1;
    paintTabs();
    return loadTarget();
}

function pickStart(urlStation) {
    const stations = state.route.stations;
    if (urlStation) {
        const hit = stations.find((s) => s.number === urlStation);
        if (hit) return hit.index;
    }
    const unread = stations.find((s) => s.number && !state.readStore.has(s));
    return unread ? unread.index : 0;
}

async function loadTarget({ station: urlStation = null } = {}) {
    const seq = ++loadSeq;
    state.diff = null;
    state.diffError = null;
    state.route = { stations: [], groups: [], numbered: 0 };
    state.findings = new Map();
    state.seen = new Set();
    state.expanded = new Set();
    state.current = -1;

    if (state.target && state.target.kind !== 'project') {
        state.loading = true;
        renderSub();
        renderRail();
        renderPane();
        const res = await apiGet('/diff', targetParams(state.target));
        if (seq !== loadSeq) return;
        state.loading = false;
        if (!res.success) {
            state.diffError = { error: res.error, hint: res.hint, code: res.code };
        } else {
            state.diff = res.data;
            state.route = buildRoute(res.data.files || []);
            state.readStore = new ReadStore(targetKey(state.repo, state.target, state.demo), { persistent: !state.demoTutorial });
            if (state.route.stations.length) {
                state.current = pickStart(urlStation);
                state.seen.add(state.route.stations[state.current].path);
            }
        }
    } else {
        state.loading = false;
    }

    writeUrl();
    renderSub();
    renderRail();
    renderPane();
    const suggestions = study.resetStudy();
    if (state.current >= 0) {
        paintAll();
        revealStation(state.current);
    }
    if (state.diffError) announce(state.diffError.error);
    else if (hasDiff()) announce(`${plural(state.route.numbered, 'station')} on the route.`);
    if (state.demoTutorial) await suggestions;
}

// ---------- Moving along the route ----------

// Moving on from a station by choice (a rail click, Next, j) counts as having read it;
// going back with Previous or k does not.
function goToStation(index, { focusRail = false, markLeft = false } = {}) {
    const stations = state.route.stations;
    if (index < 0 || index >= stations.length || !hasDiff()) return;
    const previous = state.current;
    if (markLeft && previous >= 0 && previous !== index) markLeftRead(stations[previous]);
    state.current = index;
    state.seen.add(stations[index].path);
    if (previous >= 0) paintStation(previous);
    paintStation(index);
    renderStation();
    revealStation(index, { focus: focusRail || railHasFocus() });
    study.updatePlaceholder();
    writeUrl();
    if (isPhone() && studyOpen()) closeStudy({ restoreFocus: false });
    emitEvent('station-change', { index, number: stations[index].number, path: stations[index].path });
}

function step(delta) {
    if (!hasDiff()) return;
    goToStation(Math.max(0, Math.min(state.route.stations.length - 1, state.current + delta)), { markLeft: delta > 0 });
}

function markLeftRead(station) {
    if (!state.readStore || state.readStore.has(station)) return;
    state.readStore.set(station, true);
    renderProgress();
    emitEvent('station-read', { index: station.index, number: station.number, path: station.path, read: true });
}

function toggleRead(index, force) {
    const station = state.route.stations[index];
    if (!station || !state.readStore) return;
    const read = force ?? !state.readStore.has(station);
    state.readStore.set(station, read);
    paintStation(index);
    if (index === state.current) renderStation({ animate: false });
    renderProgress();
    announce(read ? `Station ${station.number ?? ''} marked read.` : 'Marked unread.');
    emitEvent('station-read', { index, number: station.number, path: station.path, read });
}

function markReadAndAdvance() {
    const station = currentStation();
    if (!station) return;
    if (state.demoTutorial || !state.readStore.has(station)) toggleRead(station.index, true);
    if (station.index < state.route.stations.length - 1) goToStation(station.index + 1);
}

function jumpTo(path, line) {
    const station = state.route.stations.find((s) => s.path === path);
    if (!station) return;
    if (station.index !== state.current) goToStation(station.index);
    if (isPhone()) closeStudy({ restoreFocus: false });
    if (line) requestAnimationFrame(() => revealLine(line));
    emitEvent('evidence-jump', { path, line: line || null });
}

// ---------- Demo ----------

async function startDemo({ signal, tutorial = false } = {}) {
    const g = guide();
    if (!g) return false;
    const fixture = await g.loadFixture().catch(() => null);
    if (signal?.aborted) return false;
    if (!fixture) {
        announce('The demo could not be loaded.');
        return false;
    }
    demoSession?.abort();
    const session = new AbortController();
    demoSession = session;
    state.fixture = fixture;
    state.demo = true;
    state.demoTutorial = tutorial;
    setDemoHandler((path, params, onEvent) => g.handleDemoRequest(path, params, onEvent, session.signal));
    closeDialogs();
    await setTarget(fixture.diff.target);
    if (demoSession !== session || signal?.aborted || !hasDiff()) return false;
    void refreshLibrary();
    announce('Demo PR loaded. Answers are prepared; no model runs.');
    return true;
}

function exitDemo({ silent = false } = {}) {
    guide()?.stopTutorial();
    if (!state.demo) return;
    demoSession?.abort();
    demoSession = null;
    state.demo = false;
    state.demoTutorial = false;
    state.fixture = null;
    setDemoHandler(null);
    void refreshLibrary();
    if (!silent) void selectView('local');
}

// ---------- Keys (spec section 9) ----------

function onKey(event) {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;

    if (event.key === 'Escape') {
        if (overlayOpen()) return;
        if (isTypingTarget(target)) {
            target.blur();
            return;
        }
        if (closeStudy()) event.preventDefault();
        return;
    }
    if (overlayOpen() || isTypingTarget(target)) return;
    if (target.closest?.('[role="tablist"], [role="menu"], [role="separator"]')) return;

    const inStudy = Boolean(target.closest?.('#studyPanel'));
    const onControl = target instanceof HTMLElement && target.matches('button, a[href], summary, [role="tab"]');
    const inRail = Boolean(target.closest?.('#routeRail'));

    switch (event.key) {
        case 'j':
            step(1);
            break;
        case 'k':
            step(-1);
            break;
        case 'ArrowDown':
        case 'ArrowUp':
            if (inStudy) return;
            step(event.key === 'ArrowDown' ? 1 : -1);
            break;
        case 'ArrowRight':
        case 'ArrowLeft':
            if (!(inRail && isPhone())) return;
            step(event.key === 'ArrowRight' ? 1 : -1);
            break;
        case ' ':
            if (inStudy || (onControl && !inRail)) return;
            markReadAndAdvance();
            break;
        case '[':
            stepView(-1);
            break;
        case ']':
            stepView(1);
            break;
        case '/':
            if (isNarrow()) openStudy({ focus: false });
            $('#askInput').focus();
            break;
        case 'o':
            openLatest();
            break;
        case 'l':
            void openLibrary();
            break;
        case '?':
            openHelp();
            break;
        default:
            return;
    }
    event.preventDefault();
}

// ---------- Menus and buttons ----------

function wireButtons() {
    $('#exitDemoBtn').addEventListener('click', () => exitDemo());
    $('#libraryBtn').addEventListener('click', () => void openLibrary());
    $('#guideBtn').addEventListener('click', () => openGuide());
    $('#bandMenu').addEventListener('click', (event) => {
        const item = event.target.closest('[data-menu]');
        if (!item) return;
        $('#bandMenu').hidePopover();
        const run = {
            ai: openHarnesses,
            library: () => void openLibrary(),
            repo: () => $('#repoBtn').click(),
            tutorial: () => startTutorial(),
            help: openHelp,
            guide: () => openGuide(),
            'exit-demo': () => exitDemo(),
        }[item.dataset.menu];
        run?.();
    });
    $('#startTutorialBtn').addEventListener('click', () => startTutorial());
    $('#openGuideBtn').addEventListener('click', () => openGuide());
    $('#startTourBtn').addEventListener('click', () => startTour());
    $('#helpDemoBtn').addEventListener('click', () => void startDemo());
    $('#stationPane').addEventListener('scroll', (event) => {
        event.currentTarget.classList.toggle('is-scrolled', event.currentTarget.scrollTop > 4);
    }, { passive: true });
}

function openGuide(section) {
    guide()?.open(section);
}

function startTour() {
    guide()?.startTour();
}

function startTutorial(trackId) {
    return guide()?.startTutorial(trackId);
}

// ---------- Boot ----------

async function runHook(name) {
    if (!name) return;
    const [verb, ...rest] = name.split(':');
    const arg = rest.join(':');
    const hooks = {
        understand: () => study.understand(),
        check: () => study.check(),
        study: () => study.runSkill('explain-diff'),
        diagram: () => study.runSkill('visualize-diff'),
        quiz: () => study.runSkill('socratic-tutor'),
        summary: () => study.summary(),
        review: () => study.review(),
        ask: () => study.ask(arg),
        library: () => openLibrary(),
        latest: () => openLatest(),
        help: () => openHelp(),
        ai: () => openHarnesses(),
        guide: () => openGuide(arg || undefined),
        tour: () => startTour(),
        tutorial: () => startTutorial(arg || undefined),
        welcome: () => guide()?.openWelcome(),
        sheet: () => openStudy({ focus: false }),
    };
    if (!hooks[verb]) return;
    if (['understand', 'check', 'study', 'diagram', 'quiz', 'summary', 'review', 'ask'].includes(verb)) openStudy({ focus: false });
    await hooks[verb]();
}

async function boot() {
    hydrateIcons();
    initShell();
    initTargets();
    initLibrary();
    study.initStudy();
    wireButtons();
    document.addEventListener('keydown', onKey);

    Object.assign(actions, {
        goToStation,
        toggleRead,
        jumpTo,
        setTarget,
        selectView,
        startDemo,
        exitDemo,
        openArtifact,
        openLibrary,
        refreshLibrary,
        openGuide,
        openHelp,
        openHarnesses,
        openStudy,
        findingsChanged: () => {
            paintAll();
            if (currentStation()) renderStation({ animate: false });
        },
        suggestionsChanged: () => {
            if (currentStation()) renderStation({ animate: false });
        },
        branchSwitched: async () => {
            invalidateHistory();
            await refreshStatus();
            state.chosen.branch = null;
            await selectView('local');
        },
    });
    window.DiffStudyApp = {
        startDemo,
        exitDemo,
        understand: () => { openStudy({ focus: false }); return study.understand(); },
        check: () => { openStudy({ focus: false }); return study.check(); },
        runSkill: (id) => { openStudy({ focus: false }); return study.runSkill(id); },
        ask: (q) => { openStudy({ focus: false }); return study.ask(q); },
        goToStation,
        markReadAndAdvance,
        jumpTo,
        openStudy: () => openStudy({ focus: false }),
        openLibrary,
        openGuide,
        startTutorial,
        isDemo: () => state.demo,
        quizActive: () => Boolean(state.quiz),
    };

    const url = readUrl();
    setRepo(url.repo);
    state.repo = url.repo;
    state.view = url.view;
    state.target = url.target;
    paintTabs();
    renderAiPill();

    const statusReady = refreshStatus();
    void refreshLibrary();
    if (url.demo) {
        await statusReady;
        await startDemo();
    } else {
        await loadTarget({ station: url.station });
        if (!state.target && ['commit', 'compare', 'branch'].includes(state.view)) openPicker(state.view);
        await statusReady;
        study.renderStandingNotice();
    }

    const hash = hashTarget();
    const hasDeepLink = Boolean(url.workspaceLink || hash || location.pathname === '/guide' || location.hash.startsWith('#guide'));
    if (hash?.library) await openLibrary();
    else if (hash?.result) {
        await refreshLibrary();
        const entry = state.artifacts.find((e) => e.name === hash.result);
        if (entry) openArtifact(entry);
    } else if (location.pathname === '/guide' || location.hash.startsWith('#guide')) {
        openGuide(location.hash.replace(/^#guide\/?/, '') || undefined);
    } else if (!hasDeepLink) {
        guide()?.maybeShowWelcome();
    }
    await runHook(url.run);
}

async function refreshStatus() {
    const res = await apiGet('/status');
    state.status = res.success ? res.data : null;
    renderAiPill();
    renderSub();
    return state.status;
}

void boot();
