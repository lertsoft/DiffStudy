import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import { createAPIApp } from '../src/api/server';
// @ts-expect-error - plain browser ESM module without TypeScript declarations
import {
    MIN_STUDY_WIDTH,
    MIN_CODE_WIDTH,
    MIN_RAIL_WIDTH,
    MAX_RAIL_WIDTH,
    MIN_SHEET_HEIGHT,
    SHEET_TOP_CLEARANCE,
    SHEET_CLOSE_THRESHOLD,
    maxStudyWidth,
    clampStudyWidth,
    maxRailWidth,
    clampRailWidth,
    clampSheetHeight,
    shouldCloseSheetOnRelease,
    initResize,
} from '../src/web/js/resize.js';

const repoRoot = resolve(import.meta.dir, '..');
const srcWeb = join(repoRoot, 'src', 'web');

describe('Web panel resizing math', () => {
    test('clampStudyWidth enforces minimum study width and reserves minimum code width', () => {
        expect(maxStudyWidth(1440, 300)).toBe(1440 - 300 - MIN_CODE_WIDTH);
        expect(clampStudyWidth(100, 1440, 300)).toBe(MIN_STUDY_WIDTH);
        expect(clampStudyWidth(640, 1440, 300)).toBe(640);
        expect(clampStudyWidth(1200, 1440, 300)).toBe(820);
        // Narrowing the rail gives Study more available width
        expect(clampStudyWidth(900, 1440, 200)).toBe(900);
        // Never goes below MIN_STUDY_WIDTH even on tiny widths
        expect(clampStudyWidth(250, 700, 300)).toBe(MIN_STUDY_WIDTH);
    });

    test('clampRailWidth enforces rail bounds and reserves room for code and study', () => {
        expect(clampRailWidth(120, 1440, 380, false)).toBe(MIN_RAIL_WIDTH);
        expect(clampRailWidth(600, 1440, 380, false)).toBe(MAX_RAIL_WIDTH);
        // If study is wide, rail max shrinks so code keeps MIN_CODE_WIDTH
        expect(maxRailWidth(1280, 700, false)).toBe(1280 - 700 - MIN_CODE_WIDTH);
        expect(clampRailWidth(400, 1280, 700, false)).toBe(260);
        // In narrow mode study is a bottom sheet, so only code width is reserved
        expect(maxRailWidth(1000, 0, true)).toBe(MAX_RAIL_WIDTH);
        expect(clampRailWidth(340, 1000, 0, true)).toBe(340);
    });

    test('clampSheetHeight bounds vertical sheet height between usable min and viewport top clearance', () => {
        const res = clampSheetHeight(500, 900, 132);
        expect(res.min).toBe(Math.max(MIN_SHEET_HEIGHT, 132 + 120));
        expect(res.max).toBe(900 - SHEET_TOP_CLEARANCE);
        expect(res.value).toBe(500);

        expect(clampSheetHeight(100, 900, 132).value).toBe(res.min);
        expect(clampSheetHeight(2000, 900, 132).value).toBe(res.max);
    });

    test('shouldCloseSheetOnRelease collapses only when dragged near the peek height', () => {
        expect(shouldCloseSheetOnRelease(132, 132)).toBe(true);
        expect(shouldCloseSheetOnRelease(132 + SHEET_CLOSE_THRESHOLD - 1, 132)).toBe(true);
        expect(shouldCloseSheetOnRelease(132 + SHEET_CLOSE_THRESHOLD, 132)).toBe(false);
        expect(shouldCloseSheetOnRelease(420, 132)).toBe(false);
    });
});

describe('Wide-layout Study drag', () => {
    test('dragging the Study handle horizontally resizes Study and ends the drag', () => {
        type Listener = (event: Record<string, unknown>) => void;
        const makeElement = (width = 0) => {
            const listeners: Record<string, Listener[]> = {};
            const classes = new Set<string>();
            const attrs: Record<string, string> = {};
            return {
                listeners,
                attrs,
                clientWidth: width,
                classList: {
                    add: (c: string) => classes.add(c),
                    remove: (c: string) => classes.delete(c),
                    contains: (c: string) => classes.has(c),
                },
                addEventListener: (type: string, fn: Listener) => { (listeners[type] ||= []).push(fn); },
                removeEventListener: (type: string, fn: Listener) => {
                    listeners[type] = (listeners[type] || []).filter((l) => l !== fn);
                },
                dispatch(type: string, event: Record<string, unknown>) {
                    for (const fn of [...(listeners[type] || [])]) fn({ preventDefault() {}, ...event });
                },
                setAttribute: (k: string, v: string) => { attrs[k] = v; },
                setPointerCapture() {},
                releasePointerCapture() {},
                hasPointerCapture: () => false,
                getBoundingClientRect: () => ({ width, height: 0 }),
            };
        };

        const cssVars: Record<string, string> = {};
        const resizer = makeElement();
        const elements: Record<string, ReturnType<typeof makeElement>> = {
            '#main': makeElement(1440),
            '#studyResizer': resizer,
            '#studyPanel': makeElement(380),
            '#routeRail': makeElement(300),
        };
        const rootClasses = new Set<string>();
        const g = globalThis as Record<string, unknown>;
        const saved = ['document', 'window', 'localStorage', 'getComputedStyle', 'ResizeObserver'].map((k) => [k, g[k]] as const);
        g.document = {
            querySelector: (sel: string) => elements[sel] ?? null,
            getElementById: () => null,
            addEventListener() {},
            documentElement: {
                dataset: {} as Record<string, string>,
                classList: {
                    add: (c: string) => rootClasses.add(c),
                    remove: (c: string) => rootClasses.delete(c),
                },
                style: {
                    setProperty: (k: string, v: string) => { cssVars[k] = v; },
                    removeProperty: (k: string) => { delete cssVars[k]; },
                },
            },
        };
        g.window = {
            innerWidth: 1440,
            innerHeight: 900,
            addEventListener() {},
            matchMedia: () => ({ matches: false, addEventListener() {} }),
        };
        g.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
        g.getComputedStyle = () => ({ getPropertyValue: () => '' });
        g.ResizeObserver = undefined;

        try {
            initResize();
            resizer.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 1000 });
            expect(rootClasses.has('is-resizing')).toBe(true);
            resizer.dispatch('pointermove', { pointerId: 1, clientX: 900 });
            expect(cssVars['--ds-study-w']).toBe('480px');
            resizer.dispatch('pointerup', { pointerId: 1 });
            expect(rootClasses.has('is-resizing')).toBe(false);
            expect(cssVars['--ds-study-w']).toBe('480px');
        } finally {
            for (const [k, v] of saved) g[k] = v;
        }
    });
});

describe('Web resize handles markup and serving', () => {
    test('index.html exposes accessible separator handles for Study and Route rail', () => {
        const html = readFileSync(join(srcWeb, 'index.html'), 'utf-8');
        expect(html).toContain('id="studyResizer"');
        expect(html).toContain('id="railResizer"');
        expect(html).toContain('aria-controls="stationPane studyPanel"');
        expect(html).toContain('aria-controls="routeRail stationPane"');
        expect(html).toContain('role="separator"');
    });

    test('API server serves /js/resize.js as JavaScript', async () => {
        const app = createAPIApp();
        const res = await app.request('/js/resize.js');
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type') || '').toContain('application/javascript');
    });
});
