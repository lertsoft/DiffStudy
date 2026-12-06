import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import {
    effectiveModel,
    getProviderBaseUrl,
    getProviderEnvKey,
    getProviderLabel,
    isCLIProvider,
    rememberResolvedModel,
    resolvedModelKey,
    type Config,
    type LLMProvider,
} from '../config';
import { piDefaults } from './pi';
import type { CommandOutput } from './probes';
import { harnessCommand, isHarnessId, runProbeCommand, type HarnessProbeDeps } from './registry';

export interface ModelOption {
    id: string;
    label?: string;
    /** The provider uses this model when none is chosen. */
    default?: boolean;
    /** Thinking levels this model takes, when the provider says. */
    efforts?: string[];
}

export interface ModelList {
    models: ModelOption[];
    /** `cli`: asked the CLI; `api`: asked the API or local server; `builtin`: DiffStudy's own list; `none`: type a model id. */
    source: 'cli' | 'api' | 'builtin' | 'none';
    /** Why the CLI or API could not list its models. */
    error?: string;
}

const MODEL_LIST_TIMEOUT_MS = 20_000;

// Zero-width characters some CLIs pad their tables with.
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF]/g;

function clean(text: string): string {
    return text.replace(INVISIBLE, '').trim();
}

function firstLine(text: string): string {
    return text.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
}

/** `agent models`: "id - Name" lines, the default one ending in "(default)". */
export function parseCursorModels(stdout: string): ModelOption[] {
    const models: ModelOption[] = [];
    for (const raw of stdout.split('\n')) {
        const match = /^([A-Za-z0-9][\w.:/\-[\]=,]*)\s+-\s+(.+)$/.exec(clean(raw));
        if (!match) continue;
        const isDefault = /\(default\)\s*$/i.test(match[2]);
        const label = match[2].replace(/\s*\(default\)\s*$/i, '').trim();
        models.push({ id: match[1], label, ...(isDefault ? { default: true } : {}) });
    }
    return models;
}

interface CodexModel {
    slug?: unknown;
    display_name?: unknown;
    visibility?: unknown;
    priority?: unknown;
    supported_reasoning_levels?: Array<{ effort?: unknown }>;
}

/** `codex debug models`: JSON. Hidden models are left out; `configured` is config.toml's `model`. */
export function parseCodexModels(stdout: string, configured?: string): ModelOption[] {
    let parsed: { models?: CodexModel[] };
    try {
        parsed = JSON.parse(stdout) as { models?: CodexModel[] };
    } catch {
        return [];
    }
    const listed = (parsed.models ?? [])
        .filter((model) => typeof model.slug === 'string' && model.visibility !== 'hide')
        .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
    const defaultSlug = configured && listed.some((model) => model.slug === configured) ? configured : listed[0]?.slug;
    return listed.map((model) => {
        const efforts = (model.supported_reasoning_levels ?? [])
            .map((level) => level.effort)
            .filter((effort): effort is string => typeof effort === 'string');
        return {
            id: model.slug as string,
            ...(typeof model.display_name === 'string' ? { label: model.display_name } : {}),
            ...(model.slug === defaultSlug ? { default: true } : {}),
            ...(efforts.length ? { efforts } : {}),
        };
    });
}

/** `pi --list-models`: a table of provider and model; ids are `provider/model`. */
export function parsePiModels(stdout: string, defaults: { provider?: string; model?: string } = {}): ModelOption[] {
    const models: ModelOption[] = [];
    for (const raw of stdout.split('\n').slice(1)) {
        const [provider, model] = clean(raw).split(/\s+/);
        if (!provider || !model) continue;
        const isDefault = provider === defaults.provider && model === defaults.model;
        models.push({ id: `${provider}/${model}`, label: `${model} (${provider})`, ...(isDefault ? { default: true } : {}) });
    }
    return models;
}

/** `agy models`: one model per line, optionally "id - Name"; status lines are skipped. */
export function parseAgyModels(stdout: string): ModelOption[] {
    const models: ModelOption[] = [];
    for (const raw of stdout.split('\n')) {
        const line = clean(raw).replace(/^[-*•]\s+/, '');
        const match = /^([a-z0-9][\w.:/\-]*)(?:\s+[-–]\s+(.+))?$/i.exec(line);
        if (!match || !/[-.\d]/.test(match[1])) continue;
        models.push({ id: match[1], ...(match[2] ? { label: match[2].trim() } : {}) });
    }
    return models;
}

/** Claude Code takes aliases for the latest models, or a full model name. */
const CLAUDE_ALIASES: ModelOption[] = [
    { id: 'opus', label: 'Latest Opus' },
    { id: 'sonnet', label: 'Latest Sonnet' },
    { id: 'haiku', label: 'Latest Haiku' },
];

function codexConfiguredModel(env: NodeJS.ProcessEnv): string | undefined {
    try {
        const toml = readFileSync(join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'), 'utf-8');
        // Only top-level keys count; a [profile] table can set its own model.
        const top = toml.split(/^\s*\[/m)[0];
        return /^\s*model\s*=\s*"([^"]+)"/m.exec(top)?.[1];
    } catch {
        return undefined;
    }
}

const CLI_LISTS: Partial<Record<LLMProvider, { args: string[]; parse: (output: CommandOutput, env: NodeJS.ProcessEnv) => ModelOption[] }>> = {
    'cursor-cli': { args: ['models'], parse: (output) => parseCursorModels(output.stdout) },
    codex: { args: ['debug', 'models'], parse: (output, env) => parseCodexModels(output.stdout, codexConfiguredModel(env)) },
    pi: { args: ['--list-models'], parse: (output, env) => parsePiModels(output.stdout, piDefaults(env)) },
    antigravity: { args: ['models'], parse: (output) => parseAgyModels(output.stdout) },
};

// Models that cannot answer a chat request: embeddings, speech, images.
const NOT_CHAT = /embed|whisper|tts|audio|realtime|transcribe|speech|image|dall-e|moderation|aqa|robotics/i;
// OpenAI models that Chat Completions does not serve.
const OPENAI_NOT_CHAT = /search|computer-use|deep-research|codex|-pro\b|instruct/i;

/** OpenAI-compatible `GET /models`. OpenAI's own list is filtered to chat models, newest first; local servers keep their order. */
export function parseOpenAIModels(body: unknown, provider: LLMProvider): ModelOption[] {
    const data = (body as { data?: Array<{ id?: unknown; created?: unknown }> } | null)?.data ?? [];
    const listed = data.filter((m): m is { id: string; created?: unknown } => typeof m.id === 'string' && !NOT_CHAT.test(m.id));
    if (provider !== 'openai') return listed.map((m) => ({ id: m.id }));
    return listed
        .filter((m) => /^(gpt-|chatgpt-|o\d)/i.test(m.id) && !OPENAI_NOT_CHAT.test(m.id))
        .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
        .map((m) => ({ id: m.id }));
}

/** Anthropic `GET /v1/models`, which lists the newest model first. */
export function parseAnthropicModels(body: unknown): ModelOption[] {
    const data = (body as { data?: Array<{ id?: unknown; display_name?: unknown }> } | null)?.data ?? [];
    return data
        .filter((m): m is { id: string; display_name?: unknown } => typeof m.id === 'string')
        .map((m) => ({ id: m.id, ...(typeof m.display_name === 'string' ? { label: m.display_name } : {}) }));
}

/** Google `GET /v1beta/models`: Gemini models that generate content, previews and experiments last. */
export function parseGoogleModels(body: unknown): ModelOption[] {
    const data = (body as { models?: Array<{ name?: unknown; displayName?: unknown; supportedGenerationMethods?: unknown }> } | null)?.models ?? [];
    const models = data
        .filter((m) => typeof m.name === 'string' && Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => ({ id: (m.name as string).replace(/^models\//, ''), label: typeof m.displayName === 'string' ? m.displayName : undefined }))
        .filter((m) => /^gemini-/i.test(m.id) && !NOT_CHAT.test(m.id));
    const unstable = (id: string) => /preview|exp|latest/i.test(id);
    return [...models.filter((m) => !unstable(m.id)), ...models.filter((m) => unstable(m.id))]
        .map((m) => ({ id: m.id, ...(m.label ? { label: m.label } : {}) }));
}

export interface APIModelDeps {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
}

type APIConfig = Pick<Config, 'provider' | 'apiKey' | 'baseUrl'>;

/** Where to ask and how; the base URLs match what the chat client uses. */
function modelListRequest(config: APIConfig, env: NodeJS.ProcessEnv): { url: string; headers: Record<string, string> } {
    const trim = (url: string) => url.replace(/\/+$/, '');
    switch (config.provider) {
        case 'openai':
            return { url: `${trim(env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1')}/models`, headers: { Authorization: `Bearer ${config.apiKey}` } };
        case 'anthropic':
            return {
                url: `${trim(env.ANTHROPIC_BASE_URL?.trim() || 'https://api.anthropic.com')}/v1/models?limit=100`,
                headers: { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' },
            };
        case 'google':
            return { url: `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${encodeURIComponent(config.apiKey)}`, headers: {} };
        default:
            return { url: `${trim(config.baseUrl || '')}/models`, headers: {} };
    }
}

/**
 * Ask an API or local model server which models it has. The first one is
 * marked default: it is what DiffStudy uses when no model is chosen. Never throws.
 */
export async function listAPIModels(config: APIConfig, deps: APIModelDeps = {}): Promise<ModelList> {
    const env = deps.env ?? process.env;
    const doFetch = deps.fetch ?? fetch;
    const label = getProviderLabel(config.provider);
    if (!config.apiKey) return { models: [], source: 'none', error: `Set ${getProviderEnvKey(config.provider)} to list ${label} models.` };
    const { url, headers } = modelListRequest(config, env);
    let models: ModelOption[];
    try {
        const response = await doFetch(url, { headers, signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS) });
        if (!response.ok) {
            const body = await response.json().catch(() => null) as { error?: { message?: unknown } } | null;
            const message = typeof body?.error?.message === 'string' ? body.error.message : response.statusText;
            return { models: [], source: 'none', error: `${label} answered ${response.status}${message ? ` ${message}` : ''}.` };
        }
        const body: unknown = await response.json();
        models = config.provider === 'anthropic' ? parseAnthropicModels(body)
            : config.provider === 'google' ? parseGoogleModels(body)
                : parseOpenAIModels(body, config.provider);
    } catch (error) {
        const local = config.provider === 'ollama' || config.provider === 'lmstudio';
        const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : local ? `is not running at ${config.baseUrl}` : 'could not be reached';
        return { models: [], source: 'none', error: `${label} ${reason}.` };
    }
    if (!models.length) {
        const hint = config.provider === 'ollama' ? ' Pull one with `ollama pull <model>`.' : config.provider === 'lmstudio' ? ' Download or load one in LM Studio.' : '';
        return { models: [], source: 'none', error: `${label} has no chat models available.${hint}` };
    }
    // A reloaded list moves the default that runs with no model set, and the cache identity with it.
    rememberResolvedModel(config, models[0].id);
    return { models: models.map((m, i) => (i === 0 ? { ...m, default: true } : m)), source: 'api' };
}

const pendingResolutions = new Map<string, Promise<string>>();

/**
 * The model to use for an API or local provider with none configured: the
 * first one its list offers. Remembered per provider, server, and key, so
 * `effectiveModel` can name it afterwards. Concurrent callers share one
 * lookup. Throws when there is none.
 */
export function resolveDefaultModel(config: APIConfig, deps: APIModelDeps = {}): Promise<string> {
    const remembered = effectiveModel({ ...config, model: '' });
    if (remembered) return Promise.resolve(remembered);
    const key = resolvedModelKey(config);
    let pending = pendingResolutions.get(key);
    if (!pending) {
        pending = listAPIModels(config, deps).then((list) => {
            const model = list.models[0]?.id;
            if (!model) {
                throw new Error(`${list.error ?? `${getProviderLabel(config.provider)} listed no models.`} Or set DIFFSTUDY_MODEL to a model id.`);
            }
            return model;
        });
        pendingResolutions.set(key, pending);
        // A failed lookup (server down, bad key) is retried on the next run.
        pending.catch(() => undefined).finally(() => pendingResolutions.delete(key));
    }
    return pending;
}

/** The key and server `loadConfig` would give `provider`. */
function apiConfigFor(provider: LLMProvider, env: NodeJS.ProcessEnv): APIConfig {
    const envKey = getProviderEnvKey(provider);
    return { provider, apiKey: envKey ? env[envKey] || '' : 'local', baseUrl: getProviderBaseUrl(provider, env) };
}

/**
 * Models the provider offers, for the web model picker. CLIs are asked
 * directly, and API keys and local servers through their model list. Never throws.
 */
export async function listProviderModels(provider: LLMProvider, deps: HarnessProbeDeps & APIModelDeps = {}): Promise<ModelList> {
    const env = deps.env ?? process.env;
    if (provider === 'claude-code') return { models: CLAUDE_ALIASES, source: 'builtin' };

    const list = CLI_LISTS[provider];
    if (list && isHarnessId(provider)) {
        const output = await runProbeCommand(harnessCommand(provider, env), list.args, MODEL_LIST_TIMEOUT_MS, deps);
        if (output.notFound) return { models: [], source: 'none', error: `${harnessCommand(provider, env)} is not installed.` };
        if (output.timedOut) return { models: [], source: 'none', error: 'Timed out listing models.' };
        const models = output.code === 0 ? list.parse(output, env) : [];
        if (models.length) return { models, source: 'cli' };
        const detail = firstLine(output.stderr || output.stdout);
        return { models: [], source: 'none', error: detail || 'The CLI listed no models.' };
    }

    if (isCLIProvider(provider)) return { models: [], source: 'none' };
    return listAPIModels(apiConfigFor(provider, env), deps);
}
