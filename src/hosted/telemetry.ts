/**
 * Request identity, redacted structured logging, and in-process metrics.
 *
 * Logs are single-line JSON so a hosted log pipeline can index them. Redaction
 * happens at write time rather than at call sites: a token that reaches this
 * module by accident (in an error message, a header dump, a URL) must not land
 * in log storage, and relying on every caller to remember that does not scale.
 */

import { randomUUID } from 'crypto';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Field names whose values are replaced wholesale. */
const SENSITIVE_KEY_RE = /(token|secret|password|authorization|cookie|api[-_]?key|credential|session)/i;

/**
 * Value patterns that look like credentials even in an otherwise innocuous
 * field, e.g. a provider error that quotes the key it rejected.
 */
const SENSITIVE_VALUE_PATTERNS: RegExp[] = [
    /gh[pousr]_[A-Za-z0-9]{16,}/g,
    /github_pat_[A-Za-z0-9_]{20,}/g,
    /sk-[A-Za-z0-9_-]{16,}/g,
    /sk-ant-[A-Za-z0-9_-]{16,}/g,
    /AIza[0-9A-Za-z_-]{30,}/g,
    /\bBearer\s+[A-Za-z0-9._-]{8,}/gi,
];

const REDACTED = '[redacted]';

export function redactString(value: string): string {
    let output = value;
    for (const pattern of SENSITIVE_VALUE_PATTERNS) {
        output = output.replace(pattern, REDACTED);
    }
    return output;
}

export function redactFields(fields: Record<string, unknown>, depth = 0): Record<string, unknown> {
    if (depth > 4) return {};

    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
        if (SENSITIVE_KEY_RE.test(key)) {
            output[key] = REDACTED;
            continue;
        }
        output[key] = redactValue(value, depth);
    }
    return output;
}

function redactValue(value: unknown, depth: number): unknown {
    if (typeof value === 'string') return redactString(value);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
    if (value instanceof Error) return redactString(value.message);
    return redactFields(value as Record<string, unknown>, depth + 1);
}

export interface Logger {
    debug(event: string, fields?: Record<string, unknown>): void;
    info(event: string, fields?: Record<string, unknown>): void;
    warn(event: string, fields?: Record<string, unknown>): void;
    error(event: string, fields?: Record<string, unknown>): void;
    child(fields: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
    level?: LogLevel;
    /** Injection point for tests; defaults to stdout via `console.log`. */
    write?: (line: string) => void;
    base?: Record<string, unknown>;
    now?: () => Date;
}

export function createLogger(options: LoggerOptions = {}): Logger {
    const level = options.level ?? 'info';
    const write = options.write ?? ((line: string) => { console.log(line); });
    const base = options.base ?? {};
    const now = options.now ?? (() => new Date());

    function emit(entryLevel: LogLevel, event: string, fields?: Record<string, unknown>): void {
        if (LEVEL_ORDER[entryLevel] < LEVEL_ORDER[level]) return;

        const record = {
            time: now().toISOString(),
            level: entryLevel,
            event,
            ...redactFields(base),
            ...redactFields(fields ?? {}),
        };

        try {
            write(JSON.stringify(record));
        } catch {
            write(JSON.stringify({ time: now().toISOString(), level: 'error', event: 'log_serialize_failed' }));
        }
    }

    return {
        debug: (event, fields) => emit('debug', event, fields),
        info: (event, fields) => emit('info', event, fields),
        warn: (event, fields) => emit('warn', event, fields),
        error: (event, fields) => emit('error', event, fields),
        child: (fields) => createLogger({ ...options, base: { ...base, ...fields } }),
    };
}

export function newRequestId(): string {
    return randomUUID();
}

/**
 * Accept an inbound request id only when it looks like one. Echoing arbitrary
 * client text into every log line for that request would let a caller forge or
 * pollute log fields.
 */
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function normalizeRequestId(inbound: string | null | undefined): string {
    if (inbound && SAFE_REQUEST_ID_RE.test(inbound)) return inbound;
    return newRequestId();
}

export interface MetricsSnapshot {
    counters: Record<string, number>;
    durations: Record<string, { count: number; p50Ms: number; p95Ms: number; maxMs: number }>;
    gauges: Record<string, number>;
}

/**
 * Minimal metrics registry.
 *
 * Durations keep a bounded reservoir rather than every sample, so memory stays
 * flat under sustained traffic at the cost of approximate percentiles.
 */
export class Metrics {
    private readonly counters = new Map<string, number>();
    private readonly gauges = new Map<string, number>();
    private readonly durations = new Map<string, number[]>();
    private readonly maxSamples: number;

    constructor(maxSamples = 500) {
        this.maxSamples = maxSamples;
    }

    increment(name: string, by = 1): void {
        this.counters.set(name, (this.counters.get(name) ?? 0) + by);
    }

    gauge(name: string, value: number): void {
        this.gauges.set(name, value);
    }

    observe(name: string, ms: number): void {
        const samples = this.durations.get(name) ?? [];
        if (samples.length >= this.maxSamples) {
            // Drop the oldest sample so recent behavior dominates the percentiles.
            samples.shift();
        }
        samples.push(ms);
        this.durations.set(name, samples);
    }

    snapshot(): MetricsSnapshot {
        const durations: MetricsSnapshot['durations'] = {};
        for (const [name, samples] of this.durations) {
            const sorted = [...samples].sort((a, b) => a - b);
            durations[name] = {
                count: sorted.length,
                p50Ms: percentile(sorted, 0.5),
                p95Ms: percentile(sorted, 0.95),
                maxMs: sorted.length ? sorted[sorted.length - 1] : 0,
            };
        }

        return {
            counters: Object.fromEntries(this.counters),
            gauges: Object.fromEntries(this.gauges),
            durations,
        };
    }
}

function percentile(sorted: number[], fraction: number): number {
    if (sorted.length === 0) return 0;
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
    return Math.round(sorted[index]);
}
