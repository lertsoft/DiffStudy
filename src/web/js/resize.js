// Resizable panels for the reading route, code station, and Study panel.
// Wide viewports (>= 1180px): horizontal split between Code and Study, plus
// horizontal split between Route rail and Code.
// Narrow viewports (<= 1179px): vertical drag handle on the Study bottom sheet,
// plus horizontal split between Route rail and Code above phone widths.

import { $, announce } from './dom.js';
import { isNarrow, isPhone } from './state.js';

export const DEFAULT_STUDY_WIDTH = 380;
export const MIN_STUDY_WIDTH = 320;
export const MIN_CODE_WIDTH = 320;

export const DEFAULT_RAIL_WIDTH = 300;
export const DEFAULT_NARROW_RAIL_WIDTH = 280;
export const MIN_RAIL_WIDTH = 200;
export const MAX_RAIL_WIDTH = 440;

export const MIN_SHEET_HEIGHT = 260;
export const SHEET_TOP_CLEARANCE = 64;
export const SHEET_CLOSE_THRESHOLD = 48;

const STUDY_WIDTH_KEY = 'diffstudy.studyWidth';
const SHEET_HEIGHT_KEY = 'diffstudy.sheetHeight';
const RAIL_WIDTH_KEY = 'diffstudy.railWidth';

const KEY_STEP_X = 24;
const KEY_STEP_X_BIG = 80;
const KEY_STEP_Y = 32;
const KEY_STEP_Y_BIG = 96;

export function maxStudyWidth(mainWidth, railWidth) {
    return Math.max(MIN_STUDY_WIDTH, Math.floor(mainWidth - railWidth - MIN_CODE_WIDTH));
}

export function clampStudyWidth(requested, mainWidth, railWidth) {
    const max = maxStudyWidth(mainWidth, railWidth);
    return Math.round(Math.min(max, Math.max(MIN_STUDY_WIDTH, requested)));
}

export function maxRailWidth(mainWidth, studyWidth, narrow) {
    const reserved = narrow ? MIN_CODE_WIDTH : studyWidth + MIN_CODE_WIDTH;
    const available = Math.floor(mainWidth - reserved);
    return Math.max(MIN_RAIL_WIDTH, Math.min(MAX_RAIL_WIDTH, available));
}

export function clampRailWidth(requested, mainWidth, studyWidth, narrow) {
    const max = maxRailWidth(mainWidth, studyWidth, narrow);
    return Math.round(Math.min(max, Math.max(MIN_RAIL_WIDTH, requested)));
}

export function clampSheetHeight(requested, viewportHeight, peekHeight) {
    const peek = Math.max(80, Math.round(peekHeight || 132));
    const max = Math.max(peek + 60, Math.floor(viewportHeight - SHEET_TOP_CLEARANCE));
    const min = Math.min(max, Math.max(MIN_SHEET_HEIGHT, Math.ceil(peek + 120)));
    const value = Math.round(Math.min(max, Math.max(min, requested)));
    return { value, min, max };
}

export function shouldCloseSheetOnRelease(requested, peekHeight) {
    const peek = Math.max(80, Math.round(peekHeight || 132));
    return requested < peek + SHEET_CLOSE_THRESHOLD;
}

function readNumber(key) {
    try {
        const raw = localStorage.getItem(key);
        if (raw == null || raw === '') return null;
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    } catch {
        return null;
    }
}

function writeNumber(key, value) {
    try {
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, String(Math.round(value)));
    } catch {
        /* storage blocked */
    }
}

let savedStudyWidth = null;
let savedRailWidth = null;
let savedSheetHeight = null;
let activeDrag = null;
let sheetApi = {
    openStudy: () => {},
    closeStudy: () => false,
    studyOpen: () => false,
};

function mainWidth() {
    return $('#main')?.clientWidth || window.innerWidth;
}

function viewportHeight() {
    return window.innerHeight;
}

function peekHeight() {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--ds-peek');
    const parsed = parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    const panel = $('#studyPanel');
    const goals = panel ? $('.goals', panel) : null;
    if (goals) {
        const measured = goals.offsetTop + goals.offsetHeight;
        if (measured > 0) return measured;
    }
    return 132;
}

function currentRailWidth() {
    if (isPhone()) return 0;
    const el = $('#routeRail');
    const measured = el ? el.getBoundingClientRect().width : 0;
    if (measured > 0) return Math.round(measured);
    return isNarrow() ? DEFAULT_NARROW_RAIL_WIDTH : DEFAULT_RAIL_WIDTH;
}

function currentStudyWidth() {
    if (isNarrow()) return 0;
    const el = $('#studyPanel');
    const measured = el ? el.getBoundingClientRect().width : 0;
    return measured > 0 ? Math.round(measured) : DEFAULT_STUDY_WIDTH;
}

function currentSheetHeight() {
    const el = $('#studyPanel');
    const measured = el ? el.getBoundingClientRect().height : 0;
    return measured > 0 ? Math.round(measured) : clampSheetHeight(Math.round(viewportHeight() * 0.84), viewportHeight(), peekHeight()).value;
}

function syncAria(effectiveRail, effectiveStudy) {
    const studyResizer = $('#studyResizer');
    const railResizer = $('#railResizer');
    const narrow = isNarrow();
    const phone = isPhone();
    const mw = mainWidth();

    if (studyResizer) {
        if (narrow) {
            const peek = Math.round(peekHeight());
            const { max } = clampSheetHeight(0, viewportHeight(), peek);
            const open = sheetApi.studyOpen();
            const current = open ? currentSheetHeight() : peek;
            studyResizer.setAttribute('aria-orientation', 'horizontal');
            studyResizer.setAttribute('aria-valuemin', String(peek));
            studyResizer.setAttribute('aria-valuemax', String(max));
            studyResizer.setAttribute('aria-valuenow', String(current));
            studyResizer.setAttribute('aria-valuetext', open ? `${current} pixels high` : 'Collapsed');
        } else {
            const max = maxStudyWidth(mw, effectiveRail);
            studyResizer.setAttribute('aria-orientation', 'vertical');
            studyResizer.setAttribute('aria-valuemin', String(MIN_STUDY_WIDTH));
            studyResizer.setAttribute('aria-valuemax', String(max));
            studyResizer.setAttribute('aria-valuenow', String(effectiveStudy));
            studyResizer.setAttribute('aria-valuetext', `${effectiveStudy} pixels wide`);
        }
    }

    if (railResizer && !phone) {
        const max = maxRailWidth(mw, narrow ? 0 : effectiveStudy, narrow);
        railResizer.setAttribute('aria-orientation', 'vertical');
        railResizer.setAttribute('aria-valuemin', String(MIN_RAIL_WIDTH));
        railResizer.setAttribute('aria-valuemax', String(max));
        railResizer.setAttribute('aria-valuenow', String(effectiveRail));
        railResizer.setAttribute('aria-valuetext', `${effectiveRail} pixels wide`);
    }
}

export function syncResizers() {
    if (activeDrag) return;
    const root = document.documentElement;
    const narrow = isNarrow();
    const phone = isPhone();
    const mw = mainWidth();

    let effectiveRail = narrow ? DEFAULT_NARROW_RAIL_WIDTH : DEFAULT_RAIL_WIDTH;
    if (phone) {
        root.style.removeProperty('--ds-rail-w');
        effectiveRail = 0;
    } else if (savedRailWidth != null) {
        effectiveRail = clampRailWidth(savedRailWidth, mw, narrow ? 0 : MIN_STUDY_WIDTH, narrow);
        root.style.setProperty('--ds-rail-w', `${effectiveRail}px`);
    } else {
        root.style.removeProperty('--ds-rail-w');
    }

    let effectiveStudy = 0;
    if (narrow) {
        root.style.removeProperty('--ds-study-w');
        if (savedSheetHeight != null) {
            const { value } = clampSheetHeight(savedSheetHeight, viewportHeight(), peekHeight());
            root.style.setProperty('--ds-sheet-h', `${value}px`);
        } else {
            root.style.removeProperty('--ds-sheet-h');
        }
    } else {
        root.style.removeProperty('--ds-sheet-h');
        effectiveStudy = clampStudyWidth(savedStudyWidth ?? DEFAULT_STUDY_WIDTH, mw, effectiveRail);
        if (savedStudyWidth != null) {
            root.style.setProperty('--ds-study-w', `${effectiveStudy}px`);
        } else {
            root.style.removeProperty('--ds-study-w');
        }
    }

    syncAria(effectiveRail, effectiveStudy);
}

function beginDrag(resizer, axis) {
    resizer.classList.add('is-dragging');
    document.documentElement.classList.add('is-resizing');
    document.documentElement.dataset.resizeAxis = axis;
}

function endDrag(resizer) {
    resizer.classList.remove('is-dragging');
    document.documentElement.classList.remove('is-resizing');
    delete document.documentElement.dataset.resizeAxis;
}

function wireStudyResizer(resizer) {
    resizer.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const pointerId = event.pointerId;
        try { resizer.setPointerCapture(pointerId); } catch { /* synthetic event */ }

        const narrow = isNarrow();
        const root = document.documentElement;

        if (!narrow) {
            const startX = event.clientX;
            const startWidth = currentStudyWidth();
            const previousSaved = savedStudyWidth;
            let moved = false;

            const onMoveX = (moveEvent) => {
                if (moveEvent.pointerId !== pointerId || !activeDrag) return;
                const delta = startX - moveEvent.clientX;
                if (!moved && Math.abs(delta) < 2) return;
                moved = true;
                const next = clampStudyWidth(startWidth + delta, mainWidth(), currentRailWidth());
                savedStudyWidth = next;
                root.style.setProperty('--ds-study-w', `${next}px`);
                resizer.setAttribute('aria-valuenow', String(next));
                resizer.setAttribute('aria-valuetext', `${next} pixels wide`);
            };

            const finish = (commit) => {
                resizer.removeEventListener('pointermove', onMoveX);
                resizer.removeEventListener('pointerup', onUp);
                resizer.removeEventListener('pointercancel', onCancel);
                resizer.removeEventListener('lostpointercapture', onCancel);
                try { if (resizer.hasPointerCapture(pointerId)) resizer.releasePointerCapture(pointerId); } catch { /* ignore */ }
                if (!activeDrag) return;
                activeDrag = null;
                endDrag(resizer);
                if (commit && moved && savedStudyWidth != null) {
                    writeNumber(STUDY_WIDTH_KEY, savedStudyWidth);
                } else if (!commit) {
                    savedStudyWidth = previousSaved;
                }
                syncResizers();
            };

            const onUp = (upEvent) => { if (upEvent.pointerId === pointerId) finish(true); };
            const onCancel = (cancelEvent) => { if (cancelEvent.pointerId === pointerId) finish(false); };

            beginDrag(resizer, 'x');
            activeDrag = { cancel: () => finish(false) };

            resizer.addEventListener('pointermove', onMoveX);
            resizer.addEventListener('pointerup', onUp);
            resizer.addEventListener('pointercancel', onCancel);
            resizer.addEventListener('lostpointercapture', onCancel);
            return;
        }

        // Narrow bottom-sheet vertical resize
        const wasOpen = sheetApi.studyOpen();
        const peek = peekHeight();
        const startY = event.clientY;
        const startHeight = wasOpen ? currentSheetHeight() : peek;
        const previousSaved = savedSheetHeight;
        let openedDuringDrag = false;
        let moved = false;
        let lastRawHeight = startHeight;

        const onMove = (moveEvent) => {
            if (moveEvent.pointerId !== pointerId || !activeDrag) return;
            const delta = startY - moveEvent.clientY;
            if (!moved && Math.abs(delta) < 3) return;
            moved = true;
            const rawHeight = startHeight + delta;
            lastRawHeight = rawHeight;

            if (!wasOpen && !openedDuringDrag) {
                if (delta <= 8) return;
                openedDuringDrag = true;
                sheetApi.openStudy({ focus: false });
            }

            const { max } = clampSheetHeight(rawHeight, viewportHeight(), peek);
            const visualHeight = Math.round(Math.min(max, Math.max(peek, rawHeight)));
            root.style.setProperty('--ds-sheet-h', `${visualHeight}px`);
            resizer.setAttribute('aria-valuenow', String(visualHeight));
            resizer.setAttribute('aria-valuetext', `${visualHeight} pixels high`);
        };

        const finish = (commit) => {
            resizer.removeEventListener('pointermove', onMove);
            resizer.removeEventListener('pointerup', onUp);
            resizer.removeEventListener('pointercancel', onCancel);
            resizer.removeEventListener('lostpointercapture', onCancel);
            try { if (resizer.hasPointerCapture(pointerId)) resizer.releasePointerCapture(pointerId); } catch { /* ignore */ }
            if (!activeDrag) return;
            activeDrag = null;
            endDrag(resizer);

            if (!commit) {
                savedSheetHeight = previousSaved;
                if (openedDuringDrag && !wasOpen) sheetApi.closeStudy({ restoreFocus: false });
                syncResizers();
                return;
            }

            if (!moved) {
                if (!wasOpen) sheetApi.openStudy({ focus: false });
                syncResizers();
                return;
            }

            if (!wasOpen && !openedDuringDrag) {
                syncResizers();
                return;
            }

            if (shouldCloseSheetOnRelease(lastRawHeight, peek)) {
                savedSheetHeight = previousSaved;
                sheetApi.closeStudy({ restoreFocus: false });
                syncResizers();
                announce('Study panel collapsed.');
            } else {
                const { value } = clampSheetHeight(lastRawHeight, viewportHeight(), peek);
                savedSheetHeight = value;
                writeNumber(SHEET_HEIGHT_KEY, value);
                syncResizers();
            }
        };

        const onUp = (upEvent) => { if (upEvent.pointerId === pointerId) finish(true); };
        const onCancel = (cancelEvent) => { if (cancelEvent.pointerId === pointerId) finish(false); };

        beginDrag(resizer, 'y');
        activeDrag = { cancel: () => finish(false) };

        resizer.addEventListener('pointermove', onMove);
        resizer.addEventListener('pointerup', onUp);
        resizer.addEventListener('pointercancel', onCancel);
        resizer.addEventListener('lostpointercapture', onCancel);
    });

    resizer.addEventListener('dblclick', () => {
        if (isNarrow()) {
            savedSheetHeight = null;
            writeNumber(SHEET_HEIGHT_KEY, null);
            syncResizers();
            announce('Study panel height reset.');
        } else {
            savedStudyWidth = null;
            writeNumber(STUDY_WIDTH_KEY, null);
            syncResizers();
            announce('Study panel width reset.');
        }
    });

    resizer.addEventListener('keydown', (event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const narrow = isNarrow();

        if (event.key === 'Enter' || event.key === '0') {
            event.preventDefault();
            event.stopPropagation();
            if (narrow) {
                savedSheetHeight = null;
                writeNumber(SHEET_HEIGHT_KEY, null);
                syncResizers();
                announce('Study panel height reset.');
            } else {
                savedStudyWidth = null;
                writeNumber(STUDY_WIDTH_KEY, null);
                syncResizers();
                announce('Study panel width reset.');
            }
            return;
        }

        if (!narrow) {
            const step = event.shiftKey ? KEY_STEP_X_BIG : KEY_STEP_X;
            const mw = mainWidth();
            const rw = currentRailWidth();
            const current = currentStudyWidth();
            let next = null;
            if (event.key === 'ArrowLeft') next = clampStudyWidth(current + step, mw, rw);
            else if (event.key === 'ArrowRight') next = clampStudyWidth(current - step, mw, rw);
            else if (event.key === 'Home') next = MIN_STUDY_WIDTH;
            else if (event.key === 'End') next = maxStudyWidth(mw, rw);
            if (next == null) return;
            event.preventDefault();
            event.stopPropagation();
            savedStudyWidth = next;
            writeNumber(STUDY_WIDTH_KEY, next);
            syncResizers();
            return;
        }

        // Narrow sheet keyboard resize
        const step = event.shiftKey ? KEY_STEP_Y_BIG : KEY_STEP_Y;
        const peek = peekHeight();
        const vh = viewportHeight();
        const open = sheetApi.studyOpen();
        const { min, max } = clampSheetHeight(0, vh, peek);

        if (event.key === 'ArrowUp') {
            event.preventDefault();
            event.stopPropagation();
            if (!open) {
                sheetApi.openStudy({ focus: false });
                const target = clampSheetHeight(savedSheetHeight ?? Math.round(vh * 0.6), vh, peek).value;
                savedSheetHeight = target;
            } else {
                savedSheetHeight = clampSheetHeight(currentSheetHeight() + step, vh, peek).value;
            }
            writeNumber(SHEET_HEIGHT_KEY, savedSheetHeight);
            syncResizers();
        } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            event.stopPropagation();
            if (!open) return;
            const candidate = currentSheetHeight() - step;
            if (candidate < min) {
                sheetApi.closeStudy({ restoreFocus: false });
                syncResizers();
                announce('Study panel collapsed.');
            } else {
                savedSheetHeight = clampSheetHeight(candidate, vh, peek).value;
                writeNumber(SHEET_HEIGHT_KEY, savedSheetHeight);
                syncResizers();
            }
        } else if (event.key === 'Home') {
            event.preventDefault();
            event.stopPropagation();
            if (open) {
                sheetApi.closeStudy({ restoreFocus: false });
                syncResizers();
                announce('Study panel collapsed.');
            }
        } else if (event.key === 'End') {
            event.preventDefault();
            event.stopPropagation();
            if (!open) sheetApi.openStudy({ focus: false });
            savedSheetHeight = max;
            writeNumber(SHEET_HEIGHT_KEY, max);
            syncResizers();
        }
    });
}

function wireRailResizer(resizer) {
    resizer.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || isPhone()) return;
        event.preventDefault();
        const pointerId = event.pointerId;
        try { resizer.setPointerCapture(pointerId); } catch { /* synthetic event */ }

        const startX = event.clientX;
        const startWidth = currentRailWidth();
        const previousSaved = savedRailWidth;
        const narrow = isNarrow();
        const root = document.documentElement;
        let moved = false;

        const onMove = (moveEvent) => {
            if (moveEvent.pointerId !== pointerId || !activeDrag) return;
            const delta = moveEvent.clientX - startX;
            if (!moved && Math.abs(delta) < 2) return;
            moved = true;
            const studyW = narrow ? 0 : currentStudyWidth();
            const next = clampRailWidth(startWidth + delta, mainWidth(), studyW, narrow);
            savedRailWidth = next;
            root.style.setProperty('--ds-rail-w', `${next}px`);
            resizer.setAttribute('aria-valuenow', String(next));
            resizer.setAttribute('aria-valuetext', `${next} pixels wide`);
        };

        const finish = (commit) => {
            resizer.removeEventListener('pointermove', onMove);
            resizer.removeEventListener('pointerup', onUp);
            resizer.removeEventListener('pointercancel', onCancel);
            resizer.removeEventListener('lostpointercapture', onCancel);
            try { if (resizer.hasPointerCapture(pointerId)) resizer.releasePointerCapture(pointerId); } catch { /* ignore */ }
            if (!activeDrag) return;
            activeDrag = null;
            endDrag(resizer);
            if (commit && moved && savedRailWidth != null) {
                writeNumber(RAIL_WIDTH_KEY, savedRailWidth);
            } else if (!commit) {
                savedRailWidth = previousSaved;
            }
            syncResizers();
        };

        const onUp = (upEvent) => { if (upEvent.pointerId === pointerId) finish(true); };
        const onCancel = (cancelEvent) => { if (cancelEvent.pointerId === pointerId) finish(false); };

        beginDrag(resizer, 'x');
        activeDrag = { cancel: () => finish(false) };

        resizer.addEventListener('pointermove', onMove);
        resizer.addEventListener('pointerup', onUp);
        resizer.addEventListener('pointercancel', onCancel);
        resizer.addEventListener('lostpointercapture', onCancel);
    });

    resizer.addEventListener('dblclick', () => {
        if (isPhone()) return;
        savedRailWidth = null;
        writeNumber(RAIL_WIDTH_KEY, null);
        syncResizers();
        announce('Reading route width reset.');
    });

    resizer.addEventListener('keydown', (event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || isPhone()) return;
        if (event.key === 'Enter' || event.key === '0') {
            event.preventDefault();
            event.stopPropagation();
            savedRailWidth = null;
            writeNumber(RAIL_WIDTH_KEY, null);
            syncResizers();
            announce('Reading route width reset.');
            return;
        }
        const step = event.shiftKey ? KEY_STEP_X_BIG : KEY_STEP_X;
        const narrow = isNarrow();
        const mw = mainWidth();
        const sw = narrow ? 0 : currentStudyWidth();
        const current = currentRailWidth();
        let next = null;
        if (event.key === 'ArrowRight') next = clampRailWidth(current + step, mw, sw, narrow);
        else if (event.key === 'ArrowLeft') next = clampRailWidth(current - step, mw, sw, narrow);
        else if (event.key === 'Home') next = MIN_RAIL_WIDTH;
        else if (event.key === 'End') next = maxRailWidth(mw, sw, narrow);
        if (next == null) return;
        event.preventDefault();
        event.stopPropagation();
        savedRailWidth = next;
        writeNumber(RAIL_WIDTH_KEY, next);
        syncResizers();
    });
}

export function initResize(api) {
    if (api) sheetApi = api;
    savedStudyWidth = readNumber(STUDY_WIDTH_KEY);
    savedRailWidth = readNumber(RAIL_WIDTH_KEY);
    savedSheetHeight = readNumber(SHEET_HEIGHT_KEY);

    const studyResizer = $('#studyResizer');
    const railResizer = $('#railResizer');
    if (studyResizer) wireStudyResizer(studyResizer);
    if (railResizer) wireRailResizer(railResizer);

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && activeDrag) {
            event.preventDefault();
            activeDrag.cancel();
        }
    });

    const main = $('#main');
    if (main && typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(() => syncResizers()).observe(main);
    }
    window.addEventListener('resize', () => syncResizers());
    window.matchMedia('(max-width: 1179px)').addEventListener('change', () => syncResizers());
    window.matchMedia('(max-width: 760px)').addEventListener('change', () => syncResizers());

    syncResizers();
}
