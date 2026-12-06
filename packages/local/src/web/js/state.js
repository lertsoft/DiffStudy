// Shared page state. Modules read it directly and call each other through
// `actions`, which app.js fills in, so no module imports another's internals.

export const VIEWS = ['local', 'staged', 'commit', 'compare', 'branch', 'project'];

export const VIEW_LABELS = {
    local: 'Local changes',
    staged: 'Staged changes',
    commit: 'Commit',
    compare: 'Compare commits',
    branch: 'Branch',
    project: 'Whole project',
};

export const state = {
    repo: '',
    status: null,
    view: 'local',
    /** The target being shown, or null while a picker still needs a choice. */
    target: { kind: 'local' },
    /** Last choices per view, so switching tabs comes back to them. */
    chosen: { commit: null, compare: null, branch: null },
    demo: false,
    demoTutorial: false,
    fixture: null,
    loading: false,
    diff: null,
    diffError: null,
    route: { stations: [], groups: [], numbered: 0 },
    current: -1,
    readStore: null,
    /** Stations opened this session; bold "unread" clears once opened. */
    seen: new Set(),
    /** path -> labels of Check sections that mention it. */
    findings: new Map(),
    suggestions: null,
    artifacts: [],
    quiz: null,
    expanded: new Set(),
};

export const actions = {};

export function isNarrow() {
    return window.matchMedia('(max-width: 1179px)').matches;
}

export function isPhone() {
    return window.matchMedia('(max-width: 760px)').matches;
}

export function currentStation() {
    return state.route.stations[state.current] || null;
}

export function hasDiff() {
    return Boolean(state.target && state.target.kind !== 'project' && state.diff && state.diff.files.length > 0);
}
