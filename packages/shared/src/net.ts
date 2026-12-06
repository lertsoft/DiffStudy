/**
 * Binding and origin helpers shared by the REST API and the MCP HTTP server.
 *
 * Both servers hand out the contents of local git repositories and can spend
 * the operator's LLM credits, so they default to loopback-only binding and
 * reject browser origins that are not loopback. Without the origin check a
 * page the user merely visits could reach the server via DNS rebinding.
 */

import type { Config } from './config';
import { readEnv } from './env';

/** Loopback bind address used unless the operator opts into something wider. */
export const DEFAULT_BIND_HOST = '127.0.0.1';

const IPV4_LOOPBACK = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export function isLoopbackHostname(hostname: string): boolean {
    const host = hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (host === '::1') return true;
    return IPV4_LOOPBACK.test(host);
}

/**
 * Resolve the address to bind to: an explicit argument, then `$DIFFSTUDY_HOST`
 * (or its deprecated `$DIFFLEARN_HOST` alias), then loopback. Set
 * `DIFFSTUDY_HOST=0.0.0.0` to expose a server on the network, which also
 * requires listing the origins that may call it.
 */
export function resolveBindHost(explicit?: string): string {
    return explicit?.trim() || readEnv('DIFFSTUDY_HOST')?.trim() || DEFAULT_BIND_HOST;
}

/**
 * Refuse to serve a subscription harness beyond loopback.
 *
 * Claude, ChatGPT/Codex, Antigravity and Cursor plans, used directly or through
 * Pi, may only serve the subscriber's own requests; none of them allow one plan
 * to answer other people's. These servers have no authentication, so a wider binding would let
 * anyone who can reach it spend the operator's plan. API-key and local-model
 * providers are unaffected.
 */
export function assertHarnessNotExposed(
    hostname: string,
    getConfig: () => Pick<Config, 'provider' | 'useCLI'>,
): void {
    if (isLoopbackHostname(hostname)) return;
    const config = getConfig();
    if (!config.useCLI) return;
    throw new Error(
        `Refusing to bind ${hostname}: the '${config.provider}' provider runs your personal ` +
        `subscription, which its terms limit to your own use. Keep the default loopback ` +
        `binding, or switch to an API-key provider (openai, anthropic, google) or a local ` +
        `model (ollama, lmstudio) to serve DiffStudy on a network.`,
    );
}

/**
 * Parse a comma-separated origin allowlist, e.g. `$DIFFSTUDY_ALLOWED_ORIGINS`.
 * A single `*` entry disables origin checking entirely.
 */
export function parseAllowedOrigins(raw?: string): string[] {
    return (raw ?? '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);
}

/**
 * Decide whether a request's `Origin` may talk to a local DiffStudy server.
 *
 * Loopback origins are always allowed so the bundled web UI keeps working.
 * Requests with no `Origin` at all are allowed because non-browser clients
 * (curl, MCP clients, the TUI) do not send one, and browsers always do for the
 * cross-origin requests this guard exists to stop.
 */
export function isOriginAllowed(origin: string | undefined | null, allowed: string[] = []): boolean {
    if (!origin) return true;
    if (allowed.includes('*')) return true;
    if (allowed.includes(origin)) return true;
    // Sandboxed iframes and file:// pages send the opaque origin "null".
    if (origin === 'null') return false;

    try {
        return isLoopbackHostname(new URL(origin).hostname);
    } catch {
        return false;
    }
}

/**
 * Origins allowed by default, from `$DIFFSTUDY_ALLOWED_ORIGINS` or its
 * deprecated `$DIFFLEARN_ALLOWED_ORIGINS` alias.
 */
export function defaultAllowedOrigins(): string[] {
    return parseAllowedOrigins(readEnv('DIFFSTUDY_ALLOWED_ORIGINS'));
}

/**
 * Default port for the web UI and REST API. Kept away from 3000 and its
 * neighbours, which dev servers claim, because a taken port makes the server
 * step up through the next ones.
 */
export const DEFAULT_WEB_PORT = 3433;

/**
 * Validate a user-supplied port, falling back when none was given. Throws
 * instead of silently handing `NaN` to `Bun.serve`, which would listen on a
 * random port.
 */
export function parsePort(value: string | number | undefined | null, fallback: number): number {
    if (value === undefined || value === null || value === '') return fallback;

    const port = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: ${value}. Expected an integer between 1 and 65535.`);
    }
    return port;
}
