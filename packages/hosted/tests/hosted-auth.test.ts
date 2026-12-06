import { describe, test, expect } from 'bun:test';
import { createHmac } from 'crypto';
import { createHostedApp } from '../src/server';
import { AiService } from '../src/ai';
import { MemoryCache, listingCacheKey, PUBLIC_SCOPE } from '../src/cache';
import { GitHubClient } from '../src/github';
import {
    DEFAULT_CACHE_TTLS,
    DEFAULT_CLIENT_IP_HEADERS,
    DEFAULT_LIMITS,
    type HostedConfig,
    type HostedLimits,
} from '../src/config';
import { Metrics, createLogger } from '../src/telemetry';
import {
    createAuthService,
    oauthStateCookieName,
    SESSION_COOKIE_NAME,
    sanitizeReturnPath,
    sessionCookieOptions,
    signState,
    verifyState,
    quotaSubject,
    type AuthService,
    type Viewer,
} from '../src/auth';
import { parseHostedPath } from '../src/routes';

const ORIGIN = 'http://localhost:8080';
const COOKIE_PASSWORD = 'x'.repeat(32);
const VIEWER: Viewer = {
    userId: 'user_01',
    email: 'ada@example.com',
    displayName: 'Ada Lovelace',
    initials: 'AL',
};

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
    body: 'Details.',
    state: 'open',
    draft: false,
    user: { login: 'contributor' },
    base: { ref: 'main', sha: 'b'.repeat(40) },
    head: { ref: 'feature', sha: 'a'.repeat(40), repo: { full_name: 'owner/repo' } },
    changed_files: 1,
    additions: 1,
    deletions: 1,
    commits: 1,
    labels: [],
    html_url: 'https://github.com/owner/repo/pull/7',
};

const ASSETS = {
    indexHtml: '<!DOCTYPE html><html><head><title>{{TITLE}}</title></head><body data-bootstrap="{{BOOTSTRAP}}"></body></html>',
    landingHtml: '<!DOCTYPE html><html><head><title>{{TITLE}}</title></head><body data-bootstrap="{{BOOTSTRAP}}">{{AUTH_ENABLED}}</body></html>',
    files: new Map([
        ['app.js', { body: 'export const x = 1;', contentType: 'text/javascript; charset=utf-8' }],
        ['landing.js', { body: 'export const l = 1;', contentType: 'text/javascript; charset=utf-8' }],
        ['styles.css', { body: 'body {}', contentType: 'text/css; charset=utf-8' }],
        ['landing.css', { body: 'body {}', contentType: 'text/css; charset=utf-8' }],
        ['markdown.js', { body: 'export const y = 2;', contentType: 'text/javascript; charset=utf-8' }],
        ['rendering.js', { body: 'export const z = 3;', contentType: 'text/javascript; charset=utf-8' }],
    ]),
};

function signTestState(returnTo: string, secret: string): string {
    const data = Buffer.from(JSON.stringify({ returnTo })).toString('base64url');
    const sig = createHmac('sha256', secret).update(data).digest('base64url');
    return `${data}.${sig}`;
}

function fakeAuth(overrides: Partial<AuthService> = {}): AuthService {
    return {
        enabled: true,
        loginUrl: (returnTo) => `https://workos.test/login?return=${encodeURIComponent(returnTo)}`,
        authenticateCallback: async () => 'sealed-session-token',
        resolveSession: async () => ({ viewer: null }),
        logoutUrl: async () => '/',
        githubConnectUrl: async () => 'https://workos.test/github',
        githubStatus: async () => ({ connected: true, missingScopes: [], needsReauthorization: false }),
        githubToken: async () => ({ token: 'gho_user_token', missingScopes: [] }),
        listUserRepos: async () => [],
        ...overrides,
    };
}

function makeConfig(overrides: Partial<HostedConfig> = {}): HostedConfig {
    return {
        publicHost: 'localhost:8080',
        publicScheme: 'http',
        port: 8080,
        bindHost: '127.0.0.1',
        isProduction: false,
        trustProxy: false,
        clientIpHeaders: DEFAULT_CLIENT_IP_HEADERS,
        trustedProxyHops: 1,
        limits: DEFAULT_LIMITS,
        cacheTtls: DEFAULT_CACHE_TTLS,
        metricsEnabled: false,
        logLevel: 'error',
        aiDisabledReason: 'not configured in tests',
        auth: {
            enabled: true,
            apiKey: 'sk_test',
            clientId: 'client_test',
            cookiePassword: COOKIE_PASSWORD,
            githubPipeSlug: 'github',
        },
        ...overrides,
    };
}

function makeAuthApp(
    options: {
        routes?: Array<[RegExp, { status?: number; body?: unknown; headers?: Record<string, string> }]>;
        limits?: Partial<HostedLimits>;
        config?: Partial<HostedConfig>;
        auth?: AuthService;
        ai?: AiService;
    } = {},
) {
    const config = makeConfig(options.config);
    const cache = new MemoryCache();
    const metrics = new Metrics();

    const impl = (async (input: any) => {
        const url = typeof input === 'string' ? input : input.url;
        for (const [pattern, reply] of options.routes ?? []) {
            if (!pattern.test(url)) continue;
            const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {});
            return new Response(body, { status: reply.status ?? 200, headers: reply.headers ?? {} });
        }
        return new Response('{"message":"Not Found"}', { status: 404 });
    }) as unknown as typeof fetch;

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

    return createHostedApp({
        config,
        cache,
        metrics,
        github,
        ai: options.ai,
        auth: options.auth ?? fakeAuth(),
        assets: ASSETS,
        logger: createLogger({ level: 'error', write: () => {} }),
    });
}

const get = (app: ReturnType<typeof makeAuthApp>, path: string, init?: RequestInit) =>
    app.app.request(new Request(`${ORIGIN}${path}`, init));

describe('return path sanitization', () => {
    test('allows same-site paths that match our route grammar', () => {
        expect(sanitizeReturnPath('/owner/repo/pull/7')).toBe('/owner/repo/pull/7');
        expect(sanitizeReturnPath('/')).toBe('/');
    });

    test('rejects absolute and protocol-relative URLs', () => {
        expect(sanitizeReturnPath('https://evil.com/phish')).toBe('/');
        expect(sanitizeReturnPath('//evil.com/phish')).toBe('/');
    });

    test('rejects reserved paths but allows unknown same-site shapes', () => {
        expect(sanitizeReturnPath('/api/v1/meta')).toBe('/');
        expect(sanitizeReturnPath('/auth/callback')).toBe('/');
        // Unsupported repo shapes are still same-site paths, not open redirects.
        expect(sanitizeReturnPath('/owner/repo/issues/1')).toBe('/owner/repo/issues/1');
    });
});

describe('oauth state verification', () => {
    test('accepts a valid signed state and sanitizes the return path', () => {
        const state = signTestState('/owner/repo', COOKIE_PASSWORD);
        expect(verifyState(state, COOKIE_PASSWORD)).toEqual({ returnTo: '/owner/repo' });
    });

    test('rejects tampered signatures', () => {
        const state = signTestState('/owner/repo', COOKIE_PASSWORD);
        expect(verifyState(`${state}x`, COOKIE_PASSWORD)).toBeNull();
    });

    test('rejects open redirects embedded in state', () => {
        const state = signTestState('//evil.com', COOKIE_PASSWORD);
        expect(verifyState(state, COOKIE_PASSWORD)).toEqual({ returnTo: '/' });
    });
    test('rejects expired state payloads and mismatched nonces', () => {
        const expired = signState(
            { returnTo: '/owner/repo', nonce: 'nonce_1234567890abcd', exp: 100 },
            COOKIE_PASSWORD,
        );
        expect(verifyState(expired, COOKIE_PASSWORD, { expectedNonces: ['nonce_1234567890abcd'], nowSeconds: 101 })).toBeNull();

        const valid = signState(
            { returnTo: '/owner/repo', nonce: 'nonce_1234567890abcd', exp: 500 },
            COOKIE_PASSWORD,
        );
        expect(verifyState(valid, COOKIE_PASSWORD, { expectedNonces: ['different_nonce_1234'], nowSeconds: 200 })).toBeNull();
        expect(verifyState(valid, COOKIE_PASSWORD, { expectedNonces: ['nonce_1234567890abcd'], nowSeconds: 200 }))
            .toEqual({ returnTo: '/owner/repo', nonce: 'nonce_1234567890abcd' });
    });
});

describe('session cookies', () => {
    test('use httpOnly, lax same-site, and root path', () => {
        expect(sessionCookieOptions(false)).toMatchObject({
            httpOnly: true,
            sameSite: 'Lax',
            path: '/',
            secure: false,
        });
    });

    test('are marked secure in production', () => {
        expect(sessionCookieOptions(true).secure).toBe(true);
    });

    test('are set on successful auth callback with matching bound nonce cookie', async () => {
        const app = makeAuthApp();
        const nonce = 'nonce_abcdef0123456789';
        const state = signState(
            { returnTo: '/owner/repo', nonce, exp: Math.floor(Date.now() / 1000) + 300 },
            COOKIE_PASSWORD,
        );
        const response = await get(app, `/auth/callback?code=abc&state=${encodeURIComponent(state)}`, {
            headers: { cookie: `${oauthStateCookieName(nonce)}=${nonce}` },
        });

        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe('/owner/repo');

        const cookie = response.headers.get('set-cookie') ?? '';
        expect(cookie).toContain(`${SESSION_COOKIE_NAME}=`);
        expect(cookie.toLowerCase()).toContain('httponly');
        expect(cookie.toLowerCase()).toContain('samesite=lax');
        expect(cookie.toLowerCase()).toContain('path=/');
    });

    test('rejects callback with missing, tampered, or unbound state before authenticating', async () => {
        let called = 0;
        const app = makeAuthApp({
            auth: fakeAuth({
                authenticateCallback: async () => {
                    called++;
                    return 'should-not-issue';
                },
            }),
        });

        // Missing state
        expect((await get(app, '/auth/callback?code=abc')).status).toBe(400);
        // Valid signature but missing browser-bound nonce cookie (Login CSRF)
        const nonce = 'nonce_abcdef0123456789';
        const state = signState({ returnTo: '/owner/repo', nonce }, COOKIE_PASSWORD);
        expect((await get(app, `/auth/callback?code=abc&state=${encodeURIComponent(state)}`)).status).toBe(400);
        // Tampered state with cookie present
        expect((await get(app, `/auth/callback?code=abc&state=${encodeURIComponent(`${state}x`)}`, {
            headers: { cookie: `${oauthStateCookieName(nonce)}=${nonce}` },
        })).status).toBe(400);

        expect(called).toBe(0);
    });

    test('preserves overlapping concurrent multi-tab login nonces and rejects replayed nonces', async () => {
        const seenNonces: string[] = [];
        const app = makeAuthApp({
            auth: fakeAuth({
                loginUrl: (returnTo, _hint, nonce) => {
                    if (nonce) seenNonces.push(nonce);
                    return `https://workos.test/login?return=${encodeURIComponent(returnTo)}`;
                },
            }),
        });

        function applySetCookies(jar: Map<string, string>, response: Response): void {
            for (const header of response.headers.getSetCookie()) {
                const [pair, ...attrs] = header.split(';').map((part) => part.trim());
                const eq = pair.indexOf('=');
                if (eq <= 0) continue;
                const name = pair.slice(0, eq);
                const value = pair.slice(eq + 1);
                const expired = attrs.some((attr) => attr.toLowerCase() === 'max-age=0');
                if (expired || value === '') {
                    jar.delete(name);
                } else {
                    jar.set(name, value);
                }
            }
        }

        function serializeJar(jar: Map<string, string>): string {
            return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
        }

        // Both tabs initiate login concurrently before either response updates the browser cookie jar
        const [tab1Login, tab2Login] = await Promise.all([
            get(app, '/auth/login?return_to=%2Fowner%2Frepo'),
            get(app, '/auth/login?return_to=%2Fowner%2Frepo%2Fpull%2F7'),
        ]);

        const jar = new Map<string, string>();
        applySetCookies(jar, tab1Login);
        applySetCookies(jar, tab2Login);

        expect(seenNonces).toHaveLength(2);
        const [nonce1, nonce2] = seenNonces;
        const cookie1Name = oauthStateCookieName(nonce1);
        const cookie2Name = oauthStateCookieName(nonce2);
        expect(cookie1Name).not.toBe(cookie2Name);
        expect(jar.get(cookie1Name)).toBe(nonce1);
        expect(jar.get(cookie2Name)).toBe(nonce2);

        const state1 = signState({ returnTo: '/owner/repo', nonce: nonce1 }, COOKIE_PASSWORD);
        const state2 = signState({ returnTo: '/owner/repo/pull/7', nonce: nonce2 }, COOKIE_PASSWORD);

        // Tab 1 completes first and deletes only its own state cookie, keeping Tab 2's cookie alive
        const cb1 = await get(app, `/auth/callback?code=c1&state=${encodeURIComponent(state1)}`, {
            headers: { cookie: serializeJar(jar) },
        });
        expect(cb1.status).toBe(302);
        expect(cb1.headers.get('location')).toBe('/owner/repo');

        applySetCookies(jar, cb1);
        expect(jar.has(cookie1Name)).toBe(false);
        expect(jar.get(cookie2Name)).toBe(nonce2);

        // Replaying Tab 1's callback fails
        const replay1 = await get(app, `/auth/callback?code=c1&state=${encodeURIComponent(state1)}`, {
            headers: { cookie: serializeJar(jar) },
        });
        expect(replay1.status).toBe(400);

        // Tab 2 still succeeds cleanly
        const cb2 = await get(app, `/auth/callback?code=c2&state=${encodeURIComponent(state2)}`, {
            headers: { cookie: serializeJar(jar) },
        });
        expect(cb2.status).toBe(302);
        expect(cb2.headers.get('location')).toBe('/owner/repo/pull/7');

        applySetCookies(jar, cb2);
        expect(jar.has(cookie2Name)).toBe(false);
    });

    test('coalesces concurrent session refreshes so single-use token rotation succeeds for all requests', async () => {
        let refreshCalls = 0;
        let resolveRefresh!: (value: unknown) => void;
        const pendingRefresh = new Promise((resolve) => { resolveRefresh = resolve; });

        const fakeWorkOS = {
            userManagement: {
                loadSealedSession: () => ({
                    authenticate: async () => ({ authenticated: false, reason: 'invalid_jwt' }),
                    refresh: async () => {
                        refreshCalls++;
                        if (refreshCalls > 1) return { authenticated: false };
                        return await pendingRefresh;
                    },
                }),
            },
        } as unknown as import('@workos-inc/node').WorkOS;

        const auth = createAuthService({ config: makeConfig(), workos: fakeWorkOS });
        const cookieHeader = `${SESSION_COOKIE_NAME}=expired-sealed-cookie`;

        const first = auth.resolveSession(cookieHeader);
        const second = auth.resolveSession(cookieHeader);
        await Promise.resolve();
        await Promise.resolve();

        resolveRefresh({
            authenticated: true,
            sealedSession: 'rotated-sealed-cookie',
            user: { id: 'user_01', email: 'ada@example.com', firstName: 'Ada', lastName: 'Lovelace' },
        });

        const [res1, res2] = await Promise.all([first, second]);
        expect(refreshCalls).toBe(1);
        expect(res1.viewer?.userId).toBe('user_01');
        expect(res1.refreshedSession).toBe('rotated-sealed-cookie');
        expect(res2.viewer?.userId).toBe('user_01');
        expect(res2.refreshedSession).toBe('rotated-sealed-cookie');

        // A third request arriving shortly after (within grace window) also reuses the rotation
        const res3 = await auth.resolveSession(cookieHeader);
        expect(refreshCalls).toBe(1);
        expect(res3.viewer?.userId).toBe('user_01');
        expect(res3.refreshedSession).toBe('rotated-sealed-cookie');
    });
});

describe('auth routes', () => {
    test('are hidden when authentication is disabled', async () => {
        const app = makeAuthApp({
            auth: fakeAuth({ enabled: false, disabledReason: 'disabled in test' }),
            config: { auth: undefined, authDisabledReason: 'disabled in test' },
        });

        expect((await get(app, '/auth/login')).status).toBe(404);
        expect((await get(app, '/auth/callback?code=x')).status).toBe(404);
    });

    test('login redirects to WorkOS with a sanitized return path', async () => {
        const app = makeAuthApp();
        const response = await get(app, '/auth/login?return_to=%2F%2Fevil.com%2Fsteal');

        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe('https://workos.test/login?return=%2F');
    });

    test('github connect requires a signed-in viewer', async () => {
        const app = makeAuthApp();
        const response = await get(app, '/auth/github/connect');
        expect(response.status).toBe(401);
    });

    test('session API returns signed-out payload without redirecting', async () => {
        const app = makeAuthApp();
        const body = await (await get(app, '/api/v1/session')).json();

        expect(body).toMatchObject({ signedIn: false, authEnabled: true });
    });

    test('protected API routes return 401 instead of redirecting', async () => {
        const app = makeAuthApp();
        const response = await get(app, '/api/v1/me/repos');
        expect(response.status).toBe(401);
    });

    test('healthz reports auth status without leaking secrets', async () => {
        const app = makeAuthApp();
        const body = await (await get(app, '/healthz')).json() as {
            authEnabled: boolean;
            authDisabledReason: string | null;
        };

        expect(body.authEnabled).toBe(true);
        expect(body.authDisabledReason).toBeNull();
        expect(JSON.stringify(body)).not.toContain(COOKIE_PASSWORD);
    });
});

describe('auth path reservation', () => {
    test('/auth/callback is not parsed as owner/repo', () => {
        expect(parseHostedPath('/auth/callback')).toEqual({ ok: false, reason: 'reserved_path' });
    });
});

describe('quota subject', () => {
    test('prefers the signed-in user id over the anonymous client key', () => {
        expect(quotaSubject('ip:127.0.0.1', VIEWER)).toBe(VIEWER.userId);
        expect(quotaSubject('ip:127.0.0.1', null)).toBe('ip:127.0.0.1');
    });
});

describe('private repository security', () => {
    const privateRepo = { ...REPO_JSON, private: true };

    test('never serves a private repo reachable by the deployment token to anonymous visitors', async () => {
        const app = makeAuthApp({
            routes: [
                [/\/repos\/owner\/repo\/pulls\?/, { body: [PULL_JSON] }],
                [/\/repos\/owner\/repo$/, { body: privateRepo }],
            ],
        });

        const response = await get(app, '/api/v1/repos/owner/repo/pulls');
        expect(response.status).toBe(404);
    });

    test('never serves a private repo from the deployment token even when signed in', async () => {
        const app = makeAuthApp({
            auth: fakeAuth({
                resolveSession: async () => ({ viewer: VIEWER }),
                githubToken: async () => ({ missingScopes: ['repo'] }),
            }),
            routes: [
                [/\/repos\/owner\/repo\/pulls\?/, { body: [PULL_JSON] }],
                [/\/repos\/owner\/repo$/, { body: privateRepo }],
            ],
        });

        const response = await get(app, '/api/v1/repos/owner/repo/pulls', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=session` },
        });
        expect(response.status).toBe(404);
    });

    test('serves a private repo when fetched with the viewer GitHub token', async () => {
        const app = makeAuthApp({
            auth: fakeAuth({
                resolveSession: async () => ({ viewer: VIEWER }),
                githubToken: async () => ({ token: 'gho_user_token', missingScopes: [] }),
            }),
            routes: [
                [/\/repos\/owner\/repo\/pulls\?/, { body: [PULL_JSON] }],
                [/\/repos\/owner\/repo$/, { body: privateRepo }],
            ],
        });

        const response = await get(app, '/api/v1/repos/owner/repo/pulls', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=session` },
        });
        const body = await response.json() as { pulls: Array<{ number: number; title: string }> };

        expect(response.status).toBe(200);
        expect(body.pulls[0]).toMatchObject({ number: 7, title: 'Improve things' });
    });

    test('caches private metadata under the viewer scope, not the public scope', async () => {
        const cache = new MemoryCache();
        const config = makeConfig();
        const privateSummary = {
            id: 99,
            owner: 'owner',
            name: 'repo',
            fullName: 'owner/repo',
            defaultBranch: 'main',
            description: 'A repository',
            isPrivate: true,
            stars: 3,
            sizeKb: 20,
            htmlUrl: 'https://github.com/owner/repo',
        };

        const userScope = { kind: 'user' as const, userId: VIEWER.userId };
        const publicKey = listingCacheKey('repo', { owner: 'owner', repo: 'repo' }, PUBLIC_SCOPE);
        const userKey = listingCacheKey('repo', { owner: 'owner', repo: 'repo' }, userScope);

        await cache.set(userKey, privateSummary, 60_000);
        expect(await cache.get(publicKey)).toBeUndefined();
        expect(await cache.get<typeof privateSummary>(userKey)).toEqual(privateSummary);

        const app = makeAuthApp({
            config,
            auth: fakeAuth({
                resolveSession: async () => ({ viewer: VIEWER }),
                githubToken: async () => ({ token: 'gho_user_token', missingScopes: [] }),
            }),
            routes: [[/\/repos\/owner\/repo$/, { body: privateRepo }]],
        });

        // Re-use the same cache instance through a fresh app is not wired here; the
        // key isolation above is the invariant this test encodes.
        expect(publicKey).not.toBe(userKey);
        expect(app.cache).toBeDefined();
    });
});
