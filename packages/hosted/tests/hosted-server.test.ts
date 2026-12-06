import { describe, test, expect } from 'bun:test';
import { createHostedApp } from '../src/server';
import { AiService, type AiRequest } from '../src/ai';
import { MemoryCache } from '../src/cache';
import { GitHubClient } from '../src/github';
import { DEFAULT_CACHE_TTLS, DEFAULT_CLIENT_IP_HEADERS, DEFAULT_LIMITS, type HostedConfig, type HostedLimits } from '../src/config';
import { Metrics, createLogger } from '../src/telemetry';

const SHA_HEAD = 'a'.repeat(40);
const SHA_BASE = 'b'.repeat(40);
const ORIGIN = 'http://localhost:8080';

const DIFF_BODY = [
    'diff --git a/src/one.ts b/src/one.ts',
    '--- a/src/one.ts',
    '+++ b/src/one.ts',
    '@@ -1,2 +1,2 @@',
    ' context',
    '-old',
    '+new',
    '',
].join('\n');

const REPO_JSON = {
    id: 99,
    name: 'repo',
    full_name: 'owner/repo',
    owner: { login: 'owner' },
    default_branch: 'main',
    description: 'A repository',
    private: false,
    stargazers_count: 3,
    size: 20,
    html_url: 'https://github.com/owner/repo',
};

const PULL_JSON = {
    number: 7,
    title: 'Improve things',
    body: 'Some **markdown**.',
    state: 'open',
    draft: false,
    user: { login: 'contributor' },
    base: { ref: 'main', sha: SHA_BASE },
    head: { ref: 'feature', sha: SHA_HEAD, repo: { full_name: 'owner/repo' } },
    changed_files: 1,
    additions: 1,
    deletions: 1,
    commits: 1,
    labels: [{ name: 'enhancement' }],
    html_url: 'https://github.com/owner/repo/pull/7',
};

const COMMIT_JSON = {
    sha: SHA_HEAD,
    commit: { message: 'Fix the thing\n\nDetails.', author: { name: 'Ada', date: '2024-01-01T00:00:00Z' } },
    author: { login: 'ada' },
    parents: [{ sha: SHA_BASE }],
};

interface StubRoute {
    status?: number;
    body?: unknown;
    headers?: Record<string, string>;
    /** Match only requests asking for this media type. */
    accept?: string;
}

type StubRoutes = Array<[RegExp, StubRoute]>;

/**
 * Route the fetch stub by URL shape and requested media type.
 *
 * Handlers legitimately fan out (repository metadata plus the diff), so call
 * ordering is an implementation detail. The media type matters because GitHub
 * serves both the pull request JSON and its unified diff from the same URL,
 * distinguished only by `Accept`.
 */
function routedFetch(routes: StubRoutes) {
    const calls: string[] = [];

    const impl = (async (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : input.url;
        const accept = new Headers(init?.headers ?? {}).get('accept') ?? '';
        calls.push(url);

        for (const [pattern, reply] of routes) {
            if (!pattern.test(url)) continue;
            if (reply.accept && !accept.includes(reply.accept)) continue;

            const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {});
            return new Response(body, { status: reply.status ?? 200, headers: reply.headers ?? {} });
        }
        return new Response('{"message":"Not Found"}', { status: 404 });
    }) as unknown as typeof fetch;

    return { impl, calls };
}

const ASSETS = {
    indexHtml: [
        '<!DOCTYPE html><html><head><title>{{TITLE}}</title>',
        '<meta name="description" content="{{DESCRIPTION}}">',
        '<link rel="canonical" href="{{CANONICAL}}">',
        '</head><body data-bootstrap="{{BOOTSTRAP}}"></body></html>',
    ].join(''),
    landingHtml: [
        '<!DOCTYPE html><html><head><title>{{TITLE}}</title>',
        '<meta name="description" content="{{DESCRIPTION}}">',
        '<link rel="canonical" href="{{CANONICAL}}">',
        '</head><body data-bootstrap="{{BOOTSTRAP}}">{{AUTH_ENABLED}}</body></html>',
    ].join(''),
    files: new Map([
        ['app.js', { body: 'export const x = 1;', contentType: 'text/javascript; charset=utf-8' }],
        ['landing.js', { body: 'export const l = 1;', contentType: 'text/javascript; charset=utf-8' }],
        ['styles.css', { body: 'body { color: red; }', contentType: 'text/css; charset=utf-8' }],
        ['landing.css', { body: 'body { color: blue; }', contentType: 'text/css; charset=utf-8' }],
        ['markdown.js', { body: 'export const y = 2;', contentType: 'text/javascript; charset=utf-8' }],
        ['rendering.js', { body: 'export const z = 3;', contentType: 'text/javascript; charset=utf-8' }],
    ]),
};

function makeConfig(limits: Partial<HostedLimits> = {}, overrides: Partial<HostedConfig> = {}): HostedConfig {
    return {
        publicHost: 'localhost:8080',
        publicScheme: 'http',
        port: 8080,
        bindHost: '127.0.0.1',
        isProduction: false,
        trustProxy: false,
        clientIpHeaders: DEFAULT_CLIENT_IP_HEADERS,
        trustedProxyHops: 1,
        limits: { ...DEFAULT_LIMITS, ...limits },
        cacheTtls: DEFAULT_CACHE_TTLS,
        metricsEnabled: false,
        logLevel: 'error',
        aiDisabledReason: 'not configured in tests',
        ...overrides,
    };
}

function makeApp(
    routes: StubRoutes = [],
    limits: Partial<HostedLimits> = {},
    overrides: Partial<HostedConfig> = {},
    ai?: AiService,
) {
    const config = makeConfig(limits, overrides);
    const cache = new MemoryCache();
    const metrics = new Metrics();
    const { impl, calls } = routedFetch(routes);

    const github = new GitHubClient({
        cache,
        cacheTtls: config.cacheTtls,
        timeoutMs: config.limits.githubTimeoutMs,
        maxDiffBytes: config.limits.maxUpstreamDiffBytes,
        maxJsonBytes: config.limits.maxUpstreamJsonBytes,
        maxFiles: config.limits.maxFiles,
        maxDiffLines: config.limits.maxDiffLines,
        maxFileDiffBytes: config.limits.maxFileDiffBytes,
        fetchImpl: impl,
    });

    const hosted = createHostedApp({
        config,
        cache,
        metrics,
        github,
        ai,
        assets: ASSETS,
        logger: createLogger({ level: 'error', write: () => {} }),
    });

    return { ...hosted, calls };
}

const get = (app: ReturnType<typeof makeApp>, path: string, init?: RequestInit) =>
    app.app.request(new Request(`${ORIGIN}${path}`, init));

const STANDARD_ROUTES: StubRoutes = [
    // Diff media type first: it is the narrower match on a shared URL.
    [/\/repos\/owner\/repo\/pulls\/7$/, { accept: 'vnd.github.diff', body: DIFF_BODY }],
    [/\/repos\/owner\/repo\/compare\//, { accept: 'vnd.github.diff', body: DIFF_BODY }],
    [/\/repos\/owner\/repo\/commits\/[a-f0-9]+$/, { accept: 'vnd.github.diff', body: DIFF_BODY }],
    [/\/repos\/owner\/repo\/pulls\/7$/, { body: PULL_JSON }],
    [/\/repos\/owner\/repo\/pulls\?/, { body: [PULL_JSON] }],
    [/\/repos\/owner\/repo\/commits\?/, { body: [COMMIT_JSON] }],
    [/\/repos\/owner\/repo\/commits\//, { body: COMMIT_JSON }],
    [/\/repos\/owner\/repo\/branches/, { body: [{ name: 'main', commit: { sha: SHA_HEAD }, protected: true }] }],
    [/\/repos\/owner\/repo$/, { body: REPO_JSON }],
];

describe('operational endpoints', () => {
    test('healthz reports status without requiring upstream calls', async () => {
        const app = makeApp();
        const response = await get(app, '/healthz');
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.status).toBe('ok');
        expect(body.aiEnabled).toBe(false);
        expect(app.calls).toHaveLength(0);
    });

    // Counters describe internal load and cost; they are not public by default.
    test('metrics are hidden unless explicitly enabled', async () => {
        expect((await get(makeApp(), '/metrics')).status).toBe(404);

        const enabled = makeApp([], {}, { metricsEnabled: true });
        expect((await get(enabled, '/metrics')).status).toBe(200);
    });

    test('every response carries a request id', async () => {
        const response = await get(makeApp(), '/healthz');
        expect(response.headers.get('x-request-id')).toMatch(/^[A-Za-z0-9_-]{8,}$/);
    });

    // Echoing arbitrary client text into every log line for a request would let
    // a caller forge or pollute log fields.
    test('an implausible inbound request id is replaced', async () => {
        for (const forged of ['x', 'has spaces', 'quote"injected', 'a'.repeat(200), 'inject{"level":"error"}']) {
            const response = await get(makeApp(), '/healthz', { headers: { 'x-request-id': forged } });
            expect(response.headers.get('x-request-id')).not.toBe(forged);
            expect(response.headers.get('x-request-id')).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
        }
    });

    test('a plausible inbound request id is preserved for tracing', async () => {
        const response = await get(makeApp(), '/healthz', {
            headers: { 'x-request-id': 'abc12345-trace' },
        });
        expect(response.headers.get('x-request-id')).toBe('abc12345-trace');
    });
});

describe('security headers', () => {
    test('a strict CSP with no third-party origins', async () => {
        const csp = (await get(makeApp(), '/')).headers.get('content-security-policy')!;

        expect(csp).toContain("default-src 'self'");
        expect(csp).toContain("script-src 'self'");
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp).toContain("object-src 'none'");
        expect(csp).toContain("base-uri 'none'");
        // Any of these would defeat the point of having a CSP at all.
        expect(csp).not.toContain('unsafe-inline');
        expect(csp).not.toContain('unsafe-eval');
    });

    test('MIME, framing, and referrer protections are set', async () => {
        const headers = (await get(makeApp(), '/')).headers;

        expect(headers.get('x-content-type-options')).toBe('nosniff');
        expect(headers.get('x-frame-options')).toBe('DENY');
        expect(headers.get('referrer-policy')).toBe('no-referrer');
        expect(headers.get('permissions-policy')).toContain('geolocation=()');
    });

    test('HSTS is production-only', async () => {
        expect((await get(makeApp(), '/')).headers.get('strict-transport-security')).toBeNull();

        const production = makeApp([], {}, { isProduction: true });
        expect((await get(production, '/')).headers.get('strict-transport-security'))
            .toContain('max-age=31536000');
    });
});

describe('CORS', () => {
    test('the configured origin is allowed', async () => {
        const response = await get(makeApp(), '/api/v1/meta', { headers: { origin: ORIGIN } });
        expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    });

    // Without this, any site could read a signed-in visitor's private diffs
    // once authentication exists.
    test('other origins get no allow header', async () => {
        for (const origin of ['https://evil.example', 'null', 'http://localhost:9999']) {
            const response = await get(makeApp(), '/api/v1/meta', { headers: { origin } });
            expect(response.headers.get('access-control-allow-origin')).toBeNull();
        }
    });
});

describe('/api/v1/meta', () => {
    test('advertises limits and AI availability', async () => {
        const body = await (await get(makeApp(), '/api/v1/meta')).json();

        expect(body.publicOrigin).toBe(ORIGIN);
        expect(body.ai.enabled).toBe(false);
        expect(body.limits.maxFiles).toBe(DEFAULT_LIMITS.maxFiles);
    });
});

describe('/api/v1/resolve', () => {
    test('resolves a GitHub URL to a hosted path', async () => {
        const response = await get(makeApp(), `/api/v1/resolve?url=${encodeURIComponent('https://github.com/facebook/react/pull/9')}`);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body).toMatchObject({ ok: true, path: '/facebook/react/pull/9' });
    });

    test('explains an unsupported URL instead of failing opaquely', async () => {
        const response = await get(makeApp(), `/api/v1/resolve?url=${encodeURIComponent('https://github.com/a/b/issues/1')}`);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.ok).toBe(false);
        expect(body.message).toContain('repository, pull request, commit');
    });

    test('an over-long input is refused', async () => {
        const response = await get(makeApp(), `/api/v1/resolve?url=${'x'.repeat(3000)}`);
        expect(response.status).toBe(413);
    });
});

describe('repository endpoints', () => {
    test('returns repository metadata', async () => {
        const response = await get(makeApp(STANDARD_ROUTES), '/api/v1/repos/owner/repo');
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.repo).toMatchObject({ fullName: 'owner/repo', defaultBranch: 'main' });
    });

    test('never exposes a private repository available to the server token', async () => {
        const privateRepo = { ...REPO_JSON, private: true };
        const app = makeApp([
            [/\/repos\/owner\/repo\/pulls\?/, { body: [PULL_JSON] }],
            [/\/repos\/owner\/repo$/, { body: privateRepo }],
        ]);

        const response = await get(app, '/api/v1/repos/owner/repo/pulls');
        expect(response.status).toBe(404);
        expect(app.calls.some((url) => url.includes('/pulls?'))).toBe(false);
    });

    // The numeric repository id is internal cache identity, not client data.
    test('the internal repository id is not exposed', async () => {
        const body = await (await get(makeApp(STANDARD_ROUTES), '/api/v1/repos/owner/repo')).json();
        expect(body.repo.id).toBeUndefined();
    });

    test('lists pull requests', async () => {
        const body = await (await get(makeApp(STANDARD_ROUTES), '/api/v1/repos/owner/repo/pulls')).json();
        expect(body.pulls[0]).toMatchObject({ number: 7, title: 'Improve things', labels: ['enhancement'] });
    });

    test('lists commits and branches', async () => {
        const app = makeApp(STANDARD_ROUTES);

        const commits = await (await get(app, '/api/v1/repos/owner/repo/commits')).json();
        expect(commits.commits[0]).toMatchObject({ sha: SHA_HEAD, title: 'Fix the thing' });

        const branches = await (await get(app, '/api/v1/repos/owner/repo/branches')).json();
        expect(branches.branches[0]).toMatchObject({ name: 'main', isDefault: true });
    });

    test('returns a pull request diff', async () => {
        const body = await (await get(makeApp(STANDARD_ROUTES), '/api/v1/repos/owner/repo/pulls/7/diff')).json();

        expect(body.pull.number).toBe(7);
        expect(body.summary).toEqual({ files: 1, additions: 1, deletions: 1 });
        expect(body.files[0].newFile).toBe('src/one.ts');
        expect(body.truncation.truncated).toBe(false);
        expect(body.highlights).toMatchObject({
            headline: expect.any(String),
            keyFiles: expect.any(Array),
            order: [0],
            flags: expect.any(Array),
        });
    });

    test('returns a commit diff', async () => {
        const body = await (await get(makeApp(STANDARD_ROUTES), `/api/v1/repos/owner/repo/commit/${SHA_HEAD}/diff`)).json();
        expect(body.commit.sha).toBe(SHA_HEAD);
        expect(body.files[0].newFile).toBe('src/one.ts');
    });

    // An abbreviated SHA is resolved before the diff is fetched, so the cache
    // key and the fetched content agree on one immutable identity.
    test('an abbreviated sha is resolved to a full sha', async () => {
        const app = makeApp(STANDARD_ROUTES);
        const body = await (await get(app, '/api/v1/repos/owner/repo/commit/aaaaaaa/diff')).json();

        expect(body.commit.sha).toBe(SHA_HEAD);
        expect(app.calls.some((url) => url.endsWith('/commits/aaaaaaa'))).toBe(true);
    });

    test('returns a compare diff and resolves both refs first', async () => {
        const app = makeApp(STANDARD_ROUTES);
        const body = await (await get(app, '/api/v1/repos/owner/repo/compare?base=main&head=feature')).json();

        expect(body.base.ref).toBe('main');
        expect(body.head.ref).toBe('feature');
        expect(body.highlights).toBeDefined();
        // The compare request itself must use SHAs, not the branch names.
        expect(app.calls.some((url) => url.includes(`/compare/${SHA_HEAD}...${SHA_HEAD}`))).toBe(true);
    });

    test('returns pull request neighbors', async () => {
        const body = await (await get(
            makeApp(STANDARD_ROUTES),
            '/api/v1/repos/owner/repo/neighbors?kind=pull&number=7',
        )).json();

        expect(body.kind).toBe('pull');
        expect(body.index).toBe(1);
        expect(body.total).toBe(1);
        expect(body.prev).toBeNull();
        expect(body.next).toBeNull();
    });

    test('returns commit neighbors', async () => {
        const body = await (await get(
            makeApp(STANDARD_ROUTES),
            `/api/v1/repos/owner/repo/neighbors?kind=commit&sha=${SHA_HEAD}`,
        )).json();

        expect(body.kind).toBe('commit');
        expect(body.index).toBe(1);
        expect(body.context.path).toContain('tab=commits');
    });

    test('returns branch neighbors and enforces the configured scan limit', async () => {
        const app = makeApp(STANDARD_ROUTES, { maxNeighborScan: 1, maxListLimit: 100 });
        const body = await (await get(
            app,
            '/api/v1/repos/owner/repo/neighbors?kind=branch&base=main&head=main',
        )).json();

        expect(body).toMatchObject({ kind: 'branch', index: 1, total: 1 });
        const listing = app.calls.find((url) => url.includes('/branches?'));
        expect(new URL(listing!).searchParams.get('per_page')).toBe('1');
    });

    test('uses the all-pulls list for a closed pull request', async () => {
        const closedPull = { ...PULL_JSON, state: 'closed' };
        const routes: StubRoutes = [
            [/\/repos\/owner\/repo\/pulls\/7$/, { body: closedPull }],
            [/\/repos\/owner\/repo\/pulls\?/, { body: [closedPull] }],
            [/\/repos\/owner\/repo$/, { body: REPO_JSON }],
        ];
        const app = makeApp(routes);

        const body = await (await get(
            app,
            '/api/v1/repos/owner/repo/neighbors?kind=pull&number=7',
        )).json();

        expect(body).toMatchObject({ kind: 'pull', index: 1 });
        const listing = app.calls.find((url) => url.includes('/pulls?'));
        expect(new URL(listing!).searchParams.get('state')).toBe('all');
    });

    test('falls back to a commit parent when the commit is outside the scan window', async () => {
        const oldSha = 'c'.repeat(40);
        const oldCommit = { ...COMMIT_JSON, sha: oldSha, parents: [{ sha: SHA_BASE }] };
        const routes: StubRoutes = [
            [new RegExp(`/repos/owner/repo/commits/${oldSha}$`), { body: oldCommit }],
            [/\/repos\/owner\/repo\/commits\?/, { body: [COMMIT_JSON] }],
            [/\/repos\/owner\/repo$/, { body: REPO_JSON }],
        ];

        const body = await (await get(
            makeApp(routes),
            `/api/v1/repos/owner/repo/neighbors?kind=commit&sha=${oldSha}`,
        )).json();

        expect(body.index).toBeNull();
        expect(body.next?.path).toBe(`/owner/repo/commit/${SHA_BASE}`);
    });

    test('rejects invalid neighbor kind', async () => {
        const response = await get(makeApp(STANDARD_ROUTES), '/api/v1/repos/owner/repo/neighbors?kind=issue');
        expect(response.status).toBe(400);
    });
});

/**
 * The shape behind every "compare with upstream" link: the head branch lives in a
 * contributor's fork, so it resolves nowhere in the base repository and the
 * compare request has to keep the `owner:ref` form.
 */
describe('cross-fork comparisons', () => {
    const FORK_SHA = 'b'.repeat(40);
    const FORK_COMMIT = { ...COMMIT_JSON, sha: FORK_SHA };

    const CROSS_FORK_ROUTES: StubRoutes = [
        [/\/repos\/owner\/repo\/compare\//, { accept: 'vnd.github.diff', body: DIFF_BODY }],
        [/\/repos\/contributor\/repo\/commits\/feature$/, { body: FORK_COMMIT }],
        [/\/repos\/owner\/repo\/commits\//, { body: COMMIT_JSON }],
        [/\/repos\/owner\/repo$/, { body: REPO_JSON }],
    ];

    test('resolves a qualified head against the fork', async () => {
        const app = makeApp(CROSS_FORK_ROUTES);
        const response = await get(
            app,
            '/api/v1/repos/owner/repo/compare?base=main&head=contributor%3Afeature',
        );
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.head.ref).toBe('contributor:feature');
        expect(body.head.commit.sha).toBe(FORK_SHA);
        expect(app.calls.some((url) => url.endsWith('/repos/contributor/repo/commits/feature'))).toBe(true);
    });

    // Sending the resolved SHA here is exactly the 404 this guards against.
    test('the compare request keeps the qualified refs', async () => {
        const app = makeApp(CROSS_FORK_ROUTES);
        await get(app, '/api/v1/repos/owner/repo/compare?base=main&head=contributor%3Afeature');

        const compare = app.calls.find((url) => url.includes('/compare/'));
        expect(compare).toContain('/repos/owner/repo/compare/main...contributor:feature');
        expect(compare).not.toContain(FORK_SHA);
    });

    /**
     * A renamed or deleted fork still has a qualifier naming it, and the ref may
     * well exist in the base repository. Falling back keeps those links working.
     */
    test('falls back to the base repository when the fork does not have the ref', async () => {
        const app = makeApp([
            [/\/repos\/owner\/repo\/compare\//, { accept: 'vnd.github.diff', body: DIFF_BODY }],
            [/\/repos\/contributor\/repo\/commits\/feature$/, { status: 404, body: { message: 'Not Found' } }],
            [/\/repos\/owner\/repo\/commits\//, { body: COMMIT_JSON }],
            [/\/repos\/owner\/repo$/, { body: REPO_JSON }],
        ]);

        const response = await get(
            app,
            '/api/v1/repos/owner/repo/compare?base=main&head=contributor%3Afeature',
        );
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.head.commit.sha).toBe(SHA_HEAD);
        expect(app.calls.some((url) => url.endsWith('/repos/owner/repo/commits/feature'))).toBe(true);
    });

    // A plain comparison stays on the SHA form, which is immutable and cacheable.
    test('a same-repository comparison still uses resolved shas', async () => {
        const app = makeApp(STANDARD_ROUTES);
        await get(app, '/api/v1/repos/owner/repo/compare?base=main&head=feature');

        const compare = app.calls.find((url) => url.includes('/compare/'));
        expect(compare).toContain(`/compare/${SHA_HEAD}...${SHA_HEAD}`);
    });
});

describe('input validation', () => {
    const cases: Array<[string, number]> = [
        ['/api/v1/repos/-bad/repo', 400],
        ['/api/v1/repos/owner/repo/pulls/0', 400],
        ['/api/v1/repos/owner/repo/pulls/abc', 400],
        ['/api/v1/repos/owner/repo/commit/xyz/diff', 400],
        ['/api/v1/repos/owner/repo/commits?limit=0', 400],
        ['/api/v1/repos/owner/repo/commits?limit=abc', 400],
        ['/api/v1/repos/owner/repo/pulls?state=bogus', 400],
        ['/api/v1/repos/owner/repo/compare?base=main', 400],
        ['/api/v1/repos/owner/repo/compare?base=-rf&head=main', 400],
        ['/api/v1/repos/owner/repo/commits?ref=has%20space', 400],
    ];

    for (const [path, status] of cases) {
        test(`${path} → ${status}`, async () => {
            const app = makeApp(STANDARD_ROUTES);
            const response = await get(app, path);
            expect(response.status).toBe(status);
            // Validation must happen before any upstream call is made.
            expect(app.calls.some((url) => url.includes('api.github.com/repos/-bad'))).toBe(false);
        });
    }

    // A traversal segment is normalized away by the router before matching, so
    // it lands on the API namespace's own 404 rather than reaching a handler.
    test('a traversal segment never reaches a handler', async () => {
        const app = makeApp(STANDARD_ROUTES);
        const response = await get(app, '/api/v1/repos/owner/..');

        expect(response.status).toBe(404);
        expect(app.calls).toHaveLength(0);
    });

    test('a list limit is clamped rather than trusted', async () => {
        const app = makeApp(STANDARD_ROUTES, { maxListLimit: 10 });
        await get(app, '/api/v1/repos/owner/repo/pulls?limit=9999');
        expect(app.calls.some((url) => url.includes('per_page=10'))).toBe(true);
    });

    // Hosted mode must never accept a filesystem path the way the local server does.
    test('a repo filesystem parameter is ignored', async () => {
        const app = makeApp(STANDARD_ROUTES);
        const response = await get(app, '/api/v1/repos/owner/repo?repo=/etc');

        expect(response.status).toBe(200);
        expect(app.calls.every((url) => !url.includes('/etc'))).toBe(true);
    });
});

describe('error responses', () => {
    test('an unknown repository is a clean 404 with an opaque body', async () => {
        const response = await get(makeApp([]), '/api/v1/repos/owner/missing');
        const body = await response.json();

        expect(response.status).toBe(404);
        expect(body.error.code).toBe('not_found');
        expect(body.error.requestId).toBeTruthy();
        expect(JSON.stringify(body)).not.toContain('api.github.com');
    });

    test('an upstream rate limit becomes 429 with retry-after', async () => {
        const routes: StubRoutes = [
            [/\/repos\/owner\/repo$/, {
                status: 403,
                body: { message: 'rate limit exceeded' },
                headers: { 'x-ratelimit-remaining': '0', 'retry-after': '30' },
            }],
        ];

        const response = await get(makeApp(routes), '/api/v1/repos/owner/repo');
        expect(response.status).toBe(429);
        expect(response.headers.get('retry-after')).toBe('30');
    });

    test('an unknown API route is a 404, not the SPA shell', async () => {
        const response = await get(makeApp(), '/api/v1/nope');
        expect(response.status).toBe(404);
        expect(response.headers.get('content-type')).toContain('application/json');
    });

    /**
     * The local CLI server in `src/api/server.ts` exposes working-tree diffs,
     * branch switching, and a `repo` filesystem parameter. Those are fine on a
     * developer's own machine and unacceptable in public, so none of them may
     * exist in the hosted API namespace.
     */
    test('the local server endpoints have no hosted equivalent', async () => {
        const localOnly = [
            '/api/v1/diff/local',
            '/api/v1/diff/staged',
            '/api/v1/branch/switch',
            '/api/v1/branches/switch',
            '/api/v1/explain',
            '/api/v1/mcp',
            '/api/v1/config',
        ];

        for (const path of localOnly) {
            const app = makeApp(STANDARD_ROUTES);

            for (const method of ['GET', 'POST'] as const) {
                const response = await get(app, path, {
                    method,
                    ...(method === 'POST'
                        ? { headers: { 'content-type': 'application/json' }, body: '{}' }
                        : {}),
                });

                expect(response.status).toBe(404);
                expect((await response.json()).error.code).toBe('not_found');
            }

            expect(app.calls).toHaveLength(0);
        }
    });
});

describe('rate limiting', () => {
    test('refuses read requests past the per-IP limit', async () => {
        const app = makeApp(STANDARD_ROUTES, { requestsPerMinutePerIp: 3 });

        for (let index = 0; index < 3; index++) {
            expect((await get(app, '/api/v1/meta')).status).toBe(200);
        }

        const refused = await get(app, '/api/v1/meta');
        expect(refused.status).toBe(429);
        expect(refused.headers.get('retry-after')).toBeTruthy();
    });

    test('rate limiting does not apply to health checks', async () => {
        const app = makeApp(STANDARD_ROUTES, { requestsPerMinutePerIp: 1 });
        await get(app, '/api/v1/meta');

        expect((await get(app, '/healthz')).status).toBe(200);
        expect((await get(app, '/healthz')).status).toBe(200);
    });
});

/**
 * Per-IP limits are only limits if the identity behind them cannot be chosen by
 * the caller. These drive the real middleware so a forged header is tested the
 * way an attacker would actually send it.
 */
describe('client identity behind a proxy', () => {
    /** What a proxy that appends to a preserved inbound header produces. */
    const forgedChain = (claimed: string) => ({ 'x-forwarded-for': `${claimed}, 203.0.113.7` });

    test('a rotating forwarded header cannot mint quota when no proxy is trusted', async () => {
        const app = makeApp(STANDARD_ROUTES, { requestsPerMinutePerIp: 2 });

        expect((await get(app, '/api/v1/meta', { headers: forgedChain('1.1.1.1') })).status).toBe(200);
        expect((await get(app, '/api/v1/meta', { headers: forgedChain('2.2.2.2') })).status).toBe(200);
        expect((await get(app, '/api/v1/meta', { headers: forgedChain('3.3.3.3') })).status).toBe(429);
    });

    test('a rotating left-most entry cannot mint quota behind a trusted proxy', async () => {
        const app = makeApp(
            STANDARD_ROUTES,
            { requestsPerMinutePerIp: 2 },
            { trustProxy: true, trustedProxyHops: 1 },
        );

        expect((await get(app, '/api/v1/meta', { headers: forgedChain('1.1.1.1') })).status).toBe(200);
        expect((await get(app, '/api/v1/meta', { headers: forgedChain('2.2.2.2') })).status).toBe(200);
        // All three are the same client as far as the proxy is concerned.
        expect((await get(app, '/api/v1/meta', { headers: forgedChain('3.3.3.3') })).status).toBe(429);
    });

    // One case per platform header the server is willing to believe.
    for (const header of DEFAULT_CLIENT_IP_HEADERS) {
        test(`a forged ${header} is ignored when no proxy is trusted`, async () => {
            const app = makeApp(STANDARD_ROUTES, { requestsPerMinutePerIp: 1 });

            expect((await get(app, '/api/v1/meta', { headers: { [header]: '1.1.1.1' } })).status).toBe(200);
            expect((await get(app, '/api/v1/meta', { headers: { [header]: '2.2.2.2' } })).status).toBe(429);
        });

        test(`${header} identifies distinct clients when the platform sets it`, async () => {
            const app = makeApp(STANDARD_ROUTES, { requestsPerMinutePerIp: 1 }, { trustProxy: true });

            expect((await get(app, '/api/v1/meta', { headers: { [header]: '1.1.1.1' } })).status).toBe(200);
            expect((await get(app, '/api/v1/meta', { headers: { [header]: '2.2.2.2' } })).status).toBe(200);
            // The same client twice is one bucket.
            expect((await get(app, '/api/v1/meta', { headers: { [header]: '1.1.1.1' } })).status).toBe(429);
        });

        // A platform header holds one verified address; a list means something
        // appended to it, so the guarantee is gone.
        test(`a list in ${header} is not treated as verified`, async () => {
            const app = makeApp(STANDARD_ROUTES, { requestsPerMinutePerIp: 1 }, { trustProxy: true });

            expect((await get(app, '/api/v1/meta', { headers: { [header]: '9.9.9.9, 1.1.1.1' } })).status).toBe(200);
            expect((await get(app, '/api/v1/meta', { headers: { [header]: '9.9.9.9, 2.2.2.2' } })).status).toBe(429);
        });
    }

    // A platform header the operator did not list is client input.
    test('an unlisted platform header does not identify a client', async () => {
        const app = makeApp(STANDARD_ROUTES, { requestsPerMinutePerIp: 1 }, { trustProxy: true });

        expect((await get(app, '/api/v1/meta', { headers: { 'x-real-ip': '1.1.1.1' } })).status).toBe(200);
        expect((await get(app, '/api/v1/meta', { headers: { 'x-real-ip': '2.2.2.2' } })).status).toBe(429);
    });

    test('a chain shorter than the configured hop count is not trusted', async () => {
        const app = makeApp(
            STANDARD_ROUTES,
            { requestsPerMinutePerIp: 1 },
            { trustProxy: true, trustedProxyHops: 2 },
        );

        expect((await get(app, '/api/v1/meta', { headers: { 'x-forwarded-for': '1.1.1.1' } })).status).toBe(200);
        expect((await get(app, '/api/v1/meta', { headers: { 'x-forwarded-for': '2.2.2.2' } })).status).toBe(429);
    });

    test('distinct clients seen by a trusted proxy keep separate buckets', async () => {
        const app = makeApp(
            STANDARD_ROUTES,
            { requestsPerMinutePerIp: 1 },
            { trustProxy: true, trustedProxyHops: 1 },
        );

        expect((await get(app, '/api/v1/meta', { headers: { 'x-forwarded-for': '1.1.1.1' } })).status).toBe(200);
        expect((await get(app, '/api/v1/meta', { headers: { 'x-forwarded-for': '2.2.2.2' } })).status).toBe(200);
        expect((await get(app, '/api/v1/meta', { headers: { 'x-forwarded-for': '1.1.1.1' } })).status).toBe(429);
    });

    // Notation is not identity: switching representation must not reset a limit.
    test('address notation does not create a second identity', async () => {
        const app = makeApp(STANDARD_ROUTES, { requestsPerMinutePerIp: 1 }, { trustProxy: true });

        expect((await get(app, '/api/v1/meta', { headers: { 'fly-client-ip': '1.2.3.4' } })).status).toBe(200);
        expect((await get(app, '/api/v1/meta', { headers: { 'fly-client-ip': '::ffff:1.2.3.4' } })).status).toBe(429);
    });
});

describe('AI endpoint', () => {
    test('returns 503 when AI is not configured', async () => {
        const response = await get(makeApp(STANDARD_ROUTES), '/api/v1/ai', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'explain', target: { kind: 'commit', owner: 'owner', repo: 'repo', sha: SHA_HEAD } }),
        });

        expect(response.status).toBe(503);
        expect((await response.json()).error.code).toBe('ai_unavailable');
    });

    test('returns 503 for highlights action when AI is not configured', async () => {
        const response = await get(makeApp(STANDARD_ROUTES), '/api/v1/ai', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'highlights', target: { kind: 'commit', owner: 'owner', repo: 'repo', sha: SHA_HEAD } }),
        });

        expect(response.status).toBe(503);
        expect((await response.json()).error.code).toBe('ai_unavailable');
    });

    test('runs enabled highlights with deterministic file ordering', async () => {
        let received: AiRequest | undefined;
        const ai = {
            enabled: true,
            run: async (request: AiRequest) => {
                received = request;
                return {
                    action: request.action,
                    answer: '**Important source change**',
                    model: 'test-model',
                    cached: false,
                    budget: {
                        includedFiles: request.diffs.length,
                        omittedFiles: 0,
                        partialFiles: 0,
                        bytes: 100,
                        truncated: false,
                    },
                };
            },
            quotaFor: () => ({ remaining: 4, limit: 5, resetMs: 1_000 }),
            spendSnapshot: () => null,
        } as unknown as AiService;
        const app = makeApp(STANDARD_ROUTES, {}, {}, ai);

        const response = await get(app, '/api/v1/ai', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                action: 'highlights',
                target: { kind: 'commit', owner: 'owner', repo: 'repo', sha: SHA_HEAD },
            }),
        });
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body).toMatchObject({
            action: 'highlights',
            answer: '**Important source change**',
            quota: { remaining: 4 },
        });
        expect(received?.fileOrder).toEqual([0]);
        expect(received?.diffs[0].newFile).toBe('src/one.ts');
    });

    /**
     * Without the request signal, a visitor who navigates away leaves the model
     * call holding a global concurrency slot and spending the operator's budget
     * until the provider timeout fires.
     */
    test('the request signal is handed to the AI service', async () => {
        let received: AiRequest | undefined;
        const ai = {
            enabled: true,
            run: async (request: AiRequest) => {
                received = request;
                return {
                    action: request.action,
                    answer: 'ok',
                    model: 'test-model',
                    cached: false,
                    budget: { includedFiles: 1, omittedFiles: 0, partialFiles: 0, truncated: false },
                };
            },
            quotaFor: () => ({ remaining: 1, limit: 5, resetMs: 1_000 }),
            spendSnapshot: () => null,
        } as unknown as AiService;

        const controller = new AbortController();
        const app = makeApp(STANDARD_ROUTES, {}, {}, ai);
        const response = await get(app, '/api/v1/ai', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                action: 'explain',
                target: { kind: 'commit', owner: 'owner', repo: 'repo', sha: SHA_HEAD },
            }),
            signal: controller.signal,
        });

        expect(response.status).toBe(200);
        expect(received?.signal).toBeInstanceOf(AbortSignal);
        expect(received?.signal?.aborted).toBe(false);

        // The signal is the live request's, not a detached one.
        controller.abort();
        expect(received?.signal?.aborted).toBe(true);
    });

    test('a disconnect while the model runs releases the request', async () => {
        let observed: AbortSignal | undefined;
        const ai = {
            enabled: true,
            run: async (request: AiRequest) => {
                observed = request.signal;
                await new Promise<void>((resolve) => {
                    request.signal?.addEventListener('abort', () => resolve(), { once: true });
                });
                throw new HostedError('timeout', { logDetail: 'client disconnected' });
            },
            quotaFor: () => ({ remaining: 1, limit: 5, resetMs: 1_000 }),
            spendSnapshot: () => null,
        } as unknown as AiService;

        const controller = new AbortController();
        const app = makeApp(STANDARD_ROUTES, {}, {}, ai);
        const pending = get(app, '/api/v1/ai', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                action: 'explain',
                target: { kind: 'commit', owner: 'owner', repo: 'repo', sha: SHA_HEAD },
            }),
            signal: controller.signal,
        }).then((response) => response, (error: unknown) => error);

        // Give the handler time to fetch the diff and reach the model call.
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 5));
        controller.abort();
        await pending;

        expect(observed?.aborted).toBe(true);
    });

    // The reason AI is off can name an environment variable; that is for logs.
    test('the disabled reason is not sent to the client', async () => {
        const response = await get(makeApp(STANDARD_ROUTES), '/api/v1/ai', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'explain', target: { kind: 'commit', owner: 'owner', repo: 'repo', sha: SHA_HEAD } }),
        });

        expect(JSON.stringify(await response.json())).not.toContain('not configured in tests');
    });
});

describe('SPA shell', () => {
    test('serves HTML for a supported route', async () => {
        const response = await get(makeApp(), '/facebook/react/pull/9');
        const html = await response.text();

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/html');
        expect(html).toContain('facebook/react #9');
    });

    // A static shell cannot give a crawler or a chat unfurl a per-route title.
    test('renders route-specific metadata', async () => {
        const commit = await (await get(makeApp(), `/owner/repo/commit/${SHA_HEAD}`)).text();
        expect(commit).toContain(`owner/repo@${SHA_HEAD.slice(0, 7)}`);
        expect(commit).toContain(`<link rel="canonical" href="${ORIGIN}/owner/repo/commit/${SHA_HEAD}">`);

        const home = await (await get(makeApp(), '/')).text();
        expect(home).toContain('Understand any GitHub change');
        expect(home).toContain('authEnabled');
    });

    test('an unsupported route returns 404 but still renders the app', async () => {
        const response = await get(makeApp(), '/owner/repo/issues/1');
        const html = await response.text();

        expect(response.status).toBe(404);
        expect(html).toContain('unsupported');
    });

    // Route values reach the document, so they must be escaped even though the
    // router already validated them.
    test('metadata is HTML-escaped', async () => {
        const response = await get(makeApp(), '/owner/repo/compare/main...%22%3E%3Cscript%3E');
        const html = await response.text();

        expect(html).not.toContain('<script>alert');
        expect(html).not.toContain('"><script>');
    });

    test('serves the client assets with correct content types', async () => {
        const app = makeApp();

        const script = await get(app, '/assets/app.js');
        expect(script.headers.get('content-type')).toContain('text/javascript');

        const rendering = await get(app, '/assets/rendering.js');
        expect(rendering.headers.get('content-type')).toContain('text/javascript');

        const styles = await get(app, '/assets/styles.css');
        expect(styles.headers.get('content-type')).toContain('text/css');
    });

    /**
     * A long cache lifetime is only safe on a URL that changes with the bytes.
     * These two rules are what let a deploy actually reach a returning visitor.
     */
    test('a versioned asset URL is cached forever and an unversioned one is not', async () => {
        const app = makeApp();

        const versioned = await get(app, '/assets/app.js?v=abc123');
        expect(versioned.headers.get('cache-control')).toContain('immutable');

        const bare = await get(app, '/assets/app.js');
        expect(bare.headers.get('cache-control')).not.toContain('immutable');
        expect(bare.headers.get('cache-control')).toContain('max-age=60');
    });

    test('serves robots.txt with the canonical sitemap', async () => {
        const response = await get(makeApp(), '/robots.txt');
        expect(await response.text()).toContain(`${ORIGIN}/sitemap.xml`);
    });

    test('serves the sitemap advertised by robots.txt', async () => {
        const response = await get(makeApp(), '/sitemap.xml');
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('application/xml');
        const xml = await response.text();
        expect(xml).toContain(`<loc>${ORIGIN}/</loc>`);
        expect(xml).toContain(`<loc>${ORIGIN}/docs</loc>`);
    });
});

describe('asset versioning', () => {
    // Built from the real files on disk rather than the test bundle, because the
    // versioning happens while those files are loaded.
    const realApp = () => createHostedApp({
        config: makeConfig(),
        cache: new MemoryCache(),
        logger: createLogger({ level: 'error', write: () => {} }),
        github: new GitHubClient({
            cache: new MemoryCache(),
            cacheTtls: DEFAULT_CACHE_TTLS,
            timeoutMs: 1_000,
            maxDiffBytes: 1024,
            maxJsonBytes: 8 * 1024 * 1024,
            maxFiles: 10,
            maxDiffLines: 100,
            maxFileDiffBytes: 1024,
            fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
        }),
    });

    const request = (app: ReturnType<typeof createHostedApp>, path: string) =>
        app.app.request(new Request(`${ORIGIN}${path}`));

    test('the HTML references a versioned script and stylesheet', async () => {
        const html = await (await request(realApp(), '/facebook/react')).text();

        expect(html).toMatch(/\/assets\/app\.js\?v=[0-9a-f]{12}/);
        expect(html).toMatch(/\/assets\/styles\.css\?v=[0-9a-f]{12}/);
    });

    test('links to the public guide and serves its versioned assets', async () => {
        const app = realApp();
        for (const path of ['/', '/facebook/react']) {
            expect(await (await request(app, path)).text()).toContain('href="/docs"');
        }

        const guide = await request(app, '/docs');
        expect(guide.status).toBe(200);
        expect(guide.headers.get('content-security-policy')).toContain("script-src 'self'");
        const html = await guide.text();
        expect(html).toContain('data-edition="hosted"');

        const trailing = await request(app, '/docs/');
        expect(trailing.status).toBe(301);
        expect(trailing.headers.get('location')).toBe('/docs');

        const paths = html.match(/\/assets\/guide\.(?:js|css)\?v=[0-9a-f]{12}/g) ?? [];
        expect(paths).toHaveLength(2);
        for (const path of paths) {
            const asset = await request(app, path);
            expect(asset.status).toBe(200);
            expect(asset.headers.get('cache-control')).toContain('immutable');
            expect(asset.headers.get('content-type')).toMatch(/^text\/(javascript|css)/);
        }
    });

    // Module imports inside app.js also have to be versioned, or a helper change
    // never reaches a visitor holding a cached app.js.
    test('module imports inside the script are versioned too', async () => {
        const script = await (await request(realApp(), '/assets/app.js')).text();
        expect(script).toMatch(/\.\/markdown\.js\?v=[0-9a-f]{12}/);
        expect(script).toMatch(/\.\/rendering\.js\?v=[0-9a-f]{12}/);
    });

    test('the version changes only when the bytes change', async () => {
        const first = await (await request(realApp(), '/facebook/react')).text();
        const second = await (await request(realApp(), '/facebook/react')).text();

        const version = (html: string) => html.match(/\/assets\/app\.js\?v=([0-9a-f]{12})/)?.[1];
        expect(version(first)).toBe(version(second));
        expect(version(first)).toBeTruthy();
    });
});

describe('request body limits', () => {
    test('a body past the limit is refused', async () => {
        const app = makeApp(STANDARD_ROUTES, { maxRequestBodyBytes: 100 }, {
            ai: {
                provider: 'openai',
                model: 'gpt-4o-mini',
                config: { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'k', useCLI: false },
            },
        });

        const response = await get(app, '/api/v1/ai', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'ask', question: 'x'.repeat(500), target: {} }),
        });

        expect(response.status).toBe(413);
    });

    test('a streamed body is stopped without relying on content-length', async () => {
        const app = makeApp(STANDARD_ROUTES, { maxRequestBodyBytes: 100 }, {
            ai: {
                provider: 'openai',
                model: 'gpt-4o-mini',
                config: { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'k', useCLI: false },
            },
        });
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encoder.encode('{"padding":"'));
                controller.enqueue(encoder.encode('x'.repeat(200)));
                controller.enqueue(encoder.encode('"}'));
                controller.close();
            },
        });
        const request = new Request(`${ORIGIN}/api/v1/ai`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: stream,
        });

        expect(request.headers.get('content-length')).toBeNull();
        expect((await app.app.request(request)).status).toBe(413);
    });

    test('malformed JSON is a 400', async () => {
        const app = makeApp(STANDARD_ROUTES, {}, {
            ai: {
                provider: 'openai',
                model: 'gpt-4o-mini',
                config: { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'k', useCLI: false },
            },
        });

        const response = await get(app, '/api/v1/ai', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{not json',
        });

        expect(response.status).toBe(400);
    });
});
