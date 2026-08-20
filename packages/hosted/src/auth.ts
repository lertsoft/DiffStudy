/**
 * WorkOS AuthKit sessions and Pipes-backed GitHub connections.
 *
 * Sessions are sealed cookies: no server-side session store is required. GitHub
 * OAuth tokens live in WorkOS Pipes, so this service never persists credentials.
 */

import { createHmac, timingSafeEqual } from 'crypto';
import { WorkOS } from '@workos-inc/node';
import { publicOrigin, type HostedConfig } from './config';
import { HostedError } from './errors';
import { parseHostedPath } from './routes';

export const SESSION_COOKIE_NAME = 'wos-session';

/** Authenticated visitor attached to each request when a sealed cookie is valid. */
export interface Viewer {
    userId: string;
    email: string;
    displayName: string;
    initials: string;
}

export interface PublicViewer {
    userId: string;
    email: string;
    displayName: string;
    initials: string;
}

export interface GitHubConnectionStatus {
    connected: boolean;
    missingScopes: string[];
    needsReauthorization: boolean;
}

export interface GitHubTokenResult {
    token?: string;
    missingScopes: string[];
    error?: 'not_installed' | 'needs_reauthorization';
}

export interface SessionResolution {
    viewer: Viewer | null;
    /** When refresh succeeds, callers must write this back to the cookie. */
    refreshedSession?: string;
}

export interface AuthService {
    enabled: boolean;
    disabledReason?: string;
    loginUrl(returnTo: string, screenHint?: 'sign-in' | 'sign-up'): string;
    authenticateCallback(code: string): Promise<string>;
    resolveSession(cookieHeader: string | undefined): Promise<SessionResolution>;
    logoutUrl(sessionData: string, returnTo?: string): Promise<string>;
    githubConnectUrl(userId: string, returnTo: string): Promise<string>;
    githubStatus(userId: string): Promise<GitHubConnectionStatus>;
    githubToken(userId: string): Promise<GitHubTokenResult>;
    listUserRepos(userId: string): Promise<UserRepoSummary[]>;
}

export interface UserRepoSummary {
    owner: string;
    name: string;
    fullName: string;
    isPrivate: boolean;
    htmlUrl: string;
    description: string | null;
    pushedAt: string | null;
}

export interface AuthServiceDeps {
    config: HostedConfig;
    workos?: WorkOS;
}

interface OAuthStatePayload {
    returnTo: string;
}

function viewerFromUser(user: { id: string; email: string; firstName?: string | null; lastName?: string | null }): Viewer {
    const first = user.firstName?.trim() ?? '';
    const last = user.lastName?.trim() ?? '';
    const displayName = [first, last].filter(Boolean).join(' ') || user.email.split('@')[0] || 'User';
    const initials = (
        (first[0] ?? '') + (last[0] ?? user.email[0] ?? '?')
    ).toUpperCase().slice(0, 2);

    return {
        userId: user.id,
        email: user.email,
        displayName,
        initials,
    };
}

export function toPublicViewer(viewer: Viewer): PublicViewer {
    return {
        userId: viewer.userId,
        email: viewer.email,
        displayName: viewer.displayName,
        initials: viewer.initials,
    };
}

/** Reject open redirects: only same-site paths that pass our route grammar. */
export function sanitizeReturnPath(raw: string | undefined | null, fallback = '/'): string {
    if (!raw) return fallback;
    const trimmed = raw.trim();
    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;

    try {
        const pathname = new URL(trimmed, 'http://local').pathname;
        const resolved = parseHostedPath(pathname);
        if (!resolved.ok && resolved.reason !== 'unknown_shape') return fallback;
        return pathname;
    } catch {
        return fallback;
    }
}

function signState(payload: OAuthStatePayload, secret: string): string {
    const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', secret).update(data).digest('base64url');
    return `${data}.${sig}`;
}

export function verifyState(state: string | undefined, secret: string): OAuthStatePayload | null {
    if (!state) return null;
    const dot = state.lastIndexOf('.');
    if (dot <= 0) return null;

    const data = state.slice(0, dot);
    const sig = state.slice(dot + 1);
    const expected = createHmac('sha256', secret).update(data).digest('base64url');

    try {
        const a = Buffer.from(sig);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    } catch {
        return null;
    }

    try {
        const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as OAuthStatePayload;
        if (!payload || typeof payload.returnTo !== 'string') return null;
        return { returnTo: sanitizeReturnPath(payload.returnTo) };
    } catch {
        return null;
    }
}

function parseCookie(header: string | undefined, name: string): string | undefined {
    if (!header) return undefined;
    for (const part of header.split(';')) {
        const trimmed = part.trim();
        if (!trimmed.startsWith(`${name}=`)) continue;
        return decodeURIComponent(trimmed.slice(name.length + 1));
    }
    return undefined;
}

export function sessionCookieOptions(isProduction: boolean) {
    return {
        path: '/',
        httpOnly: true,
        secure: isProduction,
        sameSite: 'Lax' as const,
        maxAge: 60 * 60 * 24 * 30,
    };
}

export function createAuthService(deps: AuthServiceDeps): AuthService {
    const authConfig = deps.config.auth;
    if (!authConfig?.enabled) {
        return {
            enabled: false,
            disabledReason: deps.config.authDisabledReason ?? 'authentication is disabled',
            loginUrl: () => '/',
            authenticateCallback: async () => {
                throw new HostedError('internal', { logDetail: 'auth disabled at callback' });
            },
            resolveSession: async () => ({ viewer: null }),
            logoutUrl: async () => '/',
            githubConnectUrl: async () => '/',
            githubStatus: async () => ({ connected: false, missingScopes: ['repo'], needsReauthorization: false }),
            githubToken: async () => ({ missingScopes: ['repo'] }),
            listUserRepos: async () => [],
        };
    }

    const workos = deps.workos ?? new WorkOS(authConfig.apiKey, { clientId: authConfig.clientId });
    const origin = publicOrigin(deps.config);
    const redirectUri = `${origin}/auth/callback`;

    return {
        enabled: true,
        loginUrl(returnTo, screenHint = 'sign-in') {
            const state = signState({ returnTo: sanitizeReturnPath(returnTo) }, authConfig.cookiePassword);
            return workos.userManagement.getAuthorizationUrl({
                provider: 'authkit',
                clientId: authConfig.clientId,
                redirectUri,
                state,
                screenHint,
            });
        },
        async authenticateCallback(code) {
            const response = await workos.userManagement.authenticateWithCode({
                code,
                clientId: authConfig.clientId,
                session: {
                    sealSession: true,
                    cookiePassword: authConfig.cookiePassword,
                },
            });

            if (!response.sealedSession) {
                throw new HostedError('internal', { logDetail: 'WorkOS did not return a sealed session' });
            }
            return response.sealedSession;
        },
        async resolveSession(cookieHeader) {
            const sessionData = parseCookie(cookieHeader, SESSION_COOKIE_NAME);
            if (!sessionData) return { viewer: null };

            const session = workos.userManagement.loadSealedSession({
                sessionData,
                cookiePassword: authConfig.cookiePassword,
            });

            const authResult = await session.authenticate();
            if (authResult.authenticated) {
                return { viewer: viewerFromUser(authResult.user) };
            }

            const refreshResult = await session.refresh();
            if (refreshResult.authenticated && refreshResult.sealedSession && refreshResult.user) {
                return {
                    viewer: viewerFromUser(refreshResult.user),
                    refreshedSession: refreshResult.sealedSession,
                };
            }

            return { viewer: null };
        },
        async logoutUrl(sessionData, returnTo = '/') {
            const session = workos.userManagement.loadSealedSession({
                sessionData,
                cookiePassword: authConfig.cookiePassword,
            });
            return session.getLogoutUrl({ returnTo: `${origin}${sanitizeReturnPath(returnTo)}` });
        },
        async githubConnectUrl(userId, returnTo) {
            const response = await workos.pipes.authorizeDataIntegration({
                slug: authConfig.githubPipeSlug,
                userId,
                returnTo: `${origin}${sanitizeReturnPath(returnTo)}`,
            });
            return response.url;
        },
        async githubStatus(userId) {
            const tokenResult = await workos.pipes.getAccessToken({
                provider: authConfig.githubPipeSlug,
                userId,
            });

            if (tokenResult.active) {
                return {
                    connected: true,
                    missingScopes: tokenResult.accessToken.missingScopes ?? [],
                    needsReauthorization: (tokenResult.accessToken.missingScopes ?? []).includes('repo'),
                };
            }

            return {
                connected: false,
                missingScopes: ['repo'],
                needsReauthorization: tokenResult.error === 'needs_reauthorization',
            };
        },
        async githubToken(userId) {
            const tokenResult = await workos.pipes.getAccessToken({
                provider: authConfig.githubPipeSlug,
                userId,
            });

            if (!tokenResult.active) {
                return {
                    missingScopes: ['repo'],
                    error: tokenResult.error,
                };
            }

            const missingScopes = tokenResult.accessToken.missingScopes ?? [];
            if (missingScopes.includes('repo')) {
                return {
                    missingScopes,
                    error: 'needs_reauthorization',
                };
            }

            return {
                token: tokenResult.accessToken.accessToken,
                missingScopes,
            };
        },
        async listUserRepos(userId) {
            const tokenResult = await this.githubToken(userId);
            if (!tokenResult.token) return [];

            const response = await fetch('https://api.github.com/user/repos?per_page=100&sort=pushed', {
                headers: {
                    accept: 'application/vnd.github+json',
                    authorization: `Bearer ${tokenResult.token}`,
                    'user-agent': 'DiffStudy',
                },
            });

            if (!response.ok) {
                throw new HostedError('upstream_unavailable', {
                    logDetail: `github user repos returned ${response.status}`,
                });
            }

            const json = await response.json() as Array<Record<string, unknown>>;
            return json.map((entry) => ({
                owner: String((entry.owner as { login?: string } | undefined)?.login ?? ''),
                name: typeof entry.name === 'string' ? entry.name : '',
                fullName: typeof entry.full_name === 'string' ? entry.full_name : '',
                isPrivate: entry.private === true,
                htmlUrl: typeof entry.html_url === 'string' ? entry.html_url : '',
                description: typeof entry.description === 'string' ? entry.description : null,
                pushedAt: typeof entry.pushed_at === 'string' ? entry.pushed_at : null,
            })).filter((repo) => repo.owner && repo.name);
        },
    };
}

/** Prefer a signed-in user id for quotas; fall back to the anonymous client key. */
export function quotaSubject(clientKey: string, viewer: Viewer | null | undefined): string {
    return viewer?.userId ?? clientKey;
}
