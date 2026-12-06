/**
 * Hosted cache and cache-key construction.
 *
 * The correctness rule for this file: a cache key must never be derived from a
 * mutable identifier alone. A pull request number, a branch name, and a short
 * SHA all point at different content over time, so callers resolve them to full
 * commit SHAs first and key on those. Version constants are mixed in so a change
 * to the parser or the response shape cannot serve stale entries after a deploy.
 */

import { createHash } from 'crypto';

/**
 * Bump when `DiffParser` output changes shape or semantics, so previously
 * cached parses are not reused.
 */
export const PARSER_VERSION = 1;

/** Bump when an `/api/v1` response body shape changes. */
export const SCHEMA_VERSION = 1;

/** Bump when a prompt in `src/llm/prompts.ts` changes. */
export const PROMPT_VERSION = 1;

export interface HostedCache {
    get<T>(key: string): Promise<T | undefined>;
    set<T>(key: string, value: T, ttlMs: number): Promise<void>;
    delete(key: string): Promise<void>;
    clear(): Promise<void>;
    stats(): CacheStats;
}

export interface CacheStats {
    entries: number;
    hits: number;
    misses: number;
    evictions: number;
    expirations: number;
}

interface CacheRecord {
    value: unknown;
    expiresAt: number;
    /** Rough size used for the byte budget; exact accounting is not worth the cost. */
    weight: number;
}

export interface MemoryCacheOptions {
    maxEntries?: number;
    maxBytes?: number;
    now?: () => number;
}

/**
 * In-process LRU cache with TTLs.
 *
 * This is deliberately behind the `HostedCache` interface: a single-instance
 * deployment is fine with process memory, but multi-instance deployments need a
 * shared store, and swapping the implementation should not touch call sites.
 */
export class MemoryCache implements HostedCache {
    private readonly entries = new Map<string, CacheRecord>();
    private readonly maxEntries: number;
    private readonly maxBytes: number;
    private readonly now: () => number;
    private bytes = 0;
    private hits = 0;
    private misses = 0;
    private evictions = 0;
    private expirations = 0;

    constructor(options: MemoryCacheOptions = {}) {
        this.maxEntries = options.maxEntries ?? 2_000;
        this.maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
        this.now = options.now ?? Date.now;
    }

    async get<T>(key: string): Promise<T | undefined> {
        const record = this.entries.get(key);
        if (!record) {
            this.misses++;
            return undefined;
        }

        if (record.expiresAt <= this.now()) {
            this.remove(key, record);
            this.expirations++;
            this.misses++;
            return undefined;
        }

        // Re-insert so Map iteration order stays least-recently-used first.
        this.entries.delete(key);
        this.entries.set(key, record);
        this.hits++;
        return record.value as T;
    }

    async set<T>(key: string, value: T, ttlMs: number): Promise<void> {
        if (ttlMs <= 0) return;

        const existing = this.entries.get(key);
        if (existing) this.remove(key, existing);

        const weight = estimateWeight(value);
        // A single oversized entry would immediately evict everything else.
        if (weight > this.maxBytes) return;

        this.entries.set(key, { value, expiresAt: this.now() + ttlMs, weight });
        this.bytes += weight;
        this.evictAsNeeded();
    }

    async delete(key: string): Promise<void> {
        const record = this.entries.get(key);
        if (record) this.remove(key, record);
    }

    async clear(): Promise<void> {
        this.entries.clear();
        this.bytes = 0;
    }

    stats(): CacheStats {
        return {
            entries: this.entries.size,
            hits: this.hits,
            misses: this.misses,
            evictions: this.evictions,
            expirations: this.expirations,
        };
    }

    private remove(key: string, record: CacheRecord): void {
        this.entries.delete(key);
        this.bytes -= record.weight;
        if (this.bytes < 0) this.bytes = 0;
    }

    private evictAsNeeded(): void {
        while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
            const oldest = this.entries.keys().next();
            if (oldest.done) break;
            const record = this.entries.get(oldest.value);
            if (!record) break;
            this.remove(oldest.value, record);
            this.evictions++;
        }
    }
}

function estimateWeight(value: unknown): number {
    if (typeof value === 'string') return value.length * 2 + 32;
    try {
        return JSON.stringify(value).length * 2 + 64;
    } catch {
        return 1024;
    }
}

export function sha256Hex(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

/**
 * Cache visibility scope.
 *
 * Public repository content is shared across visitors. Anything fetched with a
 * user's credentials must be scoped to that user so a private diff can never be
 * served from a shared entry.
 */
export type CacheScope = { kind: 'public' } | { kind: 'user'; userId: string };

export const PUBLIC_SCOPE: CacheScope = { kind: 'public' };

function scopePrefix(scope: CacheScope): string {
    return scope.kind === 'public' ? 'public' : `user:${sha256Hex(scope.userId).slice(0, 32)}`;
}

function stableKey(scope: CacheScope, namespace: string, parts: Record<string, string | number | boolean | undefined>): string {
    const canonical = Object.keys(parts)
        .sort()
        .filter((key) => parts[key] !== undefined)
        .map((key) => `${key}=${String(parts[key])}`)
        .join('&');

    return `${scopePrefix(scope)}:${namespace}:${sha256Hex(canonical)}`;
}

/**
 * Numeric repository id rather than `owner/repo`: GitHub repositories can be
 * renamed or transferred, and the id is what actually identifies the content.
 */
export interface RepoIdentity {
    repoId: number;
}

export type DiffKind = 'commit' | 'pull' | 'compare';

export interface DiffCacheKeyInput extends RepoIdentity {
    kind: DiffKind;
    /** Full 40-character SHA. Never a branch name, tag, or short SHA. */
    baseSha: string;
    /** Full 40-character SHA. */
    headSha: string;
    /** Diff options that change the bytes, e.g. the range separator. */
    options?: string;
}

export function diffCacheKey(input: DiffCacheKeyInput, scope: CacheScope = PUBLIC_SCOPE): string {
    return stableKey(scope, 'diff', {
        repoId: input.repoId,
        kind: input.kind,
        baseSha: input.baseSha,
        headSha: input.headSha,
        options: input.options ?? '',
        parser: PARSER_VERSION,
        schema: SCHEMA_VERSION,
    });
}

export interface AiCacheKeyInput {
    model: string;
    promptKind: string;
    /** Hash of the exact diff text sent to the model, not of the whole diff. */
    diffHash: string;
    /** Normalized free-text question, if any. */
    question?: string;
}

export function aiCacheKey(input: AiCacheKeyInput, scope: CacheScope = PUBLIC_SCOPE): string {
    return stableKey(scope, 'ai', {
        model: input.model,
        promptKind: input.promptKind,
        diffHash: input.diffHash,
        question: input.question ? sha256Hex(input.question) : '',
        prompt: PROMPT_VERSION,
        schema: SCHEMA_VERSION,
    });
}

/** Key for a mutable listing (commits, branches, open PRs). Short TTL only. */
export function listingCacheKey(
    namespace: string,
    parts: Record<string, string | number | boolean | undefined>,
    scope: CacheScope = PUBLIC_SCOPE,
): string {
    return stableKey(scope, `list:${namespace}`, { ...parts, schema: SCHEMA_VERSION });
}

/** Key for a conditional-request record (ETag plus the body it validated). */
export function etagCacheKey(url: string, scope: CacheScope = PUBLIC_SCOPE): string {
    return stableKey(scope, 'etag', { url });
}
