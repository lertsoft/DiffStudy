import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/** Output of `pi auth check --json` (never includes the credential itself). */
export interface PiAuthCheck {
    /** `ready`, `not_ready`, or `invalid`. */
    status: string;
    provider: string;
    authType?: string;
    reason?: string;
}

/**
 * Pi backends whose subscription logins their owner forbids outside its own
 * CLI. Older Pi releases offered these; current ones have dropped them.
 */
const PI_GOOGLE_SUBSCRIPTION_PROVIDERS = new Set(['google-antigravity', 'google-gemini-cli']);

/**
 * Why DiffStudy must not run Pi on this backend, or null when it may.
 *
 * Pi is a third-party harness that can sign in to other providers itself.
 * Anthropic allows Claude subscription logins only in Claude Code and its own
 * apps, and Google allows Antigravity and Gemini CLI logins only in its own
 * CLIs, so routing DiffStudy through Pi on those logins would break their
 * terms on the user's account. API keys and providers that allow third-party
 * clients (e.g. ChatGPT sign-in) are fine. Pi reports an `ANTHROPIC_OAUTH_TOKEN`
 * from the environment as `api_key`, so that variable is checked directly.
 */
export function piBackendViolation(check: PiAuthCheck, env: NodeJS.ProcessEnv): string | null {
    if (PI_GOOGLE_SUBSCRIPTION_PROVIDERS.has(check.provider)) {
        return (
            `pi is set to use a Google Antigravity or Gemini CLI login ('${check.provider}'). Google only allows ` +
            `those logins in its own CLIs, so DiffStudy won't send requests through pi with it. Use the ` +
            `'antigravity' provider, give pi a Gemini API key, or pick another model with DIFFSTUDY_MODEL.`
        );
    }
    if (check.provider === 'anthropic' && (check.authType !== 'api_key' || env.ANTHROPIC_OAUTH_TOKEN)) {
        return (
            `pi is set to use a Claude subscription login. Anthropic only allows Claude Free, Pro, Max, and Ultra ` +
            `logins in Claude Code and its own apps, so DiffStudy won't send requests through pi with it. Use the ` +
            `'claude-code' provider, give pi an Anthropic API key (and unset ANTHROPIC_OAUTH_TOKEN), or pick ` +
            `another model with DIFFSTUDY_MODEL.`
        );
    }
    return null;
}

/**
 * `pi auth check` arguments for Pi's configured default, read from Pi's
 * settings file (not its credentials). Null when Pi has no default.
 */
export function piDefaultProviderSelector(env: NodeJS.ProcessEnv): string[] | null {
    const { provider, model } = piDefaults(env);
    if (provider) return ['--provider', provider];
    if (model) return ['--model', model];
    return null;
}

/** Pi's default provider and model from its settings file (not its credentials); empty when unreadable. */
export function piDefaults(env: NodeJS.ProcessEnv): { provider?: string; model?: string } {
    const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
    try {
        const settings = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf-8')) as {
            defaultProvider?: unknown;
            defaultModel?: unknown;
        };
        return {
            ...(typeof settings.defaultProvider === 'string' && settings.defaultProvider ? { provider: settings.defaultProvider } : {}),
            ...(typeof settings.defaultModel === 'string' && settings.defaultModel ? { model: settings.defaultModel } : {}),
        };
    } catch {
        return {};
    }
}
