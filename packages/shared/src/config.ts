export type LLMProvider =
    | 'openai'
    | 'anthropic'
    | 'google'
    | 'ollama'
    | 'lmstudio'
    | 'claude-code'
    | 'codex'
    | 'cursor-cli'
    | 'antigravity'
    | 'pi';

type SpawnStdio = Array<'pipe' | 'inherit' | 'ignore'> | 'pipe' | 'inherit' | 'ignore';

interface SpawnLikeProcess {
    stdout: { on: (event: 'data', listener: (data: Buffer | string) => void) => void };
    stderr: { on: (event: 'data', listener: (data: Buffer | string) => void) => void };
    stdin: { write: (input: string) => void; end: () => void };
    /**
     * Only the two lifecycle events the LLM client consumes, each with its real
     * payload type. An untyped `(...args: unknown[])` listener would force the
     * call sites to cast the exit code and error back out of `unknown`.
     */
    on: ((event: 'close', listener: (code: number | null) => void) => void)
        & ((event: 'error', listener: (err: Error) => void) => void);
    kill?: (signal?: NodeJS.Signals) => unknown;
}

export interface SpawnLikeOptions {
    stdio?: SpawnStdio;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}

export type SpawnLike = (command: string, args: string[], options: SpawnLikeOptions) => SpawnLikeProcess;

export interface Config {
    provider: LLMProvider;
    model: string;
    /** Thinking level from DIFFSTUDY_EFFORT; unset leaves the provider's default. */
    effort?: string;
    apiKey: string;
    baseUrl?: string;  // Custom API base URL (for Ollama/LM Studio)
    temperature?: number;
    maxTokens?: number;
    useCLI: boolean;  // Whether using CLI-based provider
    /** `chosen`: DIFFSTUDY_LLM_PROVIDER is set; `detected`: an API key picked it; `default`: nothing was set up. */
    providerSource?: 'chosen' | 'detected' | 'default';
    spawner?: SpawnLike; // For testing
}

interface ProviderDefaults {
    model: string;
    envKey: string;
    cli?: boolean;
    command?: string;
    authCommand?: string[];
    authHint?: string[];
    baseUrl?: string;  // Default API base URL
    noApiKey?: boolean;  // Provider doesn't require API key
}

// API and local providers have no built-in model: with DIFFSTUDY_MODEL unset,
// the client uses the first model the account or server lists (see
// `resolveDefaultModel`).
const PROVIDER_DEFAULTS: Record<LLMProvider, ProviderDefaults> = {
    openai: { model: '', envKey: 'OPENAI_API_KEY' },
    anthropic: { model: '', envKey: 'ANTHROPIC_API_KEY' },
    google: { model: '', envKey: 'GOOGLE_AI_API_KEY' },
    // Local LLM providers (OpenAI-compatible APIs)
    ollama: { model: '', envKey: '', baseUrl: 'http://localhost:11434/v1', noApiKey: true },
    lmstudio: { model: '', envKey: '', baseUrl: 'http://localhost:1234/v1', noApiKey: true },
    // CLI-based providers (use existing subscriptions)
    'claude-code': {
        model: 'claude',
        envKey: '',
        cli: true,
        command: 'claude',
        authCommand: ['claude', 'auth', 'login'],
        authHint: ['Complete the sign-in in your browser with your Claude account.'],
    },
    'codex': {
        model: 'codex',
        envKey: '',
        cli: true,
        command: 'codex',
        authCommand: ['codex', 'login'],
    },
    'cursor-cli': {
        model: 'cursor',
        envKey: '',
        cli: true,
        command: 'agent',
        authCommand: ['agent', 'login'],
        authHint: ['For scripts, you can set CURSOR_API_KEY.'],
    },
    antigravity: {
        model: 'antigravity',
        envKey: '',
        cli: true,
        command: 'agy',
        authCommand: ['agy'],
        authHint: ['Sign in with your Google account when prompted, then exit agy.'],
    },
    // Pi runs whichever model and account it is set up with; DIFFSTUDY_MODEL
    // (e.g. `openai/gpt-5`) overrides Pi's default model.
    pi: {
        model: 'pi',
        envKey: '',
        cli: true,
        command: 'pi',
        authCommand: ['pi'],
        authHint: ['Run /login inside pi (or `pi auth login <provider>`), then exit pi.'],
    },
};

/** Providers that were removed, with what to use instead. */
const REMOVED_PROVIDERS: Record<string, string> = {
    'gemini-cli': `'gemini-cli' was removed: Google's coding subscription now runs through the Antigravity CLI. Set DIFFSTUDY_LLM_PROVIDER=antigravity (or 'google' with an API key).`,
};

/** API keys DiffStudy reads for its own direct API providers. */
const API_KEY_ENV_KEYS = new Set(
    Object.values(PROVIDER_DEFAULTS).map((defaults) => defaults.envKey).filter(Boolean),
);

/** Values `loadConfig` copied from the config file into `process.env`. */
const valuesLoadedFromConfigFile = new Map<string, string>();

/**
 * Environment for a subscription harness subprocess (`claude`, `codex`, ...).
 *
 * API keys that DiffStudy loaded from its config file for its own API providers
 * are dropped. A harness may prefer an API key over the user's signed-in plan
 * (`claude -p` always uses `ANTHROPIC_API_KEY` when it is set), so leaking them
 * would silently bill the key instead of the subscription the user picked.
 * Keys the user exported in their own shell are passed through untouched.
 */
export function harnessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const result = { ...env };
    for (const [key, value] of valuesLoadedFromConfigFile) {
        if (API_KEY_ENV_KEYS.has(key) && result[key] === value) delete result[key];
    }
    return result;
}

/**
 * Check if a CLI tool is available in PATH
 */
export async function isCLIAvailable(command: string): Promise<boolean> {
    try {
        const proc = Bun.spawn(['which', command], { stdout: 'pipe', stderr: 'pipe' });
        const exitCode = await proc.exited;
        return exitCode === 0;
    } catch {
        return false;
    }
}

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { noteLegacySetting, readEnv, setLegacyNoticeSuppressed } from './env';

export const CONFIG_FILE_NAME = '.diffstudy';
/** Pre-rename config file, still read so an upgrade keeps existing settings. */
export const LEGACY_CONFIG_FILE_NAME = '.difflearn';

const PROVIDER_OPTION_KEYS = ['DIFFSTUDY_MODEL', 'DIFFSTUDY_EFFORT'];

const migratedHomes = new Set<string>();

/**
 * DiffStudy's folder: `$DIFFSTUDY_HOME`, else `~/.diffstudy`. It holds the config file,
 * saved artifacts, and caches.
 *
 * Earlier builds wrote the config as a plain file at `~/.diffstudy`, which blocks the
 * folder from existing; the first call moves such a file to `~/.diffstudy/config`.
 */
export function getDiffStudyHome(env: NodeJS.ProcessEnv = process.env): string {
    const home = env.DIFFSTUDY_HOME?.trim() ? path.resolve(env.DIFFSTUDY_HOME) : path.join(os.homedir(), '.diffstudy');
    if (!migratedHomes.has(home)) {
        migratedHomes.add(home);
        try {
            if (fs.statSync(home).isFile()) {
                const moving = `${home}.migrating`;
                fs.renameSync(home, moving);
                fs.mkdirSync(home, { recursive: true, mode: 0o700 });
                fs.renameSync(moving, path.join(home, 'config'));
            }
        } catch {
            // Missing is the normal first-run case; anything else surfaces on first write.
        }
    }
    return home;
}

/** The config file, `~/.diffstudy/config` by default (KEY=value lines). */
export function getConfigFilePath(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(getDiffStudyHome(env), 'config');
}

/**
 * Set and remove keys in the config file, keeping every other line. The file is
 * created owner-only because it can hold API keys. Returns the file path.
 */
export function updateConfigFile(set: Record<string, string>, remove: string[] = []): string {
    const file = getConfigFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const drop = new Set([...Object.keys(set), ...remove]);
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').split('\n') : [];
    const kept = existing.filter((line) => {
        const key = line.split('=')[0]?.trim();
        return line.trim() && !(key && drop.has(key));
    });
    const lines = [...kept, ...Object.entries(set).map(([key, value]) => `${key}=${value}`)];
    fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    // `mode` only applies when the file is created; tighten an older, looser file too.
    fs.chmodSync(file, 0o600);
    return file;
}

/** Provider selection keeps model settings when the saved provider stays the same. */
export function saveProviderSelection(values: Record<string, string>): void {
    const saved = loadConfigFromFile();
    const provider = values.DIFFSTUDY_LLM_PROVIDER;
    const remove = provider && provider !== (saved.DIFFSTUDY_LLM_PROVIDER || loadConfig().provider)
        ? PROVIDER_OPTION_KEYS.filter((key) => !(key in values))
        : [];
    updateConfigFile(values, remove);
}

/**
 * Keys just saved to the config file that the user's shell sets to something
 * else. The shell wins over the config file, so the saved values do nothing
 * until these are unset.
 */
export function shellOverrides(saved: Record<string, string>, env: NodeJS.ProcessEnv = process.env): string[] {
    return Object.entries(saved)
        .filter(([key, value]) => {
            const current = env[key];
            return !!current && current !== value && valuesLoadedFromConfigFile.get(key) !== current;
        })
        .map(([key]) => key)
        .sort();
}

/** The warning for `shellOverrides`. It names the variables, never their values (they can be API keys). */
export function formatShellOverrides(keys: string[]): string | null {
    if (keys.length === 0) return null;
    const one = keys.length === 1;
    const names = one ? keys[0] : `${keys.slice(0, -1).join(', ')} and ${keys[keys.length - 1]}`;
    return `Your shell sets ${names}, which ${one ? 'wins' : 'win'} over the config file. To use the saved ${one ? 'setting' : 'settings'}, run: unset ${keys.join(' ')}`;
}

export interface ConfigFileSource {
    /** Absolute path of the config file. */
    file: string;
    /** Absolute path of the pre-rename config file. */
    legacyFile?: string;
    exists: (file: string) => boolean;
    read: (file: string) => string;
}

function defaultConfigFileSource(): ConfigFileSource {
    const file = getConfigFilePath();
    const legacyFile = process.env.DIFFSTUDY_HOME?.trim()
        ? path.join(path.dirname(file), LEGACY_CONFIG_FILE_NAME)
        : path.join(os.homedir(), LEGACY_CONFIG_FILE_NAME);
    return {
        file,
        legacyFile,
        exists: (f) => fs.existsSync(f),
        read: (f) => fs.readFileSync(f, 'utf-8'),
    };
}

let configFileSource: Partial<ConfigFileSource> | null = null;

/**
 * Point config loading somewhere other than `~/.diffstudy/config`, or pass `null` to
 * restore the default.
 *
 * Tests use this instead of mocking the `fs` module: module mocks are
 * process-wide in Bun, so stubbing `fs` for config loading silently breaks
 * every other module that touches the filesystem.
 */
export function setConfigFileSource(source: Partial<ConfigFileSource> | null): void {
    configFileSource = source;
}

/**
 * Resolve the effective config file locations.
 *
 * A caller that overrides only `file` gets a legacy path alongside it, so
 * redirecting config loading never accidentally leaves the legacy lookup
 * pointing at the real home directory.
 */
export function configFilePaths(): { file: string; legacyFile: string } {
    const defaults = defaultConfigFileSource();
    const file = configFileSource?.file ?? defaults.file;
    const legacyFile = configFileSource?.legacyFile
        ?? (configFileSource?.file
            ? path.join(path.dirname(configFileSource.file), LEGACY_CONFIG_FILE_NAME)
            : defaults.legacyFile!);

    return { file, legacyFile };
}

function parseConfigFile(content: string): Record<string, string> {
    const config: Record<string, string> = {};

    for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
            const [key, ...valueParts] = trimmed.split('=');
            if (key && valueParts.length > 0) {
                config[key.trim()] = valueParts.join('=').trim();
            }
        }
    }

    return config;
}

/**
 * Load configuration from `~/.diffstudy/config`, falling back per key to `~/.difflearn`.
 *
 * Both files are read rather than just the first one found: a fresh wizard run
 * writes only the settings it asked about, so a user who has both files would
 * otherwise lose whichever keys only the legacy file carries.
 */
function loadConfigFromFile(): Record<string, string> {
    const source = { ...defaultConfigFileSource(), ...configFileSource };
    const { file, legacyFile } = configFilePaths();

    const readFile = (candidate: string): Record<string, string> => {
        if (!source.exists(candidate)) return {};
        try {
            return parseConfigFile(source.read(candidate));
        } catch {
            return {};
        }
    };

    const legacy = readFile(legacyFile);
    const current = readFile(file);

    if (Object.keys(legacy).some((key) => !(key in current))) {
        noteLegacySetting(LEGACY_CONFIG_FILE_NAME);
    }

    return { ...legacy, ...current };
}

export interface ConfigMigration {
    migrated: boolean;
    from?: string;
    to?: string;
    reason?: 'no_legacy_file' | 'already_migrated' | 'copy_failed';
}

/**
 * Copy the legacy config file to its new location.
 *
 * The original is left in place so downgrading still works, and the file mode is
 * carried over because this file can hold API keys and must not become
 * world-readable on the way across.
 */
export function migrateLegacyConfigFile(): ConfigMigration {
    const { file, legacyFile } = configFilePaths();

    if (!fs.existsSync(legacyFile)) return { migrated: false, reason: 'no_legacy_file' };
    if (fs.existsSync(file)) return { migrated: false, reason: 'already_migrated' };

    try {
        const mode = fs.statSync(legacyFile).mode & 0o777;
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.copyFileSync(legacyFile, file);
        fs.chmodSync(file, mode);
        return { migrated: true, from: legacyFile, to: file };
    } catch {
        return { migrated: false, reason: 'copy_failed' };
    }
}

/** True when a legacy config file exists and has not been migrated yet. */
export function needsConfigMigration(): boolean {
    const { file, legacyFile } = configFilePaths();
    return fs.existsSync(legacyFile) && !fs.existsSync(file);
}

/**
 * The default API base URL for a provider, if it has one.
 *
 * Exposed so a caller that overrides the provider after `loadConfig()` can pick
 * up the matching base URL. Reusing the detected provider's URL would point a
 * local provider at a remote endpoint, or vice versa.
 */
export function providerDefaultBaseUrl(provider: LLMProvider): string | undefined {
    return PROVIDER_DEFAULTS[provider]?.baseUrl;
}

/** True when the provider talks to a locally hosted, OpenAI-compatible server. */
export function isLocalProvider(provider: LLMProvider): boolean {
    return provider === 'ollama' || provider === 'lmstudio';
}

export interface LoadConfigOptions {
    /**
     * Suppress the "no API key" advisory. The hosted server sets this because
     * the advice — switch to a CLI-subscription provider — is actively wrong
     * there: those providers spawn a local process, which hosted mode forbids.
     */
    quiet?: boolean;
    /**
     * Ignore `~/.diffstudy` and `~/.difflearn` on disk. Hosted mode configures
     * everything through environment variables so a developer's or operator's
     * local CLI dotfile cannot leak into server configuration.
     */
    skipConfigFile?: boolean;
}

/**
 * Load configuration from environment variables and config file
 */
export function loadConfig(options: LoadConfigOptions = {}): Config {
    // A quiet caller wants no advisory output at all, including the rename
    // deprecation notice, which it reports through its own structured logger.
    if (options.quiet) setLegacyNoticeSuppressed(true);

    // Load from config file first, then overlay env vars
    const fileConfig = options.skipConfigFile ? {} : loadConfigFromFile();

    // Merge file config into process.env (env vars take precedence)
    const fileProvider = fileConfig.DIFFSTUDY_LLM_PROVIDER;
    const otherProvider = fileProvider && process.env.DIFFSTUDY_LLM_PROVIDER && fileProvider !== process.env.DIFFSTUDY_LLM_PROVIDER;
    for (const [key, value] of Object.entries(fileConfig)) {
        if (otherProvider && PROVIDER_OPTION_KEYS.includes(key)) continue;
        if (!process.env[key]) {
            process.env[key] = value;
            valuesLoadedFromConfigFile.set(key, value);
        }
    }

    const explicitProvider = readEnv('DIFFSTUDY_LLM_PROVIDER');
    const detected = detectProvider();
    const providerSource = explicitProvider ? 'chosen' : detected ? 'detected' : 'default';
    const provider = (explicitProvider || detected || 'openai') as LLMProvider;

    if (REMOVED_PROVIDERS[provider]) {
        throw new Error(REMOVED_PROVIDERS[provider]);
    }

    if (!PROVIDER_DEFAULTS[provider]) {
        throw new Error(
            `Unknown LLM provider: ${provider}. ` +
            `Use 'openai', 'anthropic', 'google', 'ollama', 'lmstudio', 'claude-code', 'codex', 'cursor-cli', 'antigravity', or 'pi'.`
        );
    }

    const defaults = PROVIDER_DEFAULTS[provider];
    const useCLI = defaults.cli || false;

    // For CLI providers and local providers, no API key needed
    const needsApiKey = !useCLI && !defaults.noApiKey;
    const apiKey = needsApiKey ? (process.env[defaults.envKey] || '') : 'local';

    const baseUrl = getProviderBaseUrl(provider);

    const effort = readEnv('DIFFSTUDY_EFFORT')?.trim();
    return {
        providerSource,
        provider,
        model: readEnv('DIFFSTUDY_MODEL') || defaults.model,
        ...(effort ? { effort } : {}),
        apiKey,
        baseUrl,
        temperature: parseFloat(readEnv('DIFFSTUDY_TEMPERATURE') || '0.3'),
        maxTokens: parseInt(readEnv('DIFFSTUDY_MAX_TOKENS') || '4096', 10),
        useCLI,
    };
}

/**
 * Check if LLM is configured and available
 */
export function isLLMAvailable(config: Config): boolean {
    // CLI, Ollama, and LM Studio don't need API keys
    if (config.useCLI || config.provider === 'ollama' || config.provider === 'lmstudio') {
        return true;
    }
    return !!config.apiKey;
}

/**
 * Detect best available provider based on environment
 */
export function detectProvider(): LLMProvider | null {
    // Check API keys first
    if (process.env.OPENAI_API_KEY) return 'openai';
    if (process.env.ANTHROPIC_API_KEY) return 'anthropic';
    if (process.env.GOOGLE_AI_API_KEY) return 'google';

    // No API keys - will check for CLIs later
    return null;
}

export const LLM_PROVIDERS = Object.keys(PROVIDER_DEFAULTS) as LLMProvider[];

const PROVIDER_LABELS: Record<LLMProvider, string> = {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    'cursor-cli': 'Cursor',
    antigravity: 'Antigravity',
    pi: 'Pi',
    openai: 'OpenAI API',
    anthropic: 'Anthropic API',
    google: 'Google AI API',
    ollama: 'Ollama',
    lmstudio: 'LM Studio',
};

export function getProviderLabel(provider: LLMProvider): string {
    return PROVIDER_LABELS[provider];
}

/** `cli`: a signed-in subscription CLI; `api`: an API key; `local`: a model server on this machine. */
export function getProviderKind(provider: LLMProvider): 'cli' | 'api' | 'local' {
    const defaults = PROVIDER_DEFAULTS[provider];
    return defaults.cli ? 'cli' : defaults.noApiKey ? 'local' : 'api';
}

/** Which of `keys` the user's shell sets; those win over anything saved to the config file. */
export function shellOwnedKeys(keys: string[], env: NodeJS.ProcessEnv = process.env): string[] {
    return keys.filter((key) => !!env[key] && valuesLoadedFromConfigFile.get(key) !== env[key]);
}

export function isLLMProvider(value: unknown): value is LLMProvider {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_DEFAULTS, value);
}

/**
 * The model a provider uses when DIFFSTUDY_MODEL is unset. For CLIs it is a
 * placeholder for "the CLI's own default"; API and local providers have none.
 */
export function getProviderDefaultModel(provider: LLMProvider): string {
    return PROVIDER_DEFAULTS[provider].model;
}

/** The API base URL: `$DIFFSTUDY_BASE_URL`, else the provider's own (local servers only). */
export function getProviderBaseUrl(provider: LLMProvider, env: NodeJS.ProcessEnv = process.env): string | undefined {
    return readEnv('DIFFSTUDY_BASE_URL', env) || PROVIDER_DEFAULTS[provider].baseUrl;
}

/** Models picked for API and local providers with no model set, by `resolvedModelKey`. */
const resolvedModels = new Map<string, string>();

export function resolvedModelKey(config: Pick<Config, 'provider' | 'apiKey' | 'baseUrl'>): string {
    return [config.provider, config.baseUrl ?? '', config.apiKey].join('\0');
}

export function rememberResolvedModel(config: Pick<Config, 'provider' | 'apiKey' | 'baseUrl'>, model: string): void {
    resolvedModels.set(resolvedModelKey(config), model);
}

/** The model a run uses: the configured one, else the one already picked from the provider's list, else ''. */
export function effectiveModel(config: Pick<Config, 'provider' | 'model' | 'apiKey' | 'baseUrl'>): string {
    return config.model || resolvedModels.get(resolvedModelKey(config)) || '';
}

/** `provider/model`, or just the provider before a model has been picked. */
export function modelLabel(config: Pick<Config, 'provider' | 'model' | 'apiKey' | 'baseUrl'>): string {
    const model = effectiveModel(config);
    return model ? `${config.provider}/${model}` : config.provider;
}

export function isCLIProvider(provider: LLMProvider): boolean {
    return !!PROVIDER_DEFAULTS[provider].cli;
}

/** The model to pass to a CLI, or undefined to leave the CLI on its own default. */
export function explicitCLIModel(config: Pick<Config, 'provider' | 'model'>): string | undefined {
    const model = config.model?.trim();
    return model && model !== PROVIDER_DEFAULTS[config.provider]?.model && isSafeModelName(model) ? model : undefined;
}

/**
 * Thinking levels each provider accepts, in increasing order. Providers not
 * listed take none: Cursor bakes it into the model id, and the API clients
 * send a fixed temperature that reasoning models reject.
 */
const EFFORT_LEVELS: Partial<Record<LLMProvider, readonly string[]>> = {
    'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'],
    codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max'],
    antigravity: ['low', 'medium', 'high', 'xhigh', 'max'],
    pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
};

/** Model ids are passed to CLIs as one argument; one that looks like a flag could change what the CLI does. */
export function isSafeModelName(model: string): boolean {
    return /^[A-Za-z0-9][\w.:/@\-[\]=,]{0,199}$/.test(model);
}

export function getEffortLevels(provider: LLMProvider): readonly string[] | null {
    return EFFORT_LEVELS[provider] ?? null;
}

/** The thinking level to pass, or undefined when unset or the provider cannot take it. */
export function explicitEffort(config: Pick<Config, 'provider' | 'effort'>): string | undefined {
    const effort = config.effort?.trim();
    if (!effort) return undefined;
    // Codex validates its own catalog levels. Keep the TOML value a simple token.
    if (config.provider === 'codex') return /^[a-z][a-z0-9-]{0,31}$/.test(effort) ? effort : undefined;
    return EFFORT_LEVELS[config.provider]?.includes(effort) ? effort : undefined;
}

export function modelCacheIdentity(config: Config): string {
    return createHash('sha256').update(JSON.stringify([
        config.provider, effectiveModel(config), explicitEffort(config), config.baseUrl, config.temperature, config.maxTokens, config.apiKey,
    ])).digest('hex');
}

/**
 * Apply values just written to the config file to this process, so a running
 * server uses them without a restart. Keys the user's shell sets are left
 * alone (they win over the config file) and returned, so the caller can say so.
 */
export function applySavedConfig(set: Record<string, string>, remove: string[] = [], env: NodeJS.ProcessEnv = process.env): string[] {
    const shellOwns = (key: string) => shellOwnedKeys([key], env).length > 0;
    const provider = set.DIFFSTUDY_LLM_PROVIDER;
    const providerOverridden = provider && shellOwns('DIFFSTUDY_LLM_PROVIDER') && env.DIFFSTUDY_LLM_PROVIDER !== provider;
    const forOtherProvider = (key: string) => providerOverridden && PROVIDER_OPTION_KEYS.includes(key);
    const overridden: string[] = [];
    for (const [key, value] of Object.entries(set)) {
        if (forOtherProvider(key)) continue;
        if (shellOwns(key)) {
            if (env[key] !== value) overridden.push(key);
            continue;
        }
        env[key] = value;
        valuesLoadedFromConfigFile.set(key, value);
    }
    for (const key of remove) {
        if (forOtherProvider(key)) continue;
        if (shellOwns(key)) {
            overridden.push(key);
            continue;
        }
        delete env[key];
        valuesLoadedFromConfigFile.delete(key);
    }
    return overridden.sort();
}

/** Environment variable holding the provider's API key, or '' for CLI and local providers. */
export function getProviderEnvKey(provider: LLMProvider): string {
    const defaults = PROVIDER_DEFAULTS[provider];
    if (!defaults || defaults.cli || defaults.noApiKey) return '';
    return defaults.envKey;
}

/**
 * Get CLI command for a provider
 */
export function getCLICommand(provider: LLMProvider): string | undefined {
    return PROVIDER_DEFAULTS[provider]?.command;
}

/**
 * Get CLI authentication command for a provider
 */
export function getCLIAuthCommand(provider: LLMProvider): string[] | undefined {
    return PROVIDER_DEFAULTS[provider]?.authCommand;
}

/**
 * Get CLI authentication hint text for a provider
 */
export function getCLIAuthHint(provider: LLMProvider): string[] | undefined {
    return PROVIDER_DEFAULTS[provider]?.authHint;
}
