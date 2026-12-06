import { piBackendViolation, type PiAuthCheck } from './pi';

/** What a probe command produced. */
export interface CommandOutput {
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    /** The binary could not be started at all. */
    notFound?: boolean;
}

/** How requests would be billed. */
export type HarnessAuthMethod = 'subscription' | 'api_key' | 'custom_endpoint' | 'unknown';

export interface AuthProbe {
    status: 'authenticated' | 'unauthenticated' | 'unknown';
    method?: HarnessAuthMethod;
    /** Short billing label such as "ChatGPT". Never an email, id, or token. */
    label?: string;
    /** Why the status is what it is, when that is useful to the user. */
    message?: string;
    /** Usable, but worth telling the user (e.g. which key gets billed). */
    warning?: string;
    /** DiffStudy must not use the harness as configured (provider terms). */
    blockedReason?: string;
}

function parseJson(text: string): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(text.trim());
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

function combined(output: CommandOutput): string {
    return `${output.stdout}\n${output.stderr}`;
}

/** First `X.Y.Z` in a `--version` output; also matches Cursor's `2026.11.22-<sha>`. */
export function parseVersion(output: string): string | null {
    return output.match(/\bv?(\d+\.\d+\.\d+)/)?.[1] ?? null;
}

/** Numeric comparison of dotted versions: negative, zero, or positive. */
export function compareVersions(a: string, b: string): number {
    const left = a.split('.').map((part) => parseInt(part, 10) || 0);
    const right = b.split('.').map((part) => parseInt(part, 10) || 0);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

/** `claude auth status --json`: `{ loggedIn, authMethod, apiProvider, ... }`. */
export function parseClaudeAuth(output: CommandOutput): AuthProbe {
    const status = parseJson(output.stdout);
    if (!status || typeof status.loggedIn !== 'boolean') {
        return { status: 'unknown', message: 'Could not read `claude auth status`.' };
    }
    if (!status.loggedIn) return { status: 'unauthenticated' };

    const apiProvider = typeof status.apiProvider === 'string' ? status.apiProvider : 'firstParty';
    if (apiProvider !== 'firstParty') {
        return { status: 'authenticated', method: 'custom_endpoint', label: `Claude via ${apiProvider}` };
    }
    if (status.authMethod === 'api_key') {
        return {
            status: 'authenticated',
            method: 'api_key',
            label: 'Anthropic API key',
            warning: 'Claude Code will bill an Anthropic API key (ANTHROPIC_API_KEY), not a Claude subscription.',
        };
    }
    return { status: 'authenticated', method: 'subscription', label: 'Claude subscription' };
}

/** `codex login status`: "Logged in using ChatGPT", "Logged in using an API key", or "Not logged in". */
export function parseCodexLogin(output: CommandOutput): AuthProbe {
    const text = combined(output);
    if (/not logged in/i.test(text)) return { status: 'unauthenticated' };
    const using = text.match(/logged in using (?:an? )?([^\n]+)/i)?.[1]?.trim();
    if (using) {
        return /api key/i.test(using)
            ? { status: 'authenticated', method: 'api_key', label: 'OpenAI API key' }
            : { status: 'authenticated', method: 'subscription', label: using };
    }
    if (output.code !== 0) return { status: 'unauthenticated' };
    return { status: 'unknown', message: 'Could not read `codex login status`.' };
}

/**
 * `agent status --format json`. Only the sign-in fields are read; the output
 * also carries the account email and names, which DiffStudy never keeps.
 * `isCursor` is false when the output is not Cursor's, i.e. some other `agent`.
 */
export function parseCursorStatus(output: CommandOutput, env: NodeJS.ProcessEnv): AuthProbe & { isCursor: boolean } {
    const status = parseJson(output.stdout);
    if (!status || typeof status.isAuthenticated !== 'boolean') {
        return { isCursor: false, status: 'unknown' };
    }
    if (!status.isAuthenticated) return { isCursor: true, status: 'unauthenticated' };
    return env.CURSOR_API_KEY
        ? { isCursor: true, status: 'authenticated', method: 'api_key', label: 'CURSOR_API_KEY' }
        : { isCursor: true, status: 'authenticated', method: 'subscription', label: 'Cursor account' };
}

/** `agy usage`: exits 0 with quota when signed in, 1 with "Please sign in" when not. */
export function parseAgyUsage(output: CommandOutput): AuthProbe {
    if (output.code === 0) return { status: 'authenticated', method: 'subscription', label: 'Google account' };
    if (/sign in|log in|not authenticated|authentication required/i.test(combined(output))) {
        return { status: 'unauthenticated' };
    }
    return { status: 'unknown', message: 'Antigravity is installed. Google sign-in could not be checked.' };
}

/** `pi auth check --json`, plus the terms check for the backend Pi would use. */
export function parsePiAuth(output: CommandOutput, env: NodeJS.ProcessEnv): AuthProbe {
    const check = parseJson(output.stdout) as PiAuthCheck | null;
    if (!check || typeof check.status !== 'string' || typeof check.provider !== 'string') {
        return { status: 'unknown', message: 'Could not read `pi auth check`.' };
    }
    if (check.status !== 'ready') {
        return { status: 'unauthenticated', message: `pi has no usable credentials for '${check.provider}' (${check.reason ?? check.status}).` };
    }
    const method: HarnessAuthMethod = check.authType === 'api_key' ? 'api_key' : check.authType === 'oauth' ? 'subscription' : 'unknown';
    const blockedReason = piBackendViolation(check, env) ?? undefined;
    const kind = method === 'api_key' ? 'API key' : method === 'subscription' ? 'account login' : 'credentials';
    return { status: 'authenticated', method, label: `${check.provider} ${kind}`, blockedReason };
}
