export type LLMProvider =
    | 'openai'
    | 'anthropic'
    | 'google'
    | 'ollama'
    | 'lmstudio'
    | 'gemini-cli'
    | 'claude-code'
    | 'codex'
    | 'cursor-cli';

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
}

export type SpawnLike = (command: string, args: string[], options: { stdio?: SpawnStdio }) => SpawnLikeProcess;

export interface Config {
    provider: LLMProvider;
    model: string;
    apiKey: string;
    baseUrl?: string;  // Custom API base URL (for Ollama/LM Studio)
    temperature?: number;
    maxTokens?: number;
    useCLI: boolean;  // Whether using CLI-based provider
    spawner?: SpawnLike; // For testing
}

interface ProviderDefaults {
    model: string;
    envKey: string;
    cli?: boolean;
    command?: string;
    authCommand?: string[];
    authHint?: string[];
    authStatusCommand?: string[];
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
    'gemini-cli': {
        model: 'gemini',
        envKey: '',
        cli: true,
        command: 'gemini',
        authCommand: ['gemini'],
        authHint: [
            'When prompted, choose Login with Google or Use API key.',
            'Complete the browser sign-in flow if it opens.',
        ],
    },
    'claude-code': {
        model: 'claude',
        envKey: '',
        cli: true,
        command: 'claude',
        authCommand: ['claude'],
        authHint: ['At the prompt, run /login and follow the instructions.'],
    },
    'codex': {
        model: 'codex',
        envKey: '',
        cli: true,
        command: 'codex',
        authCommand: ['codex', 'login'],
        authStatusCommand: ['codex', 'login', 'status'],
    },
    'cursor-cli': {
        model: 'cursor',
        envKey: '',
        cli: true,
        command: 'agent',
        authCommand: ['agent', 'login'],
        authStatusCommand: ['agent', 'status'],
        authHint: ['For scripts, you can set CURSOR_API_KEY.'],
    },
};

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

/**
 * Check if a Cursor CLI agent binary is available
 */
export async function isCursorAgentAvailable(): Promise<boolean> {
    try {
        const isInstalled = await isCLIAvailable('agent');
        if (!isInstalled) return false;

        const proc = Bun.spawn(['agent', '--version'], { stdout: 'pipe', stderr: 'pipe' });
        const [stdout, stderr] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
        ]);
        const exitCode = await proc.exited;
        if (exitCode !== 0) return false;

        const output = `${stdout}\n${stderr}`.toLowerCase();
        return output.includes('cursor');
    } catch {
        return false;
    }
}

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { noteLegacySetting, readEnv, setLegacyNoticeSuppressed } from './env';

export const CONFIG_FILE_NAME = '.diffstudy';
/** Pre-rename config file, still read so an upgrade keeps existing settings. */
export const LEGACY_CONFIG_FILE_NAME = '.difflearn';

export interface ConfigFileSource {
    /** Absolute path of the config file. */
    file: string;
    /** Absolute path of the pre-rename config file. */
    legacyFile: string;
    exists: (file: string) => boolean;
    read: (file: string) => string;
}

function defaultConfigFileSource(): ConfigFileSource {
    const home = os.homedir();
    return {
        file: path.join(home, CONFIG_FILE_NAME),
        legacyFile: path.join(home, LEGACY_CONFIG_FILE_NAME),
        exists: (file) => fs.existsSync(file),
        read: (file) => fs.readFileSync(file, 'utf-8'),
    };
}

let configFileSource: Partial<ConfigFileSource> | null = null;

/**
 * Point config loading somewhere other than `~/.diffstudy`, or pass `null` to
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
            : defaults.legacyFile);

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
 * Load configuration from `~/.diffstudy`, falling back per key to `~/.difflearn`.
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
    for (const [key, value] of Object.entries(fileConfig)) {
        if (!process.env[key]) {
            process.env[key] = value;
        }
    }

    const provider = (readEnv('DIFFSTUDY_LLM_PROVIDER') || detectProvider() || 'openai') as LLMProvider;

    if (!PROVIDER_DEFAULTS[provider]) {
        throw new Error(
            `Unknown LLM provider: ${provider}. ` +
            `Use 'openai', 'anthropic', 'google', 'ollama', 'lmstudio', 'gemini-cli', 'claude-code', 'codex', or 'cursor-cli'.`
        );
    }

    const defaults = PROVIDER_DEFAULTS[provider];
    const useCLI = defaults.cli || false;

    // For CLI providers and local providers, no API key needed
    const needsApiKey = !useCLI && !defaults.noApiKey;
    const apiKey = needsApiKey ? (process.env[defaults.envKey] || '') : 'local';

    // Get base URL (custom or default)
    const baseUrl = readEnv('DIFFSTUDY_BASE_URL') || defaults.baseUrl;

    if (needsApiKey && !apiKey && !options.quiet) {
        console.warn(`Warning: ${defaults.envKey} not set. LLM features will be unavailable.`);
        console.warn(`Tip: Use 'ollama', 'lmstudio', 'gemini-cli', 'claude-code', 'codex', or 'cursor-cli' for local/subscription based options.`);
    }

    return {
        provider,
        model: readEnv('DIFFSTUDY_MODEL') || defaults.model,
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

/**
 * Auto-detect best available CLI provider
 */
export async function detectCLIProvider(): Promise<LLMProvider | null> {
    // Check for CLI tools in order of preference
    if (await isCLIAvailable('gemini')) return 'gemini-cli';
    if (await isCLIAvailable('claude')) return 'claude-code';
    if (await isCLIAvailable('codex')) return 'codex';
    if (await isCursorAgentAvailable()) return 'cursor-cli';
    return null;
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

/**
 * Get CLI authentication status command for a provider
 */
export function getCLIAuthStatusCommand(provider: LLMProvider): string[] | undefined {
    return PROVIDER_DEFAULTS[provider]?.authStatusCommand;
}
