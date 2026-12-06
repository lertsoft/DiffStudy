/**
 * Tests for the DiffStudy Web UI assets: the in-app Guide, its visuals and samples,
 * the Demo PR fixture, the guided tour, and how the API serves them.
 */
import { describe, test, expect } from 'bun:test';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join, resolve, dirname } from 'path';
import vm from 'vm';
import { createAPIApp } from '../src/api/server';
import { SKILL_REGISTRY, detectDiffSignals } from '@diffstudy/shared/skills';
import { isKnownCommand } from '../src/cli/slashCommands';
import type { ParsedDiff } from '@diffstudy/shared/git/parser';

const repoRoot = resolve(import.meta.dir, '../../..');
const srcWeb = resolve(import.meta.dir, '../src/web');

interface GuideSection {
    id: string;
    title: string;
    summary: string;
    kind?: string;
    keywords?: string[];
    visual?: { src: string; alt: string };
    visuals?: Array<{ src: string; alt: string }>;
    video?: { src: string; poster?: string };
    screenshots?: Array<{ src: string; alt: string }>;
    highlights?: Array<{ title: string; body: string }>;
    triggers?: Array<{ surface: string; how: string }>;
    commands?: Array<{ label: string; code: string }>;
}

interface TourStep {
    selector: string;
    fallback?: string;
    title: string;
    body: string;
}

interface TutorialTrack {
    id: string;
    title: string;
    duration: string;
    steps: TourStep[];
}

interface DemoEntry {
    id: string;
    title: string;
    video: string;
    poster: string;
}

function loadGuideData(): {
    sections: GuideSection[];
    tourSteps: TourStep[];
    tutorials: TutorialTrack[];
    demos: DemoEntry[];
    screenshots: Array<{ src: string; alt: string }>;
} {
    const code = readFileSync(join(srcWeb, 'guide', 'guide-data.js'), 'utf-8');
    const sandbox: { window: Record<string, unknown> } = { window: {} };
    vm.runInNewContext(code, sandbox);
    return sandbox.window.DIFFSTUDY_GUIDE_DATA as {
        sections: GuideSection[];
        tourSteps: TourStep[];
        tutorials: TutorialTrack[];
        demos: DemoEntry[];
        screenshots: Array<{ src: string; alt: string }>;
    };
}

interface FixtureArtifact {
    name: string;
    url: string;
    kind: string;
    skillId?: string;
    label: string;
}

function loadFixture(): {
    diff: { target: { kind: string }; scope: string; stats: { files: number; additions: number; deletions: number }; files: ParsedDiff[] };
    artifacts: FixtureArtifact[];
} {
    return JSON.parse(readFileSync(join(srcWeb, 'guide', 'demo-fixture.json'), 'utf-8'));
}

const SLASH_COMMANDS = [
    '/explain', '/check', '/study', '/diagram', '/quiz', '/security-check', '/state-check', '/review', '/summary',
    '/export', '/library', '/history', '/local', '/staged', '/compare', '/web', '/config', '/update', '/skills',
    '/guide', '/help', '/clear', '/end',
];

describe('In-app Guide data & assets', () => {
    const guideData = loadGuideData();
    const fullText = JSON.stringify(guideData);

    test('documents every bundled DiffStudy skill by id and command', () => {
        const lower = fullText.toLowerCase();
        for (const skill of SKILL_REGISTRY) {
            expect(lower).toContain(skill.id.toLowerCase());
            expect(lower).toContain(skill.command.toLowerCase());
        }
    });

    test('lists every current slash command, and each one is known to the CLI', () => {
        for (const command of SLASH_COMMANDS) {
            expect(fullText).toContain(command);
            expect(isKnownCommand(command)).toBe(true);
        }
    });

    test('uses no retired commands, flags or keys', () => {
        const retired = [
            /diffstudy (local|commit|branch|anatomy|tutor|artifacts)\b/,
            /--branch\b/,
            /\/tutor-end\b/,
            /\/tutor\b/,
            /\/anatomy\b/,
            /\bWASD\b/i,
            /\b[wW]\s*\/\s*[sS]\b/,
            /\b[aA]\s*\/\s*[dD]\b/,
        ];
        for (const pattern of retired) {
            expect(fullText).not.toMatch(pattern);
        }
    });

    test('every referenced visual, screenshot and demo video exists in src/web', () => {
        const referenced = new Set<string>();
        for (const s of guideData.sections) {
            if (s.visual?.src) referenced.add(s.visual.src);
            for (const v of s.visuals || []) referenced.add(v.src);
            if (s.video?.src) referenced.add(s.video.src);
            if (s.video?.poster) referenced.add(s.video.poster);
            for (const shot of s.screenshots || []) referenced.add(shot.src);
        }
        for (const demo of guideData.demos) {
            referenced.add(demo.video);
            referenced.add(demo.poster);
        }
        for (const shot of guideData.screenshots) referenced.add(shot.src);

        expect(guideData.demos.length).toBeGreaterThanOrEqual(5);
        expect(guideData.screenshots.length).toBeGreaterThanOrEqual(9);
        expect(referenced.size).toBeGreaterThanOrEqual(16);

        for (const urlPath of referenced) {
            expect(urlPath.startsWith('/guide/')).toBe(true);
            const filePath = join(srcWeb, urlPath.slice(1));
            expect(existsSync(filePath)).toBe(true);
            expect(statSync(filePath).size).toBeGreaterThan(200);
        }
    });

    test('interactive tutorial tracks and tour steps target ids that exist in index.html', () => {
        const html = readFileSync(join(srcWeb, 'index.html'), 'utf-8');
        expect(guideData.tourSteps.length).toBeGreaterThanOrEqual(5);
        expect(guideData.tutorials.length).toBeGreaterThanOrEqual(3);
        const allSteps = [...guideData.tourSteps, ...guideData.tutorials.flatMap((t) => t.steps)];
        for (const step of allSteps) {
            for (const selector of [step.selector, step.fallback].filter((s): s is string => Boolean(s))) {
                expect(selector).toMatch(/^#[A-Za-z][\w-]*$/);
                expect(html).toContain(`id="${selector.slice(1)}"`);
            }
        }
    });
});

describe('Demo PR fixture', () => {
    const fixture = loadFixture();

    test('the diff triggers both security and state-machine signals', () => {
        const kinds = detectDiffSignals(fixture.diff.files).map((s) => s.kind);
        expect(kinds).toContain('security');
        expect(kinds).toContain('state');
    });

    test('the diff matches the /diff response shape and its stats add up', () => {
        expect(fixture.diff.target.kind).toBeTruthy();
        expect(typeof fixture.diff.scope).toBe('string');
        expect(fixture.diff.stats.files).toBe(fixture.diff.files.length);
        expect(fixture.diff.stats.additions).toBe(fixture.diff.files.reduce((n, f) => n + f.additions, 0));
        expect(fixture.diff.stats.deletions).toBe(fixture.diff.files.reduce((n, f) => n + f.deletions, 0));
        for (const file of fixture.diff.files) {
            expect(Array.isArray(file.hunks)).toBe(true);
            expect(typeof file.newFile).toBe('string');
        }
    });

    test('sample artifacts are list entries whose files exist', () => {
        expect(fixture.artifacts.length).toBeGreaterThanOrEqual(1);
        for (const artifact of fixture.artifacts) {
            expect(artifact.name).toBeTruthy();
            expect(artifact.label).toBeTruthy();
            expect(artifact.url.startsWith('/guide/samples/')).toBe(true);
            expect(existsSync(join(srcWeb, artifact.url.slice(1)))).toBe(true);
        }
    });
});

describe('Web UI modules', () => {
    test('index.html loads the guide scripts and the app module', () => {
        const html = readFileSync(join(srcWeb, 'index.html'), 'utf-8');
        expect(html).toContain('src="/guide/guide-data.js"');
        expect(html).toContain('<script type="module" src="/guide/guide.js"></script>');
        expect(html).toMatch(/<script type="module" src="\/app\.js"><\/script>/);
        expect(html).not.toMatch(/https?:\/\/(fonts\.googleapis|cdn\.|unpkg|cdnjs)/);
    });

    test('the Guide opens modal dialogs through the shared shell', () => {
        const guide = readFileSync(join(srcWeb, 'guide', 'guide.js'), 'utf-8');
        expect(guide).toContain("import { closeDialogs, showDialog } from '../js/shell.js'");
        expect(guide).not.toMatch(/\.showModal\(/);
    });

    test('every relative module import resolves to a file', () => {
        const files = [join(srcWeb, 'app.js'), join(srcWeb, 'guide', 'guide.js'), ...readdirSync(join(srcWeb, 'js')).filter((f) => f.endsWith('.js')).map((f) => join(srcWeb, 'js', f))];
        for (const file of files) {
            const code = readFileSync(file, 'utf-8');
            for (const match of code.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) {
                expect(existsSync(join(dirname(file), match[1]))).toBe(true);
            }
        }
    });
});

describe('API server /guide routes', () => {
    const app = createAPIApp();

    test('serves /guide HTML, /guide/* assets and the app modules with expected MIME types', async () => {
        const checks: Array<[string, string]> = [
            ['/guide', 'text/html'],
            ['/guide/guide-data.js', 'application/javascript'],
            ['/guide/guide.js', 'application/javascript'],
            ['/guide/guide.css', 'text/css'],
            ['/guide/demo-fixture.json', 'application/json'],
            ['/guide/visuals/01-architecture-isometric.svg', 'image/svg+xml'],
            ['/guide/visuals/02-workspace-anatomy.svg', 'image/svg+xml'],
            ['/guide/visuals/07-reading-route-stations.svg', 'image/svg+xml'],
            ['/guide/visuals/08-library-and-artifacts.svg', 'image/svg+xml'],
            ['/guide/visuals/09-ai-app-brief-loop.svg', 'image/svg+xml'],
            ['/guide/screenshots/01-workspace-overview.png', 'image/png'],
            ['/guide/demos/demo-premerge-check.webm', 'video/webm'],
            ['/guide/samples/study-guide-sample.html', 'text/html'],
            ['/app.js', 'application/javascript'],
            ['/js/route.js', 'application/javascript'],
            ['/styles.css', 'text/css'],
        ];

        for (const [path, expectedType] of checks) {
            const res = await app.request(path);
            expect(res.status).toBe(200);
            expect(res.headers.get('Content-Type') || '').toContain(expectedType);
        }
    });

    test('rejects path traversal on /guide/*', async () => {
        const res = await app.request('/guide/%2e%2e/%2e%2e/%2e%2e/package.json');
        expect([400, 403, 404]).toContain(res.status);
        const body = await res.text();
        expect(body).not.toContain('"diffstudy"');

        const nested = await app.request('/guide/visuals/..%2f..%2f..%2fpackage.json');
        expect([400, 403]).toContain(nested.status);
    });
});

function walkMarkdownFiles(dir: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) files.push(...walkMarkdownFiles(full));
        else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full);
    }
    return files;
}

describe('README, tutorials and documentation', () => {
    const docFiles = [join(repoRoot, 'README.md'), ...walkMarkdownFiles(join(repoRoot, 'docs'))];
    const userFacingDocFiles = docFiles.filter((file) => !file.includes(`${join('docs', 'specs')}`));

    test('DiffStudy_Demo.gif exists and stays compact (< 6 MB)', () => {
        const gifPath = join(repoRoot, 'DiffStudy_Demo.gif');
        expect(existsSync(gifPath)).toBe(true);
        const size = statSync(gifPath).size;
        expect(size).toBeGreaterThan(50 * 1024);
        expect(size).toBeLessThan(6 * 1024 * 1024);
    });

    test('ships doc hub, tutorials and reference guides', () => {
        const required = [
            'docs/README.md',
            'docs/tutorials/01-review-a-branch.md',
            'docs/tutorials/02-understand-unfamiliar-code.md',
            'docs/tutorials/03-use-with-your-ai-app.md',
            'docs/tutorials/04-terminal-and-cli-workflows.md',
            'docs/guides/providers-and-security.md',
            'docs/guides/skills-and-routing.md',
        ];
        for (const rel of required) {
            expect(existsSync(join(repoRoot, rel))).toBe(true);
        }
    });

    test('every relative link and image in README.md and docs/ resolves on disk', () => {
        for (const file of docFiles) {
            const content = readFileSync(file, 'utf-8').replace(/```[\s\S]*?```/g, '');
            const matches = content.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g);
            for (const match of matches) {
                const rawTarget = match[1];
                if (/^(https?:|mailto:|#)/i.test(rawTarget)) continue;
                const cleanTarget = rawTarget.split('#')[0].split('?')[0];
                if (!cleanTarget) continue;
                const resolved = resolve(dirname(file), cleanTarget);
                expect(existsSync(resolved)).toBe(true);
            }
        }
    });

    test('README and user docs use no retired commands, flags or keys', () => {
        const retired = [
            /diffstudy (local|commit|branch|anatomy|tutor|artifacts)\b/,
            /--branch\b/,
            /\/tutor-end\b/,
            /\/tutor\b/,
            /\/anatomy\b/,
            /\bWASD\b/i,
            /\b[wW]\s*\/\s*[sS]\b/,
            /\b[aA]\s*\/\s*[dD]\b/,
        ];
        for (const file of userFacingDocFiles) {
            const content = readFileSync(file, 'utf-8');
            for (const pattern of retired) {
                expect(content).not.toMatch(pattern);
            }
        }
    });
});
