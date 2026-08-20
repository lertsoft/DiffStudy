import { describe, test, expect } from 'bun:test';
import { createHostedApp } from '../src/server';
import { MemoryCache } from '../src/cache';
import { GitHubClient } from '../src/github';
import {
    DEFAULT_CACHE_TTLS,
    DEFAULT_CLIENT_IP_HEADERS,
    DEFAULT_LIMITS,
    type HostedConfig,
} from '../src/config';
import { Metrics, createLogger } from '../src/telemetry';
import { SESSION_COOKIE_NAME, type AuthService, type Viewer } from '../src/auth';

const ORIGIN = 'http://localhost:8080';

const VIEWER: Viewer = {
    userId: 'user_01',
    email: 'ada@example.com',
    displayName: 'Ada Lovelace',
    initials: 'AL',
};

const ASSETS = {
    indexHtml: [
        '<!DOCTYPE html><html><head><title>{{TITLE}}</title>',
        '<meta name="description" content="{{DESCRIPTION}}">',
        '<link rel="canonical" href="{{CANONICAL}}">',
        '</head><body data-bootstrap="{{BOOTSTRAP}}">APP</body></html>',
    ].join(''),
    landingHtml: [
        '<!DOCTYPE html><html><head><title>{{TITLE}}</title>',
        '<meta name="description" content="{{DESCRIPTION}}">',
        '<link rel="canonical" href="{{CANONICAL}}">',
        '</head><body data-bootstrap="{{BOOTSTRAP}}">LANDING{{AUTH_ENABLED}}</body></html>',
    ].join(''),
    files: new Map([
        ['app.js', { body: 'export const x = 1;', contentType: 'text/javascript; charset=utf-8' }],
        ['landing.js', { body: 'export const l = 1;', contentType: 'text/javascript; charset=utf-8' }],
        ['styles.css', { body: 'body {}', contentType: 'text/css; charset=utf-8' }],
        ['landing.css', { body: 'body {}', contentType: 'text/css; charset=utf-8' }],
        ['markdown.js', { body: 'export const y = 2;', contentType: 'text/javascript; charset=utf-8' }],
        ['rendering.js', { body: 'export const z = 3;', contentType: 'text/javascript; charset=utf-8' }],
    ]),
};

function fakeAuth(viewer: Viewer | null): AuthService {
    return {
        enabled: true,
        resolveSession: async () => ({ viewer }),
        loginUrl: () => '/auth/login',
        authenticateCallback: async () => 'session',
        logoutUrl: async () => '/',
        githubConnectUrl: async () => '/auth/github/connect',
        githubStatus: async () => ({ connected: false, missingScopes: ['repo'], needsReauthorization: false }),
        githubToken: async () => ({ missingScopes: ['repo'] }),
        listUserRepos: async () => [],
    };
}

function makeLandingApp(viewer: Viewer | null) {
    const config: HostedConfig = {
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
            cookiePassword: 'x'.repeat(32),
            githubPipeSlug: 'github',
        },
    };

    const cache = new MemoryCache();
    const metrics = new Metrics();
    const github = new GitHubClient({
        cache,
        cacheTtls: config.cacheTtls,
        timeoutMs: config.limits.githubTimeoutMs,
        maxDiffBytes: config.limits.maxUpstreamDiffBytes,
        maxJsonBytes: config.limits.maxUpstreamJsonBytes,
        maxFiles: config.limits.maxFiles,
        maxDiffLines: config.limits.maxDiffLines,
        maxFileDiffBytes: config.limits.maxFileDiffBytes,
        fetchImpl: async () => new Response('{"message":"Not Found"}', { status: 404 }),
    });

    return createHostedApp({
        config,
        cache,
        metrics,
        github,
        auth: fakeAuth(viewer),
        assets: ASSETS,
        logger: createLogger({ level: 'error', write: () => {} }),
    });
}

const get = (app: ReturnType<typeof makeLandingApp>, path: string, init?: RequestInit) =>
    app.app.request(new Request(`${ORIGIN}${path}`, init));

describe('landing page selection', () => {
    test('signed-out visitors get the marketing landing page at /', async () => {
        const app = makeLandingApp(null);
        const html = await (await get(app, '/')).text();

        expect(html).toContain('LANDING');
        expect(html).toContain('Understand any GitHub change');
        expect(html).not.toContain('>APP<');
    });

    test('signed-in visitors get the SPA shell at /', async () => {
        const app = makeLandingApp(VIEWER);
        const html = await (await get(app, '/', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=session` },
        })).text();

        expect(html).toContain('>APP<');
        expect(html).not.toContain('>LANDING<');
    });

    test('deep links still use the SPA shell when signed out', async () => {
        const app = makeLandingApp(null);
        const html = await (await get(app, '/owner/repo')).text();

        expect(html).toContain('>APP<');
        expect(html).not.toContain('>LANDING<');
    });
});
