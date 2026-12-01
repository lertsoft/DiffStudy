import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { readFileSync } from 'fs';
import {
    loadHostedConfig,
    loadHostedLimits,
    loadHostedCacheTtls,
    publicOrigin,
    DEFAULT_LIMITS,
    DEFAULT_CACHE_TTLS,
    DEFAULT_CLIENT_IP_HEADERS,
} from '../src/config';
import { resetLegacyEnvState, setLegacyNoticeSuppressed } from '@diffstudy/shared/env';
import { setConfigFileSource } from '@diffstudy/shared/config';

/**
 * Every variable this module reads. Cleared before each test so one case cannot
 * leak configuration into the next, and restored afterwards so the rest of the
 * suite sees the original environment.
 */
const MANAGED_ENV = [
    'NODE_ENV',
    'PORT',
    'DIFFSTUDY_PUBLIC_HOST',
    'DIFFSTUDY_PUBLIC_SCHEME',
    'DIFFSTUDY_BIND_HOST',
    'DIFFSTUDY_TRUST_PROXY',
    'DIFFSTUDY_CLIENT_IP_HEADERS',
    'DIFFSTUDY_TRUSTED_PROXY_HOPS',
    'DIFFSTUDY_LOG_LEVEL',
    'DIFFSTUDY_METRICS_ENABLED',
    'DIFFSTUDY_AI_ENABLED',
    'DIFFSTUDY_HOSTED_PROVIDER',
    'DIFFSTUDY_HOSTED_MODEL',
    'DIFFSTUDY_LLM_PROVIDER',
    'DIFFSTUDY_BASE_URL',
    'DIFFSTUDY_MAX_DIFF_BYTES',
    'DIFFSTUDY_MAX_JSON_BYTES',
    'DIFFSTUDY_MAX_FILES',
    'DIFFSTUDY_MAX_DIFF_LINES',
    'DIFFSTUDY_MAX_MODEL_INPUT_BYTES',
    'DIFFSTUDY_MAX_REQUEST_BYTES',
    'DIFFSTUDY_MAX_LIST_LIMIT',
    'DIFFSTUDY_MAX_NEIGHBOR_SCAN',
    'DIFFSTUDY_GITHUB_TIMEOUT_MS',
    'DIFFSTUDY_LLM_TIMEOUT_MS',
    'DIFFSTUDY_RPM_PER_IP',
    'DIFFSTUDY_AI_PER_DAY_PER_IP',
    'DIFFSTUDY_AI_CONCURRENCY',
    'DIFFSTUDY_DAILY_AI_SPEND_USD',
    'DIFFSTUDY_CACHE_IMMUTABLE_MS',
    'DIFFSTUDY_CACHE_LISTING_MS',
    'GITHUB_TOKEN',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GOOGLE_AI_API_KEY',
    'DIFFSTUDY_AUTH_ENABLED',
    'WORKOS_API_KEY',
    'WORKOS_CLIENT_ID',
    'WORKOS_COOKIE_PASSWORD',
    'DIFFSTUDY_GITHUB_PIPE_SLUG',
];

const ORIGINAL = Object.fromEntries(MANAGED_ENV.map((name) => [name, process.env[name]]));

beforeEach(() => {
    for (const name of MANAGED_ENV) delete process.env[name];
});

afterAll(() => {
    for (const [name, value] of Object.entries(ORIGINAL)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
});

describe('defaults', () => {
    test('limits fall back to the documented values', () => {
        expect(loadHostedLimits()).toEqual(DEFAULT_LIMITS);
    });

    test('cache TTLs fall back to the documented values', () => {
        expect(loadHostedCacheTtls()).toEqual(DEFAULT_CACHE_TTLS);
    });

    test('the server binds on all interfaces so a container is reachable', () => {
        expect(loadHostedConfig().bindHost).toBe('0.0.0.0');
    });

    // Counters describe internal load and cost, so they are opt-in.
    test('metrics are off by default', () => {
        expect(loadHostedConfig().metricsEnabled).toBe(false);
    });
});

describe('limit overrides', () => {
    test('valid values are accepted', () => {
        process.env.DIFFSTUDY_MAX_FILES = '50';
        process.env.DIFFSTUDY_MAX_NEIGHBOR_SCAN = '25';
        process.env.DIFFSTUDY_DAILY_AI_SPEND_USD = '1.25';
        process.env.DIFFSTUDY_RPM_PER_IP = '30';

        const limits = loadHostedLimits();
        expect(limits.maxFiles).toBe(50);
        expect(limits.maxNeighborScan).toBe(25);
        expect(limits.dailyAiSpendUsd).toBe(1.25);
        expect(limits.requestsPerMinutePerIp).toBe(30);
    });

    test('neighbor scan limits reject values outside the supported range', () => {
        process.env.DIFFSTUDY_MAX_NEIGHBOR_SCAN = '0';
        expect(() => loadHostedLimits()).toThrow('DIFFSTUDY_MAX_NEIGHBOR_SCAN');

        process.env.DIFFSTUDY_MAX_NEIGHBOR_SCAN = '101';
        expect(() => loadHostedLimits()).toThrow('DIFFSTUDY_MAX_NEIGHBOR_SCAN');
    });

    // A limit that silently falls back to a default is a limit the operator
    // thinks they set. Bad input fails startup instead.
    test('a non-numeric value fails loudly', () => {
        process.env.DIFFSTUDY_MAX_FILES = 'lots';
        expect(() => loadHostedLimits()).toThrow('DIFFSTUDY_MAX_FILES');
    });

    test('an out-of-range value fails loudly', () => {
        process.env.DIFFSTUDY_MAX_FILES = '0';
        expect(() => loadHostedLimits()).toThrow('DIFFSTUDY_MAX_FILES');

        process.env.DIFFSTUDY_MAX_FILES = '999999';
        expect(() => loadHostedLimits()).toThrow('DIFFSTUDY_MAX_FILES');
    });

    test('a fractional value for an integer limit fails loudly', () => {
        process.env.DIFFSTUDY_MAX_FILES = '10.5';
        expect(() => loadHostedLimits()).toThrow('DIFFSTUDY_MAX_FILES');
    });

    test('a negative spend cap fails loudly', () => {
        process.env.DIFFSTUDY_DAILY_AI_SPEND_USD = '-1';
        expect(() => loadHostedLimits()).toThrow('DIFFSTUDY_DAILY_AI_SPEND_USD');
    });

    test('an empty value falls back to the default', () => {
        process.env.DIFFSTUDY_MAX_FILES = '';
        expect(loadHostedLimits().maxFiles).toBe(DEFAULT_LIMITS.maxFiles);
    });

    // Zero is a meaningful setting: it disables AI without unsetting the key.
    test('a zero AI quota is accepted', () => {
        process.env.DIFFSTUDY_AI_PER_DAY_PER_IP = '0';
        process.env.DIFFSTUDY_DAILY_AI_SPEND_USD = '0';

        const limits = loadHostedLimits();
        expect(limits.aiRequestsPerDayPerIp).toBe(0);
        expect(limits.dailyAiSpendUsd).toBe(0);
    });
});

describe('public origin', () => {
    test('the host is configurable and never hardcoded', () => {
        process.env.DIFFSTUDY_PUBLIC_HOST = 'diffstudy.example';
        process.env.DIFFSTUDY_PUBLIC_SCHEME = 'https';
        expect(publicOrigin(loadHostedConfig())).toBe('https://diffstudy.example');
    });

    test('production defaults to https and development to http', () => {
        process.env.NODE_ENV = 'production';
        expect(loadHostedConfig().publicScheme).toBe('https');

        delete process.env.NODE_ENV;
        expect(loadHostedConfig().publicScheme).toBe('http');
    });

    test('an invalid scheme fails loudly', () => {
        process.env.DIFFSTUDY_PUBLIC_SCHEME = 'gopher';
        expect(() => loadHostedConfig()).toThrow('DIFFSTUDY_PUBLIC_SCHEME');
    });

    test('an invalid log level fails loudly', () => {
        process.env.DIFFSTUDY_LOG_LEVEL = 'chatty';
        expect(() => loadHostedConfig()).toThrow('DIFFSTUDY_LOG_LEVEL');
    });

    test('an invalid boolean fails loudly', () => {
        process.env.DIFFSTUDY_TRUST_PROXY = 'maybe';
        expect(() => loadHostedConfig()).toThrow('DIFFSTUDY_TRUST_PROXY');
    });

    test('booleans accept the usual spellings', () => {
        for (const value of ['1', 'true', 'yes', 'on', 'TRUE']) {
            process.env.DIFFSTUDY_TRUST_PROXY = value;
            expect(loadHostedConfig().trustProxy).toBe(true);
        }
        for (const value of ['0', 'false', 'no', 'off']) {
            process.env.DIFFSTUDY_TRUST_PROXY = value;
            expect(loadHostedConfig().trustProxy).toBe(false);
        }
    });

    // A production build is not evidence that a proxy is in front of the server,
    // and trusting the forwarded chain without one hands out free identities.
    test('proxy trust is off in production unless it is opted into', () => {
        process.env.NODE_ENV = 'production';
        expect(loadHostedConfig().trustProxy).toBe(false);

        process.env.DIFFSTUDY_TRUST_PROXY = 'true';
        expect(loadHostedConfig().trustProxy).toBe(true);
    });

    test('client ip headers default to verified platform headers', () => {
        expect(loadHostedConfig().clientIpHeaders).toEqual(DEFAULT_CLIENT_IP_HEADERS);
    });

    test('client ip headers are overridable and normalized', () => {
        process.env.DIFFSTUDY_CLIENT_IP_HEADERS = ' X-Real-IP , CF-Connecting-IP ';
        expect(loadHostedConfig().clientIpHeaders).toEqual(['x-real-ip', 'cf-connecting-ip']);
    });

    test('trusted proxy hops default to one and are bounded', () => {
        expect(loadHostedConfig().trustedProxyHops).toBe(1);

        process.env.DIFFSTUDY_TRUSTED_PROXY_HOPS = '3';
        expect(loadHostedConfig().trustedProxyHops).toBe(3);

        process.env.DIFFSTUDY_TRUSTED_PROXY_HOPS = '0';
        expect(() => loadHostedConfig()).toThrow(/DIFFSTUDY_TRUSTED_PROXY_HOPS/);
    });
});

/**
 * The whole hosted surface was configured with `DIFFLEARN_*` before the rename.
 * Ignoring those names on upgrade would relax every guardrail an operator had
 * tightened and re-enable AI spending they had switched off.
 */
describe('deprecated DiffLearn deployment variables', () => {
    const LEGACY_ENV = [
        'DIFFLEARN_PUBLIC_HOST',
        'DIFFLEARN_PUBLIC_SCHEME',
        'DIFFLEARN_LOG_LEVEL',
        'DIFFLEARN_METRICS_ENABLED',
        'DIFFLEARN_AI_ENABLED',
        'DIFFLEARN_MAX_FILES',
        'DIFFLEARN_RPM_PER_IP',
        'DIFFLEARN_DAILY_AI_SPEND_USD',
        'DIFFLEARN_CACHE_LISTING_MS',
        'DIFFLEARN_TRUST_PROXY',
    ];

    beforeEach(() => {
        for (const name of LEGACY_ENV) delete process.env[name];
        setLegacyNoticeSuppressed(true);
    });

    afterAll(() => {
        for (const name of LEGACY_ENV) delete process.env[name];
        resetLegacyEnvState();
    });

    test('legacy limits still apply', () => {
        process.env.DIFFLEARN_MAX_FILES = '42';
        process.env.DIFFLEARN_RPM_PER_IP = '17';
        process.env.DIFFLEARN_DAILY_AI_SPEND_USD = '2.5';

        const limits = loadHostedLimits();
        expect(limits.maxFiles).toBe(42);
        expect(limits.requestsPerMinutePerIp).toBe(17);
        expect(limits.dailyAiSpendUsd).toBe(2.5);
    });

    test('legacy cache TTLs still apply', () => {
        process.env.DIFFLEARN_CACHE_LISTING_MS = '5000';
        expect(loadHostedCacheTtls().listingMs).toBe(5_000);
    });

    // Re-enabling AI on upgrade would spend the operator's money without asking.
    test('a legacy AI kill switch is still honored', () => {
        process.env.DIFFLEARN_AI_ENABLED = 'false';
        const config = loadHostedConfig();

        expect(config.ai).toBeUndefined();
        expect(config.aiDisabledReason).toBeTruthy();
    });

    test('legacy host, scheme, and log level still apply', () => {
        process.env.DIFFLEARN_PUBLIC_HOST = 'legacy.example';
        process.env.DIFFLEARN_PUBLIC_SCHEME = 'https';
        process.env.DIFFLEARN_LOG_LEVEL = 'warn';

        const config = loadHostedConfig();
        expect(publicOrigin(config)).toBe('https://legacy.example');
        expect(config.logLevel).toBe('warn');
    });

    test('a legacy boolean still applies', () => {
        process.env.DIFFLEARN_METRICS_ENABLED = 'true';
        process.env.DIFFLEARN_TRUST_PROXY = 'true';

        const config = loadHostedConfig();
        expect(config.metricsEnabled).toBe(true);
        expect(config.trustProxy).toBe(true);
    });

    test('the current name wins over the legacy one', () => {
        process.env.DIFFLEARN_MAX_FILES = '42';
        process.env.DIFFSTUDY_MAX_FILES = '77';
        expect(loadHostedLimits().maxFiles).toBe(77);
    });

    // An exported-but-empty variable is a common deploy accident.
    test('an empty current value does not mask the legacy one', () => {
        process.env.DIFFSTUDY_MAX_FILES = '';
        process.env.DIFFLEARN_MAX_FILES = '42';
        expect(loadHostedLimits().maxFiles).toBe(42);
    });

    // Validation must not be bypassed just because the value came from the alias.
    test('an invalid legacy value still fails loudly', () => {
        process.env.DIFFLEARN_MAX_FILES = 'lots';
        expect(() => loadHostedLimits()).toThrow('DIFFSTUDY_MAX_FILES');
    });
});

describe('hosted AI provider selection', () => {
    test('is disabled when no credential is present', () => {
        const config = loadHostedConfig();
        expect(config.ai).toBeUndefined();
        expect(config.aiDisabledReason).toBeTruthy();
    });

    test('is disabled explicitly by flag even when a key exists', () => {
        process.env.OPENAI_API_KEY = 'sk-test';
        process.env.DIFFSTUDY_AI_ENABLED = 'false';

        const config = loadHostedConfig();
        expect(config.ai).toBeUndefined();
        expect(config.aiDisabledReason).toContain('DIFFSTUDY_AI_ENABLED');
    });

    test('enables an SDK provider when its key is present', () => {
        process.env.OPENAI_API_KEY = 'sk-test';
        const config = loadHostedConfig();

        expect(config.ai?.provider).toBe('openai');
        expect(config.ai?.config.useCLI).toBe(false);
    });

    /**
     * The CLI providers spawn `claude`/`gemini`/`codex` on the host. On a shared
     * server that would run a stranger's request through the operator's own local
     * credentials, so hosted mode refuses them outright rather than degrading.
     */
    test('spawn-based CLI providers are refused', () => {
        for (const provider of ['claude-code', 'gemini-cli', 'codex', 'cursor-cli']) {
            process.env.DIFFSTUDY_HOSTED_PROVIDER = provider;
            const config = loadHostedConfig();

            expect(config.ai).toBeUndefined();
            expect(config.aiDisabledReason).toContain(provider);
        }
    });

    // Local inference has no per-token cost and no shared credential.
    test('local providers need no API key', () => {
        for (const provider of ['ollama', 'lmstudio']) {
            process.env.DIFFSTUDY_HOSTED_PROVIDER = provider;
            expect(loadHostedConfig().ai?.provider).toBe(provider);
        }
    });

    /**
     * The base URL must follow the provider chosen here. It previously came from
     * whatever provider `loadConfig()` auto-detected, so selecting `ollama` on a
     * machine with no local provider detected left the base URL empty and the
     * OpenAI-compatible client silently posted prompts to api.openai.com.
     */
    test('a local provider gets its own base URL rather than the detected provider’s', () => {
        process.env.DIFFSTUDY_LLM_PROVIDER = 'openai';
        process.env.OPENAI_API_KEY = 'sk-test';
        process.env.DIFFSTUDY_HOSTED_PROVIDER = 'ollama';

        const config = loadHostedConfig();
        expect(config.ai?.provider).toBe('ollama');
        expect(config.ai?.config.baseUrl).toBe('http://localhost:11434/v1');
    });

    test('lmstudio gets its own port rather than ollama’s', () => {
        process.env.DIFFSTUDY_HOSTED_PROVIDER = 'lmstudio';
        expect(loadHostedConfig().ai?.config.baseUrl).toBe('http://localhost:1234/v1');
    });

    // A remote provider must not inherit a local endpoint either: that would send
    // the operator's API key to whatever is listening on localhost.
    test('a remote provider does not inherit a local base URL', () => {
        process.env.DIFFSTUDY_LLM_PROVIDER = 'ollama';
        process.env.OPENAI_API_KEY = 'sk-test';
        process.env.DIFFSTUDY_HOSTED_PROVIDER = 'openai';

        expect(loadHostedConfig().ai?.config.baseUrl).toBeUndefined();
    });

    test('an explicit base URL overrides the provider default', () => {
        process.env.DIFFSTUDY_HOSTED_PROVIDER = 'ollama';
        process.env.DIFFSTUDY_BASE_URL = 'http://gpu-box.internal:11434/v1';

        expect(loadHostedConfig().ai?.config.baseUrl).toBe('http://gpu-box.internal:11434/v1');
    });

    test('the model is pinned to a cheap default per provider', () => {
        process.env.OPENAI_API_KEY = 'sk-test';
        expect(loadHostedConfig().ai?.model).toBe('gpt-4o-mini');

        process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
        process.env.DIFFSTUDY_HOSTED_PROVIDER = 'anthropic';
        expect(loadHostedConfig().ai?.model).toBe('claude-3-5-haiku-20241022');
    });

    test('the pinned model is overridable by the operator', () => {
        process.env.OPENAI_API_KEY = 'sk-test';
        process.env.DIFFSTUDY_HOSTED_MODEL = 'gpt-4o';
        expect(loadHostedConfig().ai?.model).toBe('gpt-4o');
    });

    test('ignores local ~/.diffstudy dotfiles so host CLI settings do not leak into hosted mode', () => {
        setConfigFileSource({
            file: '/virtual/.diffstudy',
            legacyFile: '/virtual/.difflearn',
            exists: (candidate) => candidate === '/virtual/.diffstudy',
            read: () => 'DIFFSTUDY_LLM_PROVIDER=ollama\n',
        });
        try {
            const config = loadHostedConfig();
            expect(config.ai).toBeUndefined();
            expect(config.aiDisabledReason).toBeTruthy();
        } finally {
            setConfigFileSource(null);
        }
    });

    test('a provider selected without its key is disabled with a reason', () => {
        process.env.DIFFSTUDY_HOSTED_PROVIDER = 'anthropic';
        const config = loadHostedConfig();

        expect(config.ai).toBeUndefined();
        expect(config.aiDisabledReason).toContain('ANTHROPIC_API_KEY');
    });

    // The CLI auto-detects a local provider, which is right there and wrong here.
    test('hosted selection overrides the CLI provider preference', () => {
        process.env.DIFFSTUDY_LLM_PROVIDER = 'claude-code';
        process.env.OPENAI_API_KEY = 'sk-test';
        process.env.DIFFSTUDY_HOSTED_PROVIDER = 'openai';

        expect(loadHostedConfig().ai?.provider).toBe('openai');
    });
});

/**
 * The README limits table is an operator-facing contract: someone reads it to
 * decide what to override. Hand-written numbers drift from the code silently,
 * so they are checked here instead of trusted.
 */
describe('documented defaults', () => {
    const DOCUMENTED: Record<string, keyof typeof DEFAULT_LIMITS> = {
        DIFFSTUDY_MAX_DIFF_BYTES: 'maxUpstreamDiffBytes',
        DIFFSTUDY_MAX_JSON_BYTES: 'maxUpstreamJsonBytes',
        DIFFSTUDY_MAX_FILES: 'maxFiles',
        DIFFSTUDY_MAX_DIFF_LINES: 'maxDiffLines',
        DIFFSTUDY_MAX_FILE_DIFF_BYTES: 'maxFileDiffBytes',
        DIFFSTUDY_MAX_MODEL_INPUT_BYTES: 'maxModelInputBytes',
        DIFFSTUDY_MAX_REQUEST_BYTES: 'maxRequestBodyBytes',
        DIFFSTUDY_MAX_QUESTION_CHARS: 'maxQuestionChars',
        DIFFSTUDY_MAX_LIST_LIMIT: 'maxListLimit',
        DIFFSTUDY_MAX_NEIGHBOR_SCAN: 'maxNeighborScan',
        DIFFSTUDY_RPM_PER_IP: 'requestsPerMinutePerIp',
        DIFFSTUDY_GITHUB_TIMEOUT_MS: 'githubTimeoutMs',
        DIFFSTUDY_LLM_TIMEOUT_MS: 'llmTimeoutMs',
        DIFFSTUDY_AI_PER_DAY_PER_IP: 'aiRequestsPerDayPerIp',
        DIFFSTUDY_AI_CONCURRENCY: 'aiConcurrencyGlobal',
        DIFFSTUDY_AI_CONCURRENCY_PER_IP: 'aiConcurrencyPerIp',
        DIFFSTUDY_DAILY_AI_SPEND_USD: 'dailyAiSpendUsd',
    };

    /** Accepts the forms the table uses: `120`, `64 KiB`, `1 MiB`. */
    const parseValue = (cell: string): number | null => {
        const match = cell.trim().match(/^([\d.]+)(?:\s*(KiB|MiB))?$/);
        if (!match) return null;
        const scale = match[2] === 'MiB' ? 1024 * 1024 : match[2] === 'KiB' ? 1024 : 1;
        return Number(match[1]) * scale;
    };

    const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf-8');

    test('every limit in the README table matches the code', () => {
        const documented = new Map<string, number>();

        for (const line of readme.split('\n')) {
            const cells = line.split('|').map((cell) => cell.trim());
            const name = cells[1]?.replace(/`/g, '');
            if (!name || !(name in DOCUMENTED)) continue;

            const value = parseValue(cells[2] ?? '');
            expect(value, `${name} has an unparseable default in the README`).not.toBeNull();
            documented.set(name, value!);
        }

        // A limit dropped from the table is drift too, so absence fails as well.
        for (const [name, key] of Object.entries(DOCUMENTED)) {
            expect(documented.get(name), `${name} is missing from the README table`)
                .toBe(DEFAULT_LIMITS[key]);
        }
    });
});

describe('GitHub token', () => {
    test('is read from the environment when present', () => {
        process.env.GITHUB_TOKEN = 'ghp_example';
        expect(loadHostedConfig().githubToken).toBe('ghp_example');
    });

    // Anonymous GitHub access is 60 requests per hour, which is unusable in
    // public, so the absence of a token is a deployment problem worth noticing.
    test('is undefined rather than empty when unset', () => {
        expect(loadHostedConfig().githubToken).toBeUndefined();

        process.env.GITHUB_TOKEN = '   ';
        expect(loadHostedConfig().githubToken).toBeUndefined();
    });
});

describe('WorkOS authentication', () => {
    test('is disabled by default', () => {
        const config = loadHostedConfig();
        expect(config.auth).toBeUndefined();
        expect(config.authDisabledReason).toContain('DIFFSTUDY_AUTH_ENABLED');
    });

    test('requires all WorkOS credentials when enabled', () => {
        process.env.DIFFSTUDY_AUTH_ENABLED = 'true';
        expect(loadHostedConfig().authDisabledReason).toContain('WORKOS_API_KEY');

        process.env.WORKOS_API_KEY = 'sk_test';
        expect(loadHostedConfig().authDisabledReason).toContain('WORKOS_CLIENT_ID');

        process.env.WORKOS_CLIENT_ID = 'client_test';
        expect(loadHostedConfig().authDisabledReason).toContain('WORKOS_COOKIE_PASSWORD');
    });

    test('rejects a cookie password shorter than 32 characters', () => {
        process.env.DIFFSTUDY_AUTH_ENABLED = 'true';
        process.env.WORKOS_API_KEY = 'sk_test';
        process.env.WORKOS_CLIENT_ID = 'client_test';
        process.env.WORKOS_COOKIE_PASSWORD = 'too-short';

        expect(loadHostedConfig().authDisabledReason).toContain('32 characters');
    });

    test('enables auth when fully configured', () => {
        process.env.DIFFSTUDY_AUTH_ENABLED = 'true';
        process.env.WORKOS_API_KEY = 'sk_test';
        process.env.WORKOS_CLIENT_ID = 'client_test';
        process.env.WORKOS_COOKIE_PASSWORD = 'x'.repeat(32);
        process.env.DIFFSTUDY_GITHUB_PIPE_SLUG = 'github-custom';

        const config = loadHostedConfig();
        expect(config.auth).toMatchObject({
            enabled: true,
            apiKey: 'sk_test',
            clientId: 'client_test',
            cookiePassword: 'x'.repeat(32),
            githubPipeSlug: 'github-custom',
        });
        expect(config.authDisabledReason).toBeUndefined();
    });
});
