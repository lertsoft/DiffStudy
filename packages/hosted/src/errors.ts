/**
 * Opaque error model for the hosted service.
 *
 * Hosted responses never carry upstream text, filesystem paths, or git command
 * output: a public visitor supplies the owner/repo/ref, so any echoed detail is
 * attacker-influenced and can leak cache paths or token state. Handlers throw a
 * `HostedError` with a stable code, and the server renders only the fixed
 * message registered here.
 */

export type HostedErrorCode =
    | 'invalid_request'
    | 'unsupported_url'
    | 'unauthorized'
    | 'not_found'
    | 'upstream_unauthorized'
    | 'upstream_rate_limited'
    | 'upstream_unavailable'
    | 'diff_unavailable'
    | 'payload_too_large'
    | 'quota_exceeded'
    | 'busy'
    | 'timeout'
    | 'ai_unavailable'
    | 'ai_failed'
    | 'budget_exhausted'
    | 'internal';

interface ErrorSpec {
    status: number;
    /** Safe, fixed text. Must not interpolate request or upstream values. */
    message: string;
}

const ERROR_SPECS: Record<HostedErrorCode, ErrorSpec> = {
    invalid_request: {
        status: 400,
        message: 'The request was not valid.',
    },
    unsupported_url: {
        status: 404,
        message: 'That URL shape is not supported yet.',
    },
    unauthorized: {
        status: 401,
        message: 'Sign in to continue.',
    },
    not_found: {
        status: 404,
        message: 'That repository, commit, or pull request could not be found.',
    },
    upstream_unauthorized: {
        status: 502,
        message: 'DiffStudy could not authenticate with GitHub.',
    },
    upstream_rate_limited: {
        status: 429,
        message: 'GitHub rate limit reached. Please try again shortly.',
    },
    upstream_unavailable: {
        status: 502,
        message: 'GitHub could not be reached. Please try again shortly.',
    },
    diff_unavailable: {
        status: 422,
        message: 'GitHub cannot produce a diff for this comparison.',
    },
    payload_too_large: {
        status: 413,
        message: 'The request was too large.',
    },
    quota_exceeded: {
        status: 429,
        message: 'You have used your request allowance. Please try again later.',
    },
    busy: {
        status: 503,
        message: 'DiffStudy is busy right now. Please try again shortly.',
    },
    timeout: {
        status: 504,
        message: 'The request took too long and was stopped.',
    },
    ai_unavailable: {
        status: 503,
        message: 'AI explanations are not configured on this server.',
    },
    // Distinct from `upstream_unavailable`, whose message names GitHub: telling a
    // visitor GitHub is unreachable when the model provider failed sends them to
    // check the wrong status page.
    ai_failed: {
        status: 502,
        message: 'The AI provider could not complete this request. Please try again shortly.',
    },
    budget_exhausted: {
        status: 503,
        message: 'The daily AI budget for this server is used up.',
    },
    internal: {
        status: 500,
        message: 'Something went wrong.',
    },
};

export interface HostedErrorOptions {
    /**
     * Detail recorded in logs only. Never sent to the client.
     */
    logDetail?: string;
    /** Seconds the client should wait, surfaced as `Retry-After`. */
    retryAfterSeconds?: number;
    cause?: unknown;
}

export class HostedError extends Error {
    readonly code: HostedErrorCode;
    readonly status: number;
    readonly publicMessage: string;
    readonly logDetail?: string;
    readonly retryAfterSeconds?: number;

    constructor(code: HostedErrorCode, options: HostedErrorOptions = {}) {
        const spec = ERROR_SPECS[code];
        // The Error message is for logs; publicMessage is what clients receive.
        super(options.logDetail ? `${code}: ${options.logDetail}` : code);
        this.name = 'HostedError';
        this.code = code;
        this.status = spec.status;
        this.publicMessage = spec.message;
        this.logDetail = options.logDetail;
        this.retryAfterSeconds = options.retryAfterSeconds;
        if (options.cause !== undefined) this.cause = options.cause;
    }

    /** Body shape shared by every hosted error response. */
    toBody(requestId?: string): { error: { code: HostedErrorCode; message: string; requestId?: string } } {
        return {
            error: {
                code: this.code,
                message: this.publicMessage,
                ...(requestId ? { requestId } : {}),
            },
        };
    }
}

export function isHostedError(value: unknown): value is HostedError {
    return value instanceof HostedError;
}

/**
 * Convert an arbitrary thrown value into a `HostedError`. Unknown failures
 * collapse to `internal` so provider messages never reach the client, while the
 * original text is preserved for logs.
 */
export function toHostedError(value: unknown): HostedError {
    if (isHostedError(value)) return value;

    if (value instanceof Error) {
        if (value.name === 'AbortError' || value.name === 'TimeoutError') {
            return new HostedError('timeout', { logDetail: value.message, cause: value });
        }
        return new HostedError('internal', { logDetail: value.message, cause: value });
    }

    return new HostedError('internal', { logDetail: String(value), cause: value });
}

export function errorStatus(code: HostedErrorCode): number {
    return ERROR_SPECS[code].status;
}

export function errorMessage(code: HostedErrorCode): string {
    return ERROR_SPECS[code].message;
}
