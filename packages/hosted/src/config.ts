/**
 * Hosted-mode configuration.
 *
 * Every limit here is a public-internet guardrail, so all of them are explicit
 * and configurable rather than implied by whatever the upstream library happens
 * to default to. The values below are conservative starting points meant to be
 * tightened or relaxed against real traffic.
 *
 * Hosted mode deliberately cannot use the CLI-subscription providers that the
 * local CLI supports: those spawn `claude`/`gemini`/`codex` on the machine
 * running the server, which on a shared host would run one visitor's request
 * through the operator's local credentials.
 */

import {
    isLocalProvider,
    loadConfig,
    providerDefaultBaseUrl,
    type Config,
    type LLMProvider,
} from '@diffstudy/shared/config';
import { readEnv } from '@diffstudy/shared/env';

/** Providers the hosted server may use. Spawn-based CLI providers are excluded. */
const HOSTED_ALLOWED_PROVIDERS = new Set<LLMProvider>([
    'openai',
    'anthropic',
    'google',
    'ollama',
    'lmstudio',
]);

export interface HostedLimits {
    /** Largest diff body read from GitHub. Larger responses are truncated. */
    maxUpstreamDiffBytes: number;
    /** Largest JSON response read from GitHub. */
    maxUpstreamJsonBytes: number;
    /** Largest number of files returned in one diff response. */
    maxFiles: number;
    /** Largest number of diff lines returned in one response. */
    maxDiffLines: number;
    /** Per-file diff byte cap; a single huge file cannot consume the whole budget. */
    maxFileDiffBytes: number;
    /** Largest prompt payload handed to the model. */
    maxModelInputBytes: number;
    /** Largest accepted request body. */
    maxRequestBodyBytes: number;
    /** Largest accepted free-text question. */
    maxQuestionChars: number;
    /** Commit/PR list page size ceiling. */
    maxListLimit: number;
    /** Maximum items scanned when resolving prev/next neighbors. */
    maxNeighborScan: number;
    githubTimeoutMs: number;
    llmTimeoutMs: number;
    /** Read requests per IP per minute, protecting the shared GitHub quota. */
    requestsPerMinutePerIp: number;
    /** AI requests per IP per rolling day. */
    aiRequestsPerDayPerIp: number;
    /** In-flight AI requests per IP. */
    aiConcurrencyPerIp: number;
    /** In-flight AI requests across the whole server. */
    aiConcurrencyGlobal: number;
    /** Hard ceiling on estimated model spend per rolling day, in USD. */
    dailyAiSpendUsd: number;
}

export interface HostedCacheTtls {
    /** Immutable content (a diff between two fixed SHAs) can be held a long time. */
    immutableMs: number;
    /** Mutable listings: branch heads, open PR lists, commit lists. */
    listingMs: number;
    /** Repository metadata, which changes rarely but does change. */
    repoMetaMs: number;
    /** Cached AI answers for immutable diff content. */
    aiMs: number;
}

export interface HostedAuthConfig {
    enabled: boolean;
    apiKey: string;
    clientId: string;
    cookiePassword: string;
    githubPipeSlug: string;
}

export interface HostedConfig {
    /** Public hostname, used for canonical links and the CORS allowlist. */
    publicHost: string;
    /** `https` unless explicitly overridden for local testing. */
    publicScheme: 'http' | 'https';
    port: number;
    bindHost: string;
    isProduction: boolean;
    /**
     * Trust forwarded client-address headers. Must be enabled explicitly: it is
     * only safe when every request reaches this server through a proxy that
     * rewrites or appends those headers.
     */
    trustProxy: boolean;
    /**
     * Headers the hosting platform sets to the verified client address, tried
     * before the forwarded chain. Fly sets `fly-client-ip`, Cloudflare sets
     * `cf-connecting-ip`.
     */
    clientIpHeaders: string[];
    /**
     * How many trusted proxies sit in front of this server. The forwarded chain
     * is read this many entries from the right, so entries a client injected on
     * the left are never used as an identity.
     */
    trustedProxyHops: number;
    githubToken?: string;
    /** Resolved LLM settings, or undefined when AI is disabled. */
    ai?: {
        config: Config;
        provider: LLMProvider;
        model: string;
    };
    aiDisabledReason?: string;
    auth?: HostedAuthConfig;
    authDisabledReason?: string;
    limits: HostedLimits;
    cacheTtls: HostedCacheTtls;
    /** Emit a `/metrics` endpoint. Off by default so counters are not public. */
    metricsEnabled: boolean;
    logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export const DEFAULT_LIMITS: HostedLimits = {
    // GitHub itself stops at 1 MB of raw diff data, so reading past that only
    // buys truncated content.
    maxUpstreamDiffBytes: 1024 * 1024,
    maxUpstreamJsonBytes: 8 * 1024 * 1024,
    maxFiles: 300,
    maxDiffLines: 20_000,
    maxFileDiffBytes: 512 * 1024,
    maxModelInputBytes: 200 * 1024,
    maxRequestBodyBytes: 64 * 1024,
    maxQuestionChars: 2_000,
    maxListLimit: 100,
    maxNeighborScan: 100,
    githubTimeoutMs: 60_000,
    llmTimeoutMs: 90_000,
    requestsPerMinutePerIp: 120,
    aiRequestsPerDayPerIp: 5,
    aiConcurrencyPerIp: 2,
    aiConcurrencyGlobal: 8,
    dailyAiSpendUsd: 5,
};

export const DEFAULT_CACHE_TTLS: HostedCacheTtls = {
    immutableMs: 7 * 24 * 60 * 60 * 1000,
    listingMs: 60 * 1000,
    repoMetaMs: 10 * 60 * 1000,
    aiMs: 30 * 24 * 60 * 60 * 1000,
};

/**
 * Every setting here is read through `readEnv`, so a deployment configured under
 * the pre-rename `DIFFLEARN_*` names keeps its limits, cache TTLs, and AI switch.
 * Falling back to the defaults on upgrade would quietly re-enable AI spending and
 * relax guardrails an operator had deliberately tightened.
 */
function envInt(name: string, fallback: number, min: number, max: number): number {
    const raw = readEnv(name);
    if (raw === undefined || raw.trim() === '') return fallback;

    const value = Number(raw.trim());
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
        throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max}, got "${raw}".`);
    }
    return value;
}

function envNumber(name: string, fallback: number, min: number, max: number): number {
    const raw = readEnv(name);
    if (raw === undefined || raw.trim() === '') return fallback;

    const value = Number(raw.trim());
    if (!Number.isFinite(value) || value < min || value > max) {
        throw new Error(`Invalid ${name}: expected a number between ${min} and ${max}, got "${raw}".`);
    }
    return value;
}

/** Read a trimmed string setting, honoring the pre-rename alias. */
function envString(name: string): string | undefined {
    const raw = readEnv(name)?.trim();
    return raw ? raw : undefined;
}

/**
 * Headers a hosting platform sets to the verified client address.
 *
 * These are safe to prefer over the forwarded chain only because the platform
 * overwrites whatever the client sent. An operator who lists a header their
 * platform does not set would be trusting client input, so the list is
 * conservative and explicit.
 */
export const DEFAULT_CLIENT_IP_HEADERS = ['fly-client-ip', 'cf-connecting-ip', 'true-client-ip'];

function parseHeaderList(raw: string | undefined, fallback: string[]): string[] {
    if (raw === undefined || raw.trim() === '') return fallback;

    const headers = raw
        .split(',')
        .map((header) => header.trim().toLowerCase())
        .filter(Boolean);

    if (headers.length === 0) {
        throw new Error('Invalid DIFFSTUDY_CLIENT_IP_HEADERS: expected a comma-separated list of header names.');
    }
    return headers;
}

function envBool(name: string, fallback: boolean): boolean {
    const raw = readEnv(name)?.trim().toLowerCase();
    if (raw === undefined || raw === '') return fallback;
    if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
    if (['0', 'false', 'no', 'off'].includes(raw)) return false;
    throw new Error(`Invalid ${name}: expected a boolean, got "${raw}".`);
}

export function loadHostedLimits(): HostedLimits {
    return {
        maxUpstreamDiffBytes: envInt('DIFFSTUDY_MAX_DIFF_BYTES', DEFAULT_LIMITS.maxUpstreamDiffBytes, 1024, 16 * 1024 * 1024),
        maxUpstreamJsonBytes: envInt('DIFFSTUDY_MAX_JSON_BYTES', DEFAULT_LIMITS.maxUpstreamJsonBytes, 1024, 64 * 1024 * 1024),
        maxFiles: envInt('DIFFSTUDY_MAX_FILES', DEFAULT_LIMITS.maxFiles, 1, 5_000),
        maxDiffLines: envInt('DIFFSTUDY_MAX_DIFF_LINES', DEFAULT_LIMITS.maxDiffLines, 100, 500_000),
        maxFileDiffBytes: envInt('DIFFSTUDY_MAX_FILE_DIFF_BYTES', DEFAULT_LIMITS.maxFileDiffBytes, 1024, 8 * 1024 * 1024),
        maxModelInputBytes: envInt('DIFFSTUDY_MAX_MODEL_INPUT_BYTES', DEFAULT_LIMITS.maxModelInputBytes, 1024, 4 * 1024 * 1024),
        maxRequestBodyBytes: envInt('DIFFSTUDY_MAX_REQUEST_BYTES', DEFAULT_LIMITS.maxRequestBodyBytes, 512, 4 * 1024 * 1024),
        maxQuestionChars: envInt('DIFFSTUDY_MAX_QUESTION_CHARS', DEFAULT_LIMITS.maxQuestionChars, 16, 20_000),
        maxListLimit: envInt('DIFFSTUDY_MAX_LIST_LIMIT', DEFAULT_LIMITS.maxListLimit, 1, 100),
        maxNeighborScan: envInt('DIFFSTUDY_MAX_NEIGHBOR_SCAN', DEFAULT_LIMITS.maxNeighborScan, 1, 100),
        githubTimeoutMs: envInt('DIFFSTUDY_GITHUB_TIMEOUT_MS', DEFAULT_LIMITS.githubTimeoutMs, 1_000, 300_000),
        llmTimeoutMs: envInt('DIFFSTUDY_LLM_TIMEOUT_MS', DEFAULT_LIMITS.llmTimeoutMs, 1_000, 600_000),
        requestsPerMinutePerIp: envInt('DIFFSTUDY_RPM_PER_IP', DEFAULT_LIMITS.requestsPerMinutePerIp, 1, 100_000),
        aiRequestsPerDayPerIp: envInt('DIFFSTUDY_AI_PER_DAY_PER_IP', DEFAULT_LIMITS.aiRequestsPerDayPerIp, 0, 100_000),
        aiConcurrencyPerIp: envInt('DIFFSTUDY_AI_CONCURRENCY_PER_IP', DEFAULT_LIMITS.aiConcurrencyPerIp, 1, 100),
        aiConcurrencyGlobal: envInt('DIFFSTUDY_AI_CONCURRENCY', DEFAULT_LIMITS.aiConcurrencyGlobal, 1, 1_000),
        dailyAiSpendUsd: envNumber('DIFFSTUDY_DAILY_AI_SPEND_USD', DEFAULT_LIMITS.dailyAiSpendUsd, 0, 100_000),
    };
}

export function loadHostedCacheTtls(): HostedCacheTtls {
    return {
        immutableMs: envInt('DIFFSTUDY_CACHE_IMMUTABLE_MS', DEFAULT_CACHE_TTLS.immutableMs, 0, 365 * 24 * 60 * 60 * 1000),
        listingMs: envInt('DIFFSTUDY_CACHE_LISTING_MS', DEFAULT_CACHE_TTLS.listingMs, 0, 60 * 60 * 1000),
        repoMetaMs: envInt('DIFFSTUDY_CACHE_REPO_MS', DEFAULT_CACHE_TTLS.repoMetaMs, 0, 24 * 60 * 60 * 1000),
        aiMs: envInt('DIFFSTUDY_CACHE_AI_MS', DEFAULT_CACHE_TTLS.aiMs, 0, 365 * 24 * 60 * 60 * 1000),
    };
}

/**
 * Resolve the LLM settings for hosted mode, or explain why AI is off.
 *
 * `loadConfig()` auto-detects local CLI tooling, which is right for the CLI and
 * wrong here, so the provider is checked against an allowlist and the model is
 * pinned server-side. Clients never choose a provider or model.
 */
function resolveHostedAi(): Pick<HostedConfig, 'ai' | 'aiDisabledReason'> {
    if (!envBool('DIFFSTUDY_AI_ENABLED', true)) {
        return { aiDisabledReason: 'disabled by DIFFSTUDY_AI_ENABLED' };
    }

    let config: Config;
    try {
        config = loadConfig({ quiet: true, skipConfigFile: true });
    } catch (error) {
        return { aiDisabledReason: error instanceof Error ? error.message : 'could not load LLM config' };
    }

    const provider = (envString('DIFFSTUDY_HOSTED_PROVIDER') || config.provider) as LLMProvider;

    if (!HOSTED_ALLOWED_PROVIDERS.has(provider)) {
        return {
            aiDisabledReason:
                `provider "${provider}" is not available in hosted mode; `
                + 'set DIFFSTUDY_HOSTED_PROVIDER to openai, anthropic, google, ollama, or lmstudio',
        };
    }

    const needsKey = !isLocalProvider(provider);
    const keyEnv = provider === 'openai'
        ? 'OPENAI_API_KEY'
        : provider === 'anthropic'
            ? 'ANTHROPIC_API_KEY'
            : 'GOOGLE_AI_API_KEY';
    const apiKey = needsKey ? (process.env[keyEnv] || '') : 'local';

    if (needsKey && !apiKey) {
        return { aiDisabledReason: `${keyEnv} is not set` };
    }

    const model = envString('DIFFSTUDY_HOSTED_MODEL') || defaultHostedModel(provider);

    // The base URL must follow the provider chosen *here*, not the one
    // `loadConfig()` auto-detected: carrying the detected provider's URL over
    // would leave a local provider with no endpoint, and the OpenAI-compatible
    // client would then quietly fall back to api.openai.com and send prompts to
    // a vendor the operator never configured.
    const baseUrl = envString('DIFFSTUDY_BASE_URL') || providerDefaultBaseUrl(provider);

    if (isLocalProvider(provider) && !baseUrl) {
        return { aiDisabledReason: `no base URL for local provider "${provider}"` };
    }

    return {
        ai: {
            provider,
            model,
            config: {
                ...config,
                provider,
                model,
                apiKey,
                baseUrl,
                useCLI: false,
            },
        },
    };
}

/** Cheap, fast defaults; a hosted server pays for every token. */
function defaultHostedModel(provider: LLMProvider): string {
    switch (provider) {
        case 'openai':
            return 'gpt-4o-mini';
        case 'anthropic':
            return 'claude-3-5-haiku-20241022';
        case 'google':
            return 'gemini-2.0-flash';
        case 'ollama':
            return 'llama3.2';
        default:
            return 'local-model';
    }
}

function resolveHostedAuth(): Pick<HostedConfig, 'auth' | 'authDisabledReason'> {
    if (!envBool('DIFFSTUDY_AUTH_ENABLED', false)) {
        return { authDisabledReason: 'disabled by DIFFSTUDY_AUTH_ENABLED' };
    }

    const apiKey = envString('WORKOS_API_KEY');
    const clientId = envString('WORKOS_CLIENT_ID');
    const cookiePassword = envString('WORKOS_COOKIE_PASSWORD');

    if (!apiKey) {
        return { authDisabledReason: 'WORKOS_API_KEY is not set' };
    }
    if (!clientId) {
        return { authDisabledReason: 'WORKOS_CLIENT_ID is not set' };
    }
    if (!cookiePassword) {
        return { authDisabledReason: 'WORKOS_COOKIE_PASSWORD is not set' };
    }
    if (cookiePassword.length < 32) {
        return {
            authDisabledReason: 'WORKOS_COOKIE_PASSWORD must be at least 32 characters',
        };
    }

    return {
        auth: {
            enabled: true,
            apiKey,
            clientId,
            cookiePassword,
            githubPipeSlug: envString('DIFFSTUDY_GITHUB_PIPE_SLUG') || 'github',
        },
    };
}

export function loadHostedConfig(): HostedConfig {
    const isProduction = (process.env.NODE_ENV || '').toLowerCase() === 'production';
    const publicHost = envString('DIFFSTUDY_PUBLIC_HOST') || 'localhost:8080';
    const scheme = envString('DIFFSTUDY_PUBLIC_SCHEME')?.toLowerCase();

    if (scheme && scheme !== 'http' && scheme !== 'https') {
        throw new Error(`Invalid DIFFSTUDY_PUBLIC_SCHEME: expected http or https, got "${scheme}".`);
    }

    const logLevel = (envString('DIFFSTUDY_LOG_LEVEL')?.toLowerCase() || 'info');
    if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
        throw new Error(`Invalid DIFFSTUDY_LOG_LEVEL: got "${logLevel}".`);
    }

    return {
        publicHost,
        publicScheme: (scheme as 'http' | 'https') || (isProduction ? 'https' : 'http'),
        port: envInt('PORT', 8080, 1, 65535),
        bindHost: envString('DIFFSTUDY_BIND_HOST') || '0.0.0.0',
        isProduction,
        // Deliberately not derived from NODE_ENV. A production build is not
        // evidence that a proxy is in front of this server, and trusting the
        // forwarded chain without one lets any client mint identities and walk
        // straight through the HTTP, AI, and concurrency limits.
        trustProxy: envBool('DIFFSTUDY_TRUST_PROXY', false),
        clientIpHeaders: parseHeaderList(
            envString('DIFFSTUDY_CLIENT_IP_HEADERS'),
            DEFAULT_CLIENT_IP_HEADERS,
        ),
        trustedProxyHops: envInt('DIFFSTUDY_TRUSTED_PROXY_HOPS', 1, 1, 16),
        githubToken: process.env.GITHUB_TOKEN?.trim() || undefined,
        ...resolveHostedAi(),
        ...resolveHostedAuth(),
        limits: loadHostedLimits(),
        cacheTtls: loadHostedCacheTtls(),
        metricsEnabled: envBool('DIFFSTUDY_METRICS_ENABLED', false),
        logLevel: logLevel as HostedConfig['logLevel'],
    };
}

export function publicOrigin(config: HostedConfig): string {
    return `${config.publicScheme}://${config.publicHost}`;
}
