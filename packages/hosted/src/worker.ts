/**
 * Cloudflare Workers entry point for the hosted DiffStudy web service.
 *
 * Wrangler deploys the bundled output of this module (see `wrangler.jsonc`).
 * Secrets and vars arrive via the Workers `env` binding rather than being
 * guaranteed at module-evaluation time, so the Hono app is initialized lazily
 * on the first request and reused across warm requests in the same isolate.
 */

import type { ExecutionContext } from 'hono';
import { loadHostedConfig } from './config';
import { createHostedApp, type HostedApp } from './server';

export interface WorkerEnv {
    [key: string]: unknown;
}

let cached: { fingerprint: string; hosted: HostedApp } | null = null;

function stringBindings(env: WorkerEnv | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!env) return out;
    for (const [key, value] of Object.entries(env)) {
        if (typeof value === 'string') {
            out[key] = value;
        }
    }
    return out;
}

function applyEnvBindings(bindings: Record<string, string>): void {
    for (const [key, value] of Object.entries(bindings)) {
        if (process.env[key] !== value) {
            process.env[key] = value;
        }
    }
}

function resolveHostedApp(request: Request, env: WorkerEnv | undefined): HostedApp {
    const bindings = stringBindings(env);
    applyEnvBindings(bindings);

    const hasExplicitHost = Boolean(
        process.env.DIFFSTUDY_PUBLIC_HOST?.trim() || process.env.DIFFLEARN_PUBLIC_HOST?.trim(),
    );
    const requestUrl = new URL(request.url);
    const derivedHost = hasExplicitHost ? '' : requestUrl.host;
    const derivedScheme = hasExplicitHost ? '' : (requestUrl.protocol === 'http:' ? 'http' : 'https');

    const fingerprint = JSON.stringify([
        derivedHost,
        derivedScheme,
        Object.keys(bindings).sort().map((k) => [k, bindings[k]]),
    ]);

    if (cached && cached.fingerprint === fingerprint) {
        return cached.hosted;
    }

    const config = loadHostedConfig();
    if (!hasExplicitHost && derivedHost) {
        config.publicHost = derivedHost;
        if (!process.env.DIFFSTUDY_PUBLIC_SCHEME?.trim() && !process.env.DIFFLEARN_PUBLIC_SCHEME?.trim()) {
            config.publicScheme = derivedScheme as 'http' | 'https';
        }
    }

    const hosted = createHostedApp({ config });
    cached = { fingerprint, hosted };
    return hosted;
}

/** Reset the cached isolate instance; used by tests. */
export function resetWorkerApp(): void {
    cached = null;
}

const worker = {
    async fetch(request: Request, env: WorkerEnv = {}, ctx?: ExecutionContext): Promise<Response> {
        const hosted = resolveHostedApp(request, env);
        return hosted.app.fetch(request, env, ctx);
    },
};

export default worker;
