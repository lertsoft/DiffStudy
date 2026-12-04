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
    on: (event: string, listener: (...args: unknown[]) => void) => void;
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

const PROVIDER_DEFAULTS: Record<LLMProvider, ProviderDefaults> = {
    openai: { model: 'gpt-4o', envKey: 'OPENAI_API_KEY' },
    anthropic: { model: 'claude-sonnet-4-20250514', envKey: 'ANTHROPIC_API_KEY' },
    google: { model: 'gemini-2.0-flash', envKey: 'GOOGLE_AI_API_KEY' },
    // Local LLM providers (OpenAI-compatible APIs)
    ollama: { model: 'llama3.2', envKey: '', baseUrl: 'http://localhost:11434/v1', noApiKey: true },
    lmstudio: { model: 'local-model', envKey: '', baseUrl: 'http://localhost:1234/v1', noApiKey: true },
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
    exists: (file: string) => boolean;
    read: (file: string) => string;
}

function defaultConfigFileSource(): ConfigFileSource {
    return {
        file: getConfigFilePath(),
        exists: (file) => fs.existsSync(file),
        read: (file) => fs.readFileSync(file, 'utf-8'),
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
 * Load configuration from the config file (`~/.diffstudy/config`)
 */
function loadConfigFromFile(): Record<string, string> {
    const source = { ...defaultConfigFileSource(), ...configFileSource };
    const configFile = source.file;

    if (!source.exists(configFile)) {
        return {};
    }

    try {
        const content = source.read(configFile);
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
    } catch {
        return {};
    }
}

/**
 * Load configuration from environment variables and config file
 */
export function loadConfig(): Config {
    // Load from config file first, then overlay env vars
    const fileConfig = loadConfigFromFile();

    // Merge file config into process.env (env vars take precedence)
    for (const [key, value] of Object.entries(fileConfig)) {
        if (!process.env[key]) {
            process.env[key] = value;
            valuesLoadedFromConfigFile.set(key, value);
        }
    }

    const detected = detectProvider();
    const providerSource = process.env.DIFFSTUDY_LLM_PROVIDER ? 'chosen' : detected ? 'detected' : 'default';
    const provider = (process.env.DIFFSTUDY_LLM_PROVIDER || detected || 'openai') as LLMProvider;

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

    // Get base URL (custom or default)
    const baseUrl = process.env.DIFFSTUDY_BASE_URL || defaults.baseUrl;

    return {
        providerSource,
        provider,
        model: process.env.DIFFSTUDY_MODEL || defaults.model,
        apiKey,
        baseUrl,
        temperature: parseFloat(process.env.DIFFSTUDY_TEMPERATURE || '0.3'),
        maxTokens: parseInt(process.env.DIFFSTUDY_MAX_TOKENS || '4096', 10),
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
