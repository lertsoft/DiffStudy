/**
 * Hosted DiffStudy HTTP server.
 *
 * This is a separate entry point from the local CLI server in `src/api/server.ts`
 * on purpose. The local server intentionally exposes working-tree diffs, branch
 * switching, and a `repo` filesystem parameter, all of which are correct for a
 * tool running on your own machine and unacceptable on the public internet. None
 * of those handlers are reachable from here.
 *
 * Everything the client can influence is validated in `./routes` before it
 * reaches the GitHub client, and every failure is rendered through the opaque
 * error model in `./errors`.
 */

import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { guideAssets, guideHtml } from '@diffstudy/shared/docs';
import { createHash } from 'crypto';

import rawIndexHtml from './web/index.html' with { type: 'text' };
import rawLandingHtml from './web/landing.html' with { type: 'text' };
import rawAppJs from './web/app.js' with { type: 'text' };
import rawLandingJs from './web/landing.js' with { type: 'text' };
import rawMarkdownJs from './web/markdown.js' with { type: 'text' };
import rawRenderingJs from './web/rendering.js' with { type: 'text' };
import rawStylesCss from './web/styles.css' with { type: 'text' };
import rawLandingCss from './web/landing.css' with { type: 'text' };

import { AiService, type AiAction } from './ai';
import {
    createAuthService,
    extractOAuthStateCookies,
    generateOAuthNonce,
    MAX_OAUTH_NONCES,
    oauthStateCookieName,
    oauthStateCookieOptions,
    sanitizeReturnPath,
    SESSION_COOKIE_NAME,
    sessionCookieOptions,
    toPublicViewer,
    verifyState,
    quotaSubject,
    type AuthService,
    type PublicViewer,
    type Viewer,
} from './auth';
import { MemoryCache, type HostedCache } from './cache';
import { loadHostedConfig, publicOrigin, type HostedConfig } from './config';
import { HostedError, toHostedError } from './errors';
import { withGitHubFallback } from './github-access';
import { GitHubClient, type AccessContext, type DiffResult, type RepoSummary } from './github';
import { rankFiles } from './highlights';
import {
    defaultPullListState,
    resolveBranchNeighbors,
    resolveCommitNeighbors,
    resolvePullNeighbors,
} from './neighbors';
import { RateLimiter, clientKey, rateLimitError } from './quota';
import {
    describeUnsupported,
    isValidOwner,
    isValidRef,
    isValidRepoName,
    isValidSha,
    parseHostedPath,
    resolveUserInput,
    routeToPath,
    splitQualifiedRef,
    type HostedRoute,
} from './routes';
import { Metrics, createLogger, normalizeRequestId, type Logger } from './telemetry';

interface AppBindings {
    Variables: {
        requestId: string;
        clientKey: string;
        quotaKey: string;
        logger: Logger;
        viewer: Viewer | null;
    };
    Bindings: {
        /** Bun server handle, used for the direct socket address. */
        server?: { requestIP?: (request: Request) => { address: string } | null };
    };
}

export interface HostedServerDeps {
    config?: HostedConfig;
    cache?: HostedCache;
    logger?: Logger;
    metrics?: Metrics;
    github?: GitHubClient;
    ai?: AiService;
    auth?: AuthService;
    /** Injection point for tests that do not want to touch the filesystem. */
    assets?: AssetBundle;
}

export interface HostedApp {
    app: Hono<AppBindings>;
    config: HostedConfig;
    metrics: Metrics;
    cache: HostedCache;
    github: GitHubClient;
    ai: AiService;
    auth: AuthService;
}

interface AssetBundle {
    indexHtml: string;
    landingHtml: string;
    files: Map<string, { body: string; contentType: string }>;
}

/**
 * Content hash used to version an asset URL.
 *
 * Short is fine: this only has to change when the bytes change, and it is never
 * a security boundary.
 */
function assetVersion(body: string): string {
    return createHash('sha256').update(body).digest('hex').slice(0, 12);
}

/**
 * Stamp a version onto every reference to a bundled asset.
 *
 * Both the absolute form the HTML uses (`/assets/app.js`) and the relative form
 * an ES module import uses (`./markdown.js`) are rewritten. Without this the
 * assets sit in the browser cache for an hour at a URL that never changes, so a
 * deploy leaves returning visitors running old JavaScript against the new API
 * with no way for the operator to flush it.
 */
function versionAssetRefs(source: string, versions: Map<string, string>): string {
    let result = source;
    for (const [name, version] of versions) {
        result = result
            .replaceAll(`/assets/${name}`, `/assets/${name}?v=${version}`)
            .replaceAll(`./${name}`, `./${name}?v=${version}`);
    }
    return result;
}

const hostedGuide = versionAssetRefs(
    guideHtml.replace('data-edition="local"', 'data-edition="hosted"'),
    new Map([...guideAssets].map(([name, asset]) => [name, assetVersion(asset.body)])),
);

function loadAssets(): AssetBundle {
    // The text loader overrides Bun's default HTMLBundle loader for HTML imports.
    const rawIndex = rawIndexHtml as unknown as string;
    const rawLanding = rawLandingHtml as unknown as string;
    const raw = new Map<string, { body: string; contentType: string }>([
        ['app.js', { body: rawAppJs, contentType: 'text/javascript; charset=utf-8' }],
        ['landing.js', { body: rawLandingJs, contentType: 'text/javascript; charset=utf-8' }],
        ['markdown.js', { body: rawMarkdownJs, contentType: 'text/javascript; charset=utf-8' }],
        ['rendering.js', { body: rawRenderingJs, contentType: 'text/javascript; charset=utf-8' }],
        ['styles.css', { body: rawStylesCss, contentType: 'text/css; charset=utf-8' }],
        ['landing.css', { body: rawLandingCss, contentType: 'text/css; charset=utf-8' }],
    ]);

    // `app.js` imports the helper modules, so references inside the script
    // are versioned first. The HTML then points at the hash of the bodies
    // actually served, which makes a changed dependency reach a visitor
    // holding a cached copy of its importer.
    const rawVersions = new Map([...raw].map(([name, a]) => [name, assetVersion(a.body)]));
    const files = new Map([...raw].map(([name, a]) => [
        name,
        { ...a, body: versionAssetRefs(a.body, rawVersions) },
    ]));
    const servedVersions = new Map([...files].map(([name, a]) => [name, assetVersion(a.body)]));

    return {
        indexHtml: versionAssetRefs(rawIndex, servedVersions),
        landingHtml: versionAssetRefs(rawLanding, servedVersions),
        files,
    };
}

export function createHostedApp(deps: HostedServerDeps = {}): HostedApp {
    const config = deps.config ?? loadHostedConfig();
    const metrics = deps.metrics ?? new Metrics();
    const logger = deps.logger ?? createLogger({ level: config.logLevel });
    const cache = deps.cache ?? new MemoryCache();
    const assets = deps.assets ?? loadAssets();

    const github = deps.github ?? new GitHubClient({
        cache,
        cacheTtls: config.cacheTtls,
        timeoutMs: config.limits.githubTimeoutMs,
        maxDiffBytes: config.limits.maxUpstreamDiffBytes,
        maxJsonBytes: config.limits.maxUpstreamJsonBytes,
        maxFiles: config.limits.maxFiles,
        maxDiffLines: config.limits.maxDiffLines,
        maxFileDiffBytes: config.limits.maxFileDiffBytes,
        token: config.githubToken,
        logger,
        metrics,
        userAgent: `DiffStudy (+${publicOrigin(config)})`,
    });

    const ai = deps.ai ?? new AiService({ config, cache, logger, metrics });
    const auth = deps.auth ?? createAuthService({ config });

    const requestLimiter = new RateLimiter({
        limit: config.limits.requestsPerMinutePerIp,
        windowMs: 60_000,
    });

    const app = new Hono<AppBindings>();
    const origin = publicOrigin(config);

    // ------------------------------------------------------------- middleware

    app.use('*', async (c, next) => {
        const requestId = normalizeRequestId(c.req.header('x-request-id'));
        const directIp = c.env?.server?.requestIP?.(c.req.raw)?.address;
        const key = clientKey(c.req.raw.headers, directIp, {
            trustProxy: config.trustProxy,
            clientIpHeaders: config.clientIpHeaders,
            trustedProxyHops: config.trustedProxyHops,
        });

        c.set('requestId', requestId);
        c.set('clientKey', key);
        c.set('logger', logger.child({ requestId }));
        c.header('x-request-id', requestId);

        const startedAt = Date.now();
        await next();

        const durationMs = Date.now() - startedAt;
        metrics.observe('http_request_ms', durationMs);
        metrics.increment(`http_status_${c.res.status}`);
        // The path is logged, but never the query string: a pasted URL can carry
        // whatever the visitor typed.
        c.get('logger').info('http_request', {
            method: c.req.method,
            path: new URL(c.req.url).pathname,
            status: c.res.status,
            durationMs,
        });
    });

    app.use('*', async (c, next) => {
        const session = await auth.resolveSession(c.req.header('cookie'));
        c.set('viewer', session.viewer);
        c.set('quotaKey', quotaSubject(c.get('clientKey'), session.viewer));

        if (session.refreshedSession) {
            setCookie(
                c,
                SESSION_COOKIE_NAME,
                session.refreshedSession,
                sessionCookieOptions(config.isProduction),
            );
        }

        await next();
    });

    app.use('*', async (c, next) => {
        await next();

        // No third-party origins are needed: scripts, styles, and fonts are all
        // served from here, which is also what makes a strict CSP possible.
        const csp = [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self'",
            "img-src 'self' data: https://avatars.githubusercontent.com",
            "font-src 'self'",
            "connect-src 'self'",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ].join('; ');

        c.header('content-security-policy', csp);
        c.header('x-content-type-options', 'nosniff');
        c.header('referrer-policy', 'no-referrer');
        c.header('x-frame-options', 'DENY');
        c.header('permissions-policy', 'geolocation=(), camera=(), microphone=(), payment=()');
        c.header('cross-origin-opener-policy', 'same-origin');

        if (config.isProduction) {
            c.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
        }
    });

    // Same-origin only. A browser cross-origin request gets no allow header and
    // is refused by the browser; a preflight is answered but never approved.
    app.use('/api/*', async (c, next) => {
        const requestOrigin = c.req.header('origin');
        if (requestOrigin && requestOrigin === origin) {
            c.header('access-control-allow-origin', origin);
            c.header('vary', 'origin');
        }
        if (c.req.method === 'OPTIONS') return c.body(null, 204);
        await next();
    });

    app.use('/api/*', async (c, next) => {
        const decision = requestLimiter.check(c.get('quotaKey'));
        c.header('x-ratelimit-remaining', String(decision.remaining));
        if (!decision.allowed) {
            metrics.increment('http_rate_limited');
            throw rateLimitError(decision);
        }
        await next();
    });

    // -------------------------------------------------------------- auth routes

    function consumeVerifiedOAuthState(c: Context<AppBindings>): { returnTo: string } {
        const stateCookies = extractOAuthStateCookies(c.req.header('cookie'));
        const expectedNonces = stateCookies.map((entry) => entry.nonce);
        const verified = verifyState(c.req.query('state'), config.auth!.cookiePassword, { expectedNonces });
        if (!verified || !verified.nonce) {
            throw new HostedError('invalid_request', { logDetail: 'invalid or missing oauth state' });
        }

        deleteCookie(c, oauthStateCookieName(verified.nonce), {
            path: '/auth',
            secure: config.isProduction,
            sameSite: 'Lax',
        });
        return { returnTo: verified.returnTo };
    }

    app.get('/auth/login', (c) => {
        if (!auth.enabled) throw new HostedError('not_found');
        const returnTo = sanitizeReturnPath(c.req.query('return_to'));
        const hint = c.req.query('screen') === 'sign-up' ? 'sign-up' : 'sign-in';
        const nonce = generateOAuthNonce();
        const existingCookies = extractOAuthStateCookies(c.req.header('cookie'));
        if (existingCookies.length >= MAX_OAUTH_NONCES) {
            const excessCount = existingCookies.length - (MAX_OAUTH_NONCES - 1);
            for (const entry of existingCookies.slice(0, excessCount)) {
                deleteCookie(c, entry.name, {
                    path: '/auth',
                    secure: config.isProduction,
                    sameSite: 'Lax',
                });
            }
        }
        setCookie(c, oauthStateCookieName(nonce), nonce, oauthStateCookieOptions(config.isProduction));
        return c.redirect(auth.loginUrl(returnTo, hint, nonce), 302);
    });

    app.get('/auth/callback', async (c) => {
        if (!auth.enabled) throw new HostedError('not_found');

        const code = c.req.query('code');
        if (!code) throw new HostedError('invalid_request', { logDetail: 'missing oauth code' });

        const state = consumeVerifiedOAuthState(c);
        const sealedSession = await auth.authenticateCallback(code);

        setCookie(c, SESSION_COOKIE_NAME, sealedSession, sessionCookieOptions(config.isProduction));
        return c.redirect(sanitizeReturnPath(state.returnTo), 302);
    });

    app.post('/auth/logout', async (c) => {
        if (!auth.enabled) throw new HostedError('not_found');

        const sessionData = getCookie(c, SESSION_COOKIE_NAME);
        deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });

        if (!sessionData) return c.redirect('/', 302);

        const returnTo = sanitizeReturnPath(c.req.query('return_to'));
        const logoutUrl = await auth.logoutUrl(sessionData, returnTo);
        return c.redirect(logoutUrl, 302);
    });

    app.get('/auth/github/connect', async (c) => {
        if (!auth.enabled) throw new HostedError('not_found');

        const viewer = c.get('viewer');
        if (!viewer) throw new HostedError('unauthorized');

        const returnTo = sanitizeReturnPath(c.req.query('return_to'));
        const url = await auth.githubConnectUrl(viewer.userId, returnTo);
        return c.redirect(url, 302);
    });

    // ------------------------------------------------------------- operational

    app.get('/healthz', (c) => {
        const rateLimit = github.rateLimitState();
        return c.json({
            status: 'ok',
            version: 1,
            aiEnabled: ai.enabled,
            authEnabled: auth.enabled,
            authDisabledReason: auth.enabled ? null : auth.disabledReason,
            github: {
                authenticated: Boolean(config.githubToken),
                rateLimitRemaining: rateLimit.remaining,
            },
            cache: cache.stats(),
            spend: ai.enabled ? ai.spendSnapshot() : null,
        });
    });

    app.get('/metrics', (c) => {
        if (!config.metricsEnabled) throw new HostedError('not_found');
        return c.json(metrics.snapshot());
    });

    // ---------------------------------------------------------------- api/v1

    const api = new Hono<AppBindings>();

    api.get('/meta', (c) => {
        const quota = ai.enabled ? ai.quotaFor(c.get('quotaKey')) : null;
        const viewer = c.get('viewer');
        return c.json({
            publicOrigin: origin,
            auth: {
                enabled: auth.enabled,
                signedIn: Boolean(viewer),
            },
            ai: {
                enabled: ai.enabled,
                ...(ai.enabled ? { quota } : { reason: 'AI is not configured on this server' }),
            },
            limits: {
                maxFiles: config.limits.maxFiles,
                maxDiffLines: config.limits.maxDiffLines,
                maxQuestionChars: config.limits.maxQuestionChars,
                maxListLimit: config.limits.maxListLimit,
            },
        });
    });

    api.get('/session', async (c) => {
        const viewer = c.get('viewer');
        if (!viewer) {
            return c.json({
                signedIn: false,
                authEnabled: auth.enabled,
            });
        }

        const githubStatus = auth.enabled
            ? await auth.githubStatus(viewer.userId)
            : { connected: false, missingScopes: ['repo'], needsReauthorization: false };

        return c.json({
            signedIn: true,
            authEnabled: auth.enabled,
            viewer: toPublicViewer(viewer),
            github: githubStatus,
        });
    });

    api.get('/me/repos', async (c) => {
        const viewer = c.get('viewer');
        if (!viewer) throw new HostedError('unauthorized');
        if (!auth.enabled) throw new HostedError('not_found');

        const repos = await auth.listUserRepos(viewer.userId);
        return c.json({ repos });
    });

    api.get('/resolve', (c) => {
        const input = c.req.query('url') ?? '';
        if (input.length > 2048) throw new HostedError('payload_too_large');

        const resolved = resolveUserInput(input);
        if (!resolved.ok) {
            return c.json({
                ok: false,
                reason: resolved.reason,
                message: describeUnsupported(resolved.reason),
            }, 400);
        }

        return c.json({ ok: true, path: routeToPath(resolved.route), route: resolved.route });
    });

    api.get('/repos/:owner/:repo', async (c) => {
        const { owner, repo } = repoParams(c);
        const { result: summary } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getRepo(owner, repo, access),
        );
        return c.json({ repo: toPublicRepo(summary) });
    });

    api.get('/repos/:owner/:repo/commits', async (c) => {
        const { owner, repo } = repoParams(c);
        const { result: summary } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getRepo(owner, repo, access),
        );
        const ref = optionalRef(c.req.query('ref')) ?? summary.defaultBranch;
        const limit = parseLimit(c.req.query('limit'), 30, config.limits.maxListLimit);

        const { result: commits } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.listCommits(owner, repo, ref, limit, access),
        );
        return c.json({ ref, commits });
    });

    api.get('/repos/:owner/:repo/branches', async (c) => {
        const { owner, repo } = repoParams(c);
        const { result: summary } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getRepo(owner, repo, access),
        );
        const limit = parseLimit(c.req.query('limit'), 100, config.limits.maxListLimit);

        const { result: branches } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.listBranches(owner, repo, limit, summary.defaultBranch, access),
        );
        return c.json({ defaultBranch: summary.defaultBranch, branches });
    });

    api.get('/repos/:owner/:repo/pulls', async (c) => {
        const { owner, repo } = repoParams(c);
        const limit = parseLimit(c.req.query('limit'), 30, config.limits.maxListLimit);
        const state = parseState(c.req.query('state'));

        await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getRepo(owner, repo, access),
        );
        const { result: pulls } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.listPulls(owner, repo, { state, limit }, access),
        );
        return c.json({ state, pulls });
    });

    api.get('/repos/:owner/:repo/pulls/:number', async (c) => {
        const { owner, repo } = repoParams(c);
        const number = parsePullNumberParam(c.req.param('number'));
        await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getRepo(owner, repo, access),
        );
        const { result: pull } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getPull(owner, repo, number, access),
        );
        return c.json({ pull });
    });

    api.get('/repos/:owner/:repo/pulls/:number/diff', async (c) => {
        const { owner, repo } = repoParams(c);
        const number = parsePullNumberParam(c.req.param('number'));
        const { result: summary } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getRepo(owner, repo, access),
        );
        const { result: pull } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getPull(owner, repo, number, access),
        );

        const { result: diff } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getPullDiff(owner, repo, summary.id, pull, access),
        );
        return c.json({ pull, ...toPublicDiff(diff) });
    });

    api.get('/repos/:owner/:repo/commit/:sha/diff', async (c) => {
        const { owner, repo } = repoParams(c);
        const sha = c.req.param('sha');
        if (!isValidSha(sha)) throw new HostedError('invalid_request', { logDetail: 'invalid sha parameter' });

        const { result: summary } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getRepo(owner, repo, access),
        );
        const { result: commit } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.resolveCommit(owner, repo, sha, access),
        );
        const { result: diff } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getCommitDiff(owner, repo, summary.id, commit, access),
        );
        return c.json({ commit, ...toPublicDiff(diff) });
    });

    api.get('/repos/:owner/:repo/compare', async (c) => {
        const { owner, repo } = repoParams(c);
        const base = requiredRef(c.req.query('base'));
        const head = requiredRef(c.req.query('head'));
        const separator = c.req.query('separator') === '..' ? '..' : '...';

        const { result: summary } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getRepo(owner, repo, access),
        );
        const { baseCommit, headCommit, upstreamRefs } = await resolveComparePair(
            auth,
            c.get('viewer'),
            github,
            owner,
            repo,
            base,
            head,
        );

        const { result: diff } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, compareAccess) => client.getCompareDiff(
                owner,
                repo,
                summary.id,
                baseCommit.sha,
                headCommit.sha,
                separator,
                compareAccess,
                upstreamRefs,
            ),
        );

        return c.json({
            base: { ref: base, commit: baseCommit },
            head: { ref: head, commit: headCommit },
            separator,
            ...toPublicDiff(diff),
        });
    });

    api.get('/repos/:owner/:repo/neighbors', async (c) => {
        const { owner, repo } = repoParams(c);
        const kind = parseNeighborKind(c.req.query('kind'));
        const scanLimit = Math.min(config.limits.maxNeighborScan, config.limits.maxListLimit);
        const { result: summary } = await withGitHubFallback(
            auth,
            c.get('viewer'),
            github,
            (client, access) => client.getRepo(owner, repo, access),
        );

        if (kind === 'pull') {
            const number = parsePullNumberParam(c.req.query('number') ?? undefined);
            const { result: pull } = await withGitHubFallback(
                auth,
                c.get('viewer'),
                github,
                (client, access) => client.getPull(owner, repo, number, access),
            );
            const state = c.req.query('state')
                ? parseState(c.req.query('state'))
                : defaultPullListState(pull);
            const { result: pulls } = await withGitHubFallback(
                auth,
                c.get('viewer'),
                github,
                (client, access) => client.listPulls(owner, repo, { state, limit: scanLimit }, access),
            );
            return c.json(resolvePullNeighbors(owner, repo, number, pulls));
        }

        if (kind === 'commit') {
            const sha = c.req.query('sha') ?? '';
            if (!isValidSha(sha)) {
                throw new HostedError('invalid_request', { logDetail: 'invalid sha parameter' });
            }
            const ref = optionalRef(c.req.query('ref')) ?? summary.defaultBranch;
            const { result: commit } = await withGitHubFallback(
                auth,
                c.get('viewer'),
                github,
                (client, access) => client.resolveCommit(owner, repo, sha, access),
            );
            const { result: commits } = await withGitHubFallback(
                auth,
                c.get('viewer'),
                github,
                (client, access) => client.listCommits(owner, repo, ref, scanLimit, access),
            );
            return c.json(resolveCommitNeighbors(owner, repo, commit.sha, commits, commit.parents));
        }

        if (kind === 'branch') {
            const base = requiredRef(c.req.query('base'));
            const head = requiredRef(c.req.query('head'));
            const separator = c.req.query('separator') === '..' ? '..' : '...';
            const { result: branches } = await withGitHubFallback(
                auth,
                c.get('viewer'),
                github,
                (client, access) => client.listBranches(owner, repo, scanLimit, summary.defaultBranch, access),
            );
            return c.json(resolveBranchNeighbors(owner, repo, base, head, branches, separator));
        }

        throw new HostedError('invalid_request', { logDetail: 'invalid neighbor kind' });
    });

    api.post('/ai', async (c) => {
        if (!ai.enabled) {
            throw new HostedError('ai_unavailable', { logDetail: config.aiDisabledReason });
        }

        const body = await readJsonBody(c, config.limits.maxRequestBodyBytes);
        const action = parseAction(body.action);
        const target = body.target as Record<string, unknown> | undefined;
        if (!target || typeof target !== 'object') {
            throw new HostedError('invalid_request', { logDetail: 'missing target' });
        }

        const owner = stringField(target.owner);
        const repo = stringField(target.repo);
        if (!isValidOwner(owner) || !isValidRepoName(repo)) {
            throw new HostedError('invalid_request', { logDetail: 'invalid owner or repo in target' });
        }

        // The diff is re-fetched server-side from the identifiers rather than
        // accepted from the request body. Trusting client-supplied diff text
        // would turn this endpoint into an open, operator-funded LLM proxy.
        const { diff, contentKey, access } = await resolveAiTarget(
            auth,
            c.get('viewer'),
            github,
            owner,
            repo,
            target,
        );
        const fileOrder = rankFiles(diff.files).order;

        const result = await ai.run({
            action,
            diffs: diff.files,
            question: typeof body.question === 'string' ? body.question : undefined,
            contentKey,
            clientKey: c.get('quotaKey'),
            fileOrder,
            scope: access.scope,
            // A visitor who navigates away should release the global AI slot and
            // stop spending the operator's budget immediately, rather than at the
            // 90-second provider timeout.
            signal: c.req.raw.signal,
        });

        return c.json({
            ...result,
            quota: ai.quotaFor(c.get('quotaKey')),
            diffTruncation: diff.truncation,
        });
    });

    app.route('/api/v1', api);

    app.all('/api/*', () => {
        throw new HostedError('not_found', { logDetail: 'unknown api route' });
    });

    // ----------------------------------------------------------------- assets

    for (const [name, asset] of [...assets.files, ...guideAssets]) {
        app.get(`/assets/${name}`, (c) => {
            c.header('content-type', asset.contentType);
            // A versioned URL names one exact build, so it can be cached
            // indefinitely. A request without the version may be a hand-typed or
            // stale URL, and gets a short lifetime so it cannot pin old code.
            c.header(
                'cache-control',
                c.req.query('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=60',
            );
            return c.body(asset.body);
        });
    }

    app.get('/docs', (c) => htmlResponse(c, hostedGuide, 200));
    app.get('/docs/', (c) => c.redirect('/docs', 301));

    app.get('/robots.txt', (c) => {
        c.header('content-type', 'text/plain; charset=utf-8');
        return c.body(`User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`);
    });

    app.get('/sitemap.xml', (c) => {
        c.header('content-type', 'application/xml; charset=utf-8');
        c.header('cache-control', 'public, max-age=3600');
        return c.body(
            `<?xml version="1.0" encoding="UTF-8"?>`
            + `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`
            + `<url><loc>${escapeXml(`${origin}/`)}</loc></url>`
            + `<url><loc>${escapeXml(`${origin}/docs`)}</loc></url>`
            + `</urlset>`,
        );
    });

    // ------------------------------------------------------- SPA catch-all

    app.get('*', (c) => {
        const pathname = new URL(c.req.url).pathname;
        const viewer = c.get('viewer');

        if (pathname === '/' && !viewer) {
            return htmlResponse(c, renderLanding(assets.landingHtml, config, auth.enabled), 200);
        }

        const resolved = parseHostedPath(pathname);

        if (!resolved.ok) {
            return htmlResponse(c, renderIndex(assets.indexHtml, config, {
                kind: 'unsupported',
                reason: resolved.reason,
                viewer: viewer ? toPublicViewer(viewer) : null,
                authEnabled: auth.enabled,
            }), 404);
        }

        return htmlResponse(c, renderIndex(assets.indexHtml, config, {
            kind: 'route',
            route: resolved.route,
            viewer: viewer ? toPublicViewer(viewer) : null,
            authEnabled: auth.enabled,
        }), 200);
    });

    // ------------------------------------------------------------ error shape

    app.onError((error, c) => {
        const hosted = toHostedError(error);
        const requestId = c.get('requestId');

        const log = c.get('logger') ?? logger;
        const fields = {
            code: hosted.code,
            status: hosted.status,
            detail: hosted.logDetail,
            path: new URL(c.req.url).pathname,
        };
        if (hosted.status >= 500) log.error('request_failed', fields);
        else log.warn('request_rejected', fields);

        metrics.increment(`error_${hosted.code}`);

        if (hosted.retryAfterSeconds) {
            c.header('retry-after', String(hosted.retryAfterSeconds));
        }

        return c.json(hosted.toBody(requestId), hosted.status as 400);
    });

    return { app, config, metrics, cache, github, ai, auth };
}

// ------------------------------------------------------------------- helpers

function repoParams(c: Context<AppBindings>): { owner: string; repo: string } {
    const owner = c.req.param('owner') ?? '';
    const repo = c.req.param('repo') ?? '';

    if (!isValidOwner(owner)) {
        throw new HostedError('invalid_request', { logDetail: 'invalid owner parameter' });
    }
    if (!isValidRepoName(repo)) {
        throw new HostedError('invalid_request', { logDetail: 'invalid repo parameter' });
    }
    return { owner, repo };
}

function optionalRef(value: string | undefined): string | undefined {
    if (value === undefined || value === '') return undefined;
    if (!isValidRef(value)) throw new HostedError('invalid_request', { logDetail: 'invalid ref parameter' });
    return value;
}

function requiredRef(value: string | undefined): string {
    const ref = optionalRef(value);
    if (!ref) throw new HostedError('invalid_request', { logDetail: 'missing ref parameter' });
    return ref;
}

function parseLimit(raw: string | undefined, fallback: number, max: number): number {
    if (raw === undefined || raw === '') return Math.min(fallback, max);
    if (!/^[0-9]{1,4}$/.test(raw)) {
        throw new HostedError('invalid_request', { logDetail: 'invalid limit parameter' });
    }
    const value = Number(raw);
    if (value < 1) throw new HostedError('invalid_request', { logDetail: 'limit must be at least 1' });
    return Math.min(value, max);
}

function parseState(raw: string | undefined): 'open' | 'closed' | 'all' {
    if (raw === undefined || raw === '') return 'open';
    if (raw === 'open' || raw === 'closed' || raw === 'all') return raw;
    throw new HostedError('invalid_request', { logDetail: 'invalid state parameter' });
}

function parsePullNumberParam(raw: string | undefined): number {
    if (!raw || !/^[1-9][0-9]{0,7}$/.test(raw)) {
        throw new HostedError('invalid_request', { logDetail: 'invalid pull request number' });
    }
    return Number(raw);
}

function parseAction(raw: unknown): AiAction {
    if (raw === 'explain' || raw === 'review' || raw === 'summary' || raw === 'ask' || raw === 'highlights') return raw;
    throw new HostedError('invalid_request', { logDetail: 'invalid action' });
}

function parseNeighborKind(raw: string | undefined): 'pull' | 'commit' | 'branch' {
    if (raw === 'pull' || raw === 'commit' || raw === 'branch') return raw;
    throw new HostedError('invalid_request', { logDetail: 'invalid neighbor kind' });
}

/**
 * Read a string field from a parsed JSON body.
 *
 * Anything that is not already a string yields the empty string rather than a
 * coerced value, so a nested object or array fails the validators below instead
 * of arriving as `[object Object]`.
 */
function stringField(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/**
 * Read a JSON body under a byte ceiling.
 *
 * `Content-Length` is checked first as a cheap rejection, then the actual bytes
 * are measured because the header is advisory and can be absent or wrong.
 */
async function readJsonBody(c: Context<AppBindings>, maxBytes: number): Promise<Record<string, unknown>> {
    const declared = Number(c.req.header('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw new HostedError('payload_too_large', { logDetail: 'content-length exceeded limit' });
    }

    const text = await readBoundedRequestBody(c.req.raw, maxBytes);

    try {
        const parsed = JSON.parse(text || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('body must be a JSON object');
        }
        return parsed as Record<string, unknown>;
    } catch {
        throw new HostedError('invalid_request', { logDetail: 'malformed JSON body' });
    }
}

async function readBoundedRequestBody(request: Request, maxBytes: number): Promise<string> {
    const body = request.body;
    if (!body) return '';

    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parts: string[] = [];
    let bytes = 0;

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;

            bytes += value.byteLength;
            if (bytes > maxBytes) {
                throw new HostedError('payload_too_large', { logDetail: 'request body exceeded limit' });
            }
            parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
        return parts.join('');
    } finally {
        if (bytes > maxBytes) {
            try {
                await reader.cancel();
            } catch {
                // The response is already a 413; cancellation failure adds no value.
            }
        }
        reader.releaseLock?.();
    }
}

/**
 * Resolve a possibly fork-qualified ref to a commit.
 *
 * `contributor:feature` is resolved against the contributor's fork, because that
 * is commonly the only repository the branch exists in. Resolving it against the
 * base repository — as a plain ref — fails before GitHub's compare endpoint ever
 * gets a chance to handle the cross-fork pair.
 *
 * The base repository is still tried as a fallback: a qualifier can name the base
 * owner, and a fork can have been renamed, in which case the ref is more likely
 * to resolve here than under the fork's assumed name.
 */
async function resolveRefCommit(
    auth: AuthService,
    viewer: Viewer | null,
    github: GitHubClient,
    owner: string,
    repo: string,
    ref: string,
    access?: AccessContext,
) {
    const qualified = splitQualifiedRef(ref);
    if (!qualified) {
        if (access) return github.resolveCommit(owner, repo, ref, access);
        const { result } = await withGitHubFallback(
            auth,
            viewer,
            github,
            (client, resolvedAccess) => client.resolveCommit(owner, repo, ref, resolvedAccess),
        );
        return result;
    }

    try {
        if (access) return await github.resolveCommit(qualified.owner, repo, qualified.ref, access);
        const { result } = await withGitHubFallback(
            auth,
            viewer,
            github,
            (client, resolvedAccess) => client.resolveCommit(qualified.owner, repo, qualified.ref, resolvedAccess),
        );
        return result;
    } catch (error) {
        if (!(error instanceof HostedError) || error.code !== 'not_found') throw error;
        if (access) return github.resolveCommit(owner, repo, qualified.ref, access);
        const { result } = await withGitHubFallback(
            auth,
            viewer,
            github,
            (client, resolvedAccess) => client.resolveCommit(owner, repo, qualified.ref, resolvedAccess),
        );
        return result;
    }
}

/**
 * Resolve both sides of a comparison, and report the refs the compare request
 * itself has to carry.
 *
 * When either side is fork-qualified the resolved SHAs cannot be used in the
 * compare URL: a fork's commits are not addressable through the base
 * repository. The original refs are passed upstream instead, while the SHAs
 * still provide the immutable cache identity.
 */
async function resolveComparePair(
    auth: AuthService,
    viewer: Viewer | null,
    github: GitHubClient,
    owner: string,
    repo: string,
    base: string,
    head: string,
) {
    const [baseCommit, headCommit] = await Promise.all([
        resolveRefCommit(auth, viewer, github, owner, repo, base),
        resolveRefCommit(auth, viewer, github, owner, repo, head),
    ]);

    const isCrossFork = Boolean(splitQualifiedRef(base) || splitQualifiedRef(head));

    return {
        baseCommit,
        headCommit,
        upstreamRefs: isCrossFork ? { base, head } : undefined,
    };
}

/**
 * Turn an AI target descriptor into a diff plus a stable content key.
 *
 * The content key is built from resolved SHAs so a cached answer is bound to the
 * exact content it described.
 */
async function resolveAiTarget(
    auth: AuthService,
    viewer: Viewer | null,
    github: GitHubClient,
    owner: string,
    repo: string,
    target: Record<string, unknown>,
): Promise<{ diff: DiffResult; contentKey: string; access: AccessContext }> {
    const { result: summary } = await withGitHubFallback(
        auth,
        viewer,
        github,
        (client, access) => client.getRepo(owner, repo, access),
    );
    const kind = target.kind;

    if (kind === 'commit') {
        const sha = stringField(target.sha);
        if (!isValidSha(sha)) throw new HostedError('invalid_request', { logDetail: 'invalid target sha' });
        const { result: commit, access } = await withGitHubFallback(
            auth,
            viewer,
            github,
            (client, resolvedAccess) => client.resolveCommit(owner, repo, sha, resolvedAccess),
        );
        const { result: diff } = await withGitHubFallback(
            auth,
            viewer,
            github,
            (client, resolvedAccess) => client.getCommitDiff(owner, repo, summary.id, commit, resolvedAccess),
        );
        return { diff, contentKey: `${summary.id}:commit:${commit.sha}`, access };
    }

    if (kind === 'pull') {
        const number = Number(target.number);
        if (!Number.isInteger(number) || number < 1) {
            throw new HostedError('invalid_request', { logDetail: 'invalid target pull number' });
        }
        const { result: pull, access } = await withGitHubFallback(
            auth,
            viewer,
            github,
            (client, resolvedAccess) => client.getPull(owner, repo, number, resolvedAccess),
        );
        const { result: diff } = await withGitHubFallback(
            auth,
            viewer,
            github,
            (client, resolvedAccess) => client.getPullDiff(owner, repo, summary.id, pull, resolvedAccess),
        );
        return { diff, contentKey: `${summary.id}:pull:${pull.baseSha}:${pull.headSha}`, access };
    }

    if (kind === 'compare') {
        const base = stringField(target.base);
        const head = stringField(target.head);
        if (!isValidRef(base) || !isValidRef(head)) {
            throw new HostedError('invalid_request', { logDetail: 'invalid target refs' });
        }
        const separator = target.separator === '..' ? '..' : '...';
        const { baseCommit, headCommit, upstreamRefs } = await resolveComparePair(
            auth,
            viewer,
            github,
            owner,
            repo,
            base,
            head,
        );
        const { result: diff, access } = await withGitHubFallback(
            auth,
            viewer,
            github,
            (client, resolvedAccess) => client.getCompareDiff(
                owner,
                repo,
                summary.id,
                baseCommit.sha,
                headCommit.sha,
                separator,
                resolvedAccess,
                upstreamRefs,
            ),
        );
        return {
            diff,
            contentKey: `${summary.id}:compare:${baseCommit.sha}${separator}${headCommit.sha}`,
            access,
        };
    }

    throw new HostedError('invalid_request', { logDetail: 'invalid target kind' });
}

function toPublicRepo(summary: RepoSummary) {
    return {
        owner: summary.owner,
        name: summary.name,
        fullName: summary.fullName,
        description: summary.description,
        defaultBranch: summary.defaultBranch,
        isPrivate: summary.isPrivate,
        isArchived: summary.isArchived,
        isFork: summary.isFork,
        stars: summary.stars,
        pushedAt: summary.pushedAt,
        htmlUrl: summary.htmlUrl,
    };
}

/** Strip internal identity from a diff before it goes over the wire. */
function toPublicDiff(diff: DiffResult) {
    return {
        summary: diff.summary,
        files: diff.files,
        truncation: diff.truncation,
        highlights: rankFiles(diff.files),
    };
}

type IndexState =
    | { kind: 'route'; route: HostedRoute; viewer: PublicViewer | null; authEnabled: boolean }
    | { kind: 'unsupported'; reason: string; viewer: PublicViewer | null; authEnabled: boolean };

function renderLanding(template: string, config: HostedConfig, authEnabled: boolean): string {
    const origin = publicOrigin(config);
    const bootstrap = JSON.stringify({ authEnabled }).replace(/</g, '\\u003c');

    return template
        .replaceAll('{{TITLE}}', escapeHtml('DiffStudy — Understand any GitHub change'))
        .replaceAll('{{DESCRIPTION}}', escapeHtml(
            'Browse GitHub pull requests, commits, and comparisons with AI-powered explanations. Sign in to access private repositories.',
        ))
        .replaceAll('{{CANONICAL}}', escapeHtml(`${origin}/`))
        .replaceAll('{{BOOTSTRAP}}', escapeHtml(bootstrap))
        .replaceAll('{{AUTH_ENABLED}}', authEnabled ? 'true' : 'false');
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeXml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/**
 * Server-render the document metadata for the current route.
 *
 * A static SPA shell cannot give crawlers or chat unfurls a per-route title, so
 * the title, description, and canonical URL are substituted here. The values
 * come from a validated route and are HTML-escaped regardless.
 */
function renderIndex(template: string, config: HostedConfig, state: IndexState): string {
    const origin = publicOrigin(config);
    let title = 'DiffStudy';
    let description = 'Understand any GitHub change. Swap github.com for this host in any repository, pull request, commit, or compare URL.';
    let canonical = `${origin}/`;

    if (state.kind === 'route') {
        const route = state.route;
        canonical = `${origin}${routeToPath(route)}`;

        switch (route.kind) {
            case 'repo':
                title = `${route.owner}/${route.repo} — DiffStudy`;
                description = `Browse commits and pull requests for ${route.owner}/${route.repo}.`;
                break;
            case 'pull':
                title = `${route.owner}/${route.repo} #${route.number} — DiffStudy`;
                description = `Read and explain pull request #${route.number} in ${route.owner}/${route.repo}.`;
                break;
            case 'commit':
                title = `${route.owner}/${route.repo}@${route.sha.slice(0, 7)} — DiffStudy`;
                description = `Read and explain commit ${route.sha.slice(0, 7)} in ${route.owner}/${route.repo}.`;
                break;
            case 'compare':
                title = `${route.owner}/${route.repo}: ${route.base}${route.separator}${route.head} — DiffStudy`;
                description = `Compare ${route.base} with ${route.head} in ${route.owner}/${route.repo}.`;
                break;
            case 'home':
                break;
        }
    }

    const bootstrap = JSON.stringify({
        ...state,
        viewer: state.viewer,
        authEnabled: state.authEnabled,
    }).replace(/</g, '\\u003c');

    return template
        .replaceAll('{{TITLE}}', escapeHtml(title))
        .replaceAll('{{DESCRIPTION}}', escapeHtml(description))
        .replaceAll('{{CANONICAL}}', escapeHtml(canonical))
        .replaceAll('{{BOOTSTRAP}}', escapeHtml(bootstrap));
}

function htmlResponse(c: Context<AppBindings>, html: string, status: number) {
    c.header('content-type', 'text/html; charset=utf-8');
    c.header('cache-control', 'no-cache');
    return c.body(html, status as 200);
}

export function startHostedServer(deps: HostedServerDeps = {}) {
    const hosted = createHostedApp(deps);
    const { config } = hosted;

    const server = Bun.serve({
        port: config.port,
        hostname: config.bindHost,
        fetch: (request, bunServer) => hosted.app.fetch(request, { server: bunServer }),
    });

    const logger = deps.logger ?? createLogger({ level: config.logLevel });
    logger.info('server_started', {
        port: server.port,
        host: config.bindHost,
        publicOrigin: publicOrigin(config),
        aiEnabled: hosted.ai.enabled,
        aiDisabledReason: config.aiDisabledReason,
        authEnabled: hosted.auth.enabled,
        githubAuthenticated: Boolean(config.githubToken),
    });

    return { ...hosted, server };
}
