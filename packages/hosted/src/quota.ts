/**
 * Abuse and cost controls.
 *
 * The hosted server spends the operator's GitHub quota on every read and the
 * operator's money on every AI call, so both are metered before the work starts
 * rather than after. Three independent mechanisms, because they fail differently:
 *
 * - `RateLimiter` bounds request volume per client over time.
 * - `ConcurrencyLimiter` bounds simultaneous in-flight work, which is what
 *   actually protects memory and upstream connection limits.
 * - `SpendTracker` bounds money, which no request count can reliably predict.
 *
 * State is in-process. A multi-instance deployment needs a shared store; the
 * interfaces are shaped so that swap does not change call sites.
 */

import { HostedError } from './errors';

export interface RateLimitDecision {
    allowed: boolean;
    remaining: number;
    /** Milliseconds until the window resets. */
    resetMs: number;
}

interface Window {
    count: number;
    resetAt: number;
}

export interface RateLimiterOptions {
    limit: number;
    windowMs: number;
    /** Cap on tracked keys, so a spray of unique IPs cannot grow memory forever. */
    maxKeys?: number;
    now?: () => number;
}

/**
 * Fixed-window counter per key.
 *
 * A fixed window can allow up to twice the limit across a boundary. That is
 * acceptable here: these limits exist to stop runaway or abusive use, not to
 * enforce a billing-accurate rate, and the simpler state is easier to reason
 * about when it later moves to a shared store.
 */
export class RateLimiter {
    private readonly windows = new Map<string, Window>();
    private readonly limit: number;
    private readonly windowMs: number;
    private readonly maxKeys: number;
    private readonly now: () => number;

    constructor(options: RateLimiterOptions) {
        this.limit = options.limit;
        this.windowMs = options.windowMs;
        this.maxKeys = options.maxKeys ?? 50_000;
        this.now = options.now ?? Date.now;
    }

    check(key: string): RateLimitDecision {
        const now = this.now();
        const existing = this.windows.get(key);

        if (!existing || existing.resetAt <= now) {
            this.evictIfNeeded();
            const window: Window = { count: 1, resetAt: now + this.windowMs };
            this.windows.set(key, window);
            return { allowed: this.limit >= 1, remaining: Math.max(0, this.limit - 1), resetMs: this.windowMs };
        }

        // Refresh recency so eviction drops genuinely idle keys.
        this.windows.delete(key);
        this.windows.set(key, existing);

        if (existing.count >= this.limit) {
            return { allowed: false, remaining: 0, resetMs: existing.resetAt - now };
        }

        existing.count++;
        return {
            allowed: true,
            remaining: Math.max(0, this.limit - existing.count),
            resetMs: existing.resetAt - now,
        };
    }

    /** Remaining allowance without consuming any. */
    peek(key: string): RateLimitDecision {
        const now = this.now();
        const existing = this.windows.get(key);
        if (!existing || existing.resetAt <= now) {
            return { allowed: this.limit > 0, remaining: this.limit, resetMs: this.windowMs };
        }
        return {
            allowed: existing.count < this.limit,
            remaining: Math.max(0, this.limit - existing.count),
            resetMs: existing.resetAt - now,
        };
    }

    /** Give back one unit, for work that was rejected downstream before running. */
    refund(key: string): void {
        const existing = this.windows.get(key);
        if (existing && existing.count > 0) existing.count--;
    }

    private evictIfNeeded(): void {
        if (this.windows.size < this.maxKeys) return;
        const now = this.now();
        for (const [key, window] of this.windows) {
            if (window.resetAt <= now) this.windows.delete(key);
        }
        while (this.windows.size >= this.maxKeys) {
            const oldest = this.windows.keys().next();
            if (oldest.done) break;
            this.windows.delete(oldest.value);
        }
    }
}

export interface ConcurrencyRelease {
    release(): void;
}

/**
 * Non-queueing concurrency limiter: over-limit callers are rejected immediately
 * rather than parked. Queueing would convert a load spike into a pile of held
 * connections and a much worse timeout story.
 */
export class ConcurrencyLimiter {
    private global = 0;
    private readonly perKey = new Map<string, number>();

    constructor(
        private readonly globalLimit: number,
        private readonly perKeyLimit: number,
    ) {}

    tryAcquire(key: string): ConcurrencyRelease | null {
        if (this.global >= this.globalLimit) return null;

        const current = this.perKey.get(key) ?? 0;
        if (current >= this.perKeyLimit) return null;

        this.global++;
        this.perKey.set(key, current + 1);

        let released = false;
        return {
            release: () => {
                // Guard against double release, which would corrupt the counters.
                if (released) return;
                released = true;
                this.global = Math.max(0, this.global - 1);
                const now = (this.perKey.get(key) ?? 1) - 1;
                if (now <= 0) this.perKey.delete(key);
                else this.perKey.set(key, now);
            },
        };
    }

    get inFlight(): number {
        return this.global;
    }
}

export interface SpendSnapshot {
    spentUsd: number;
    capUsd: number;
    remainingUsd: number;
    resetMs: number;
}

export interface SpendTrackerOptions {
    capUsd: number;
    windowMs?: number;
    now?: () => number;
}

/**
 * Rolling-window spend ceiling.
 *
 * Cost is only known after a call completes, so the tracker admits work based on
 * spend so far and records the actual amount afterwards. That means the cap can
 * be overshot by at most the in-flight requests, which the concurrency limiter
 * already bounds.
 */
export class SpendTracker {
    private spent = 0;
    private windowStart: number;
    private readonly capUsd: number;
    private readonly windowMs: number;
    private readonly now: () => number;

    constructor(options: SpendTrackerOptions) {
        this.capUsd = options.capUsd;
        this.windowMs = options.windowMs ?? 24 * 60 * 60 * 1000;
        this.now = options.now ?? Date.now;
        this.windowStart = this.now();
    }

    private rollWindow(): void {
        const now = this.now();
        if (now - this.windowStart >= this.windowMs) {
            this.windowStart = now;
            this.spent = 0;
        }
    }

    canSpend(): boolean {
        this.rollWindow();
        return this.spent < this.capUsd;
    }

    record(usd: number): void {
        this.rollWindow();
        if (Number.isFinite(usd) && usd > 0) this.spent += usd;
    }

    snapshot(): SpendSnapshot {
        this.rollWindow();
        return {
            spentUsd: Number(this.spent.toFixed(6)),
            capUsd: this.capUsd,
            remainingUsd: Number(Math.max(0, this.capUsd - this.spent).toFixed(6)),
            resetMs: Math.max(0, this.windowStart + this.windowMs - this.now()),
        };
    }
}

export interface ClientIdentityOptions {
    /** Whether forwarded headers may be consulted at all. */
    trustProxy: boolean;
    /** Platform headers holding a verified client address, tried in order. */
    clientIpHeaders?: string[];
    /** Number of trusted proxies in front of this server. */
    trustedProxyHops?: number;
}

/**
 * Derive a client identity for metering.
 *
 * Forwarded headers are only consulted when the operator has declared that the
 * server sits behind a trusted proxy; otherwise any client could set them and
 * mint unlimited identities.
 *
 * Even then, the left-most `X-Forwarded-For` entry is *not* used. A proxy that
 * preserves the inbound header and appends to it leaves attacker-controlled
 * values on the left, so a rotating forgery would defeat every per-client limit
 * at once. The chain is read from the right instead: with `trustedProxyHops`
 * proxies in front, each appending the address it saw, the real client sits
 * exactly that many entries from the end.
 */
export function clientKey(
    headers: Headers,
    directIp: string | undefined,
    options: ClientIdentityOptions,
): string {
    const fallback = directIp ? normalizeIp(directIp) : 'unknown';
    if (!options.trustProxy) return fallback;

    // A platform header is authoritative because the platform overwrites it,
    // which is what makes it preferable to reasoning about chain length.
    for (const header of options.clientIpHeaders ?? []) {
        const value = headers.get(header)?.trim();
        if (!value) continue;
        // A comma means something appended to it, so it is not the single
        // verified value this header is supposed to carry.
        if (value.includes(',')) continue;
        return normalizeIp(value);
    }

    const forwarded = headers.get('x-forwarded-for');
    if (forwarded) {
        const entries = forwarded
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean);
        const hops = Math.max(1, options.trustedProxyHops ?? 1);
        const index = entries.length - hops;
        if (index >= 0 && entries[index]) return normalizeIp(entries[index]);
    }

    return fallback;
}

function normalizeIp(value: string): string {
    let ip = value;
    // Strip an IPv6 bracket form and any `:port` suffix on IPv4.
    if (ip.startsWith('[')) {
        const close = ip.indexOf(']');
        if (close !== -1) ip = ip.slice(1, close);
    } else if ((ip.match(/:/g) ?? []).length === 1) {
        ip = ip.split(':')[0];
    }
    // IPv4-mapped IPv6 addresses should meter as the IPv4 address.
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
    if (mapped) ip = mapped[1];
    return ip.toLowerCase();
}

export function rateLimitError(decision: RateLimitDecision, code: 'quota_exceeded' | 'busy' = 'quota_exceeded'): HostedError {
    return new HostedError(code, {
        retryAfterSeconds: Math.max(1, Math.ceil(decision.resetMs / 1000)),
        logDetail: `rate limited, resets in ${Math.ceil(decision.resetMs / 1000)}s`,
    });
}
