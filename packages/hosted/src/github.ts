/**
 * GitHub REST client for hosted mode.
 *
 * Two design points drive this file:
 *
 * 1. Every diff is fetched against fully-resolved commit SHAs. GitHub happily
 *    accepts a branch name or a PR number, but the content behind those moves,
 *    and caching it under a mutable name is how a service ends up serving a
 *    stale diff. Callers resolve first, then fetch, then cache on the SHAs.
 *
 * 2. Responses are read under a byte ceiling. GitHub caps its own diffs, and a
 *    hosted server must not turn an unusually large one into unbounded memory,
 *    so bodies are streamed and cut at a file boundary with the omission
 *    reported to the caller instead of silently dropped.
 */

import { Buffer } from 'buffer';
import { DiffParser, type ParsedDiff } from '@diffstudy/shared/git/parser';
import {
    etagCacheKey,
    listingCacheKey,
    diffCacheKey,
    PUBLIC_SCOPE,
    type CacheScope,
    type HostedCache,
    type DiffKind,
} from './cache';
import { HostedError } from './errors';
import type { HostedCacheTtls } from './config';
import type { Logger, Metrics } from './telemetry';

const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';

/**
 * Credentials and cache visibility for one GitHub request chain.
 *
 * Public browsing uses the deployment token with shared cache entries. Private
 * repository access must carry a viewer token and a user-scoped cache entry.
 */
export interface AccessContext {
    scope: CacheScope;
    token?: string;
    allowPrivate: boolean;
}

export const PUBLIC_ACCESS: AccessContext = {
    scope: PUBLIC_SCOPE,
    allowPrivate: false,
};

export interface RepoSummary {
    /** Numeric id; stable across renames and the basis for cache identity. */
    id: number;
    owner: string;
    name: string;
    fullName: string;
    description: string | null;
    defaultBranch: string;
    isPrivate: boolean;
    isArchived: boolean;
    isFork: boolean;
    stars: number;
    /** Repository size as reported by GitHub, in kilobytes. */
    sizeKb: number;
    pushedAt: string | null;
    htmlUrl: string;
}

export interface CommitSummary {
    sha: string;
    shortSha: string;
    message: string;
    /** First line of the commit message. */
    title: string;
    authorName: string | null;
    authorLogin: string | null;
    authorAvatarUrl: string | null;
    authoredAt: string | null;
    committedAt: string | null;
    parents: string[];
}

export interface PullSummary {
    number: number;
    title: string;
    body: string | null;
    state: 'open' | 'closed';
    isDraft: boolean;
    isMerged: boolean;
    authorLogin: string | null;
    authorAvatarUrl: string | null;
    baseRef: string;
    baseSha: string;
    headRef: string;
    headSha: string;
    headRepoFullName: string | null;
    changedFiles: number | null;
    additions: number | null;
    deletions: number | null;
    commits: number | null;
    labels: string[];
    createdAt: string | null;
    updatedAt: string | null;
    htmlUrl: string;
}

export interface BranchSummary {
    name: string;
    sha: string;
    isProtected: boolean;
    isDefault: boolean;
}

export type TruncationReason = 'bytes' | 'files' | 'lines' | 'file_bytes';

export interface DiffTruncation {
    truncated: boolean;
    reasons: TruncationReason[];
    /** Files present upstream but absent from this response. */
    omittedFiles: number;
    /** Byte ceiling that applied, when `bytes` is among the reasons. */
    byteLimit?: number;
}

export interface DiffResult {
    files: ParsedDiff[];
    summary: { files: number; additions: number; deletions: number };
    truncation: DiffTruncation;
    /** Identity the content was cached under; useful for AI cache keys. */
    identity: { repoId: number; kind: DiffKind; baseSha: string; headSha: string };
}

export interface RateLimitState {
    limit: number | null;
    remaining: number | null;
    resetAt: number | null;
    lastCheckedAt: number | null;
}

export interface GitHubClientOptions {
    cache: HostedCache;
    cacheTtls: HostedCacheTtls;
    timeoutMs: number;
    maxDiffBytes: number;
    maxJsonBytes: number;
    maxFiles: number;
    maxDiffLines: number;
    maxFileDiffBytes: number;
    token?: string;
    fetchImpl?: typeof fetch;
    logger?: Logger;
    metrics?: Metrics;
    userAgent?: string;
}

interface RequestOptions {
    accept?: string;
    access?: AccessContext;
    signal?: AbortSignal;
    /** Cache the body under its ETag and revalidate on later calls. */
    conditional?: boolean;
    ttlMs?: number;
}

interface RawResponse {
    status: number;
    headers: Headers;
    /** Body text, already bounded. */
    text: string;
    /** True when the byte ceiling cut the body short. */
    bodyTruncated: boolean;
}

export class GitHubClient {
    private readonly parser = new DiffParser();
    private readonly fetchImpl: typeof fetch;
    private readonly rateLimit: RateLimitState = {
        limit: null,
        remaining: null,
        resetAt: null,
        lastCheckedAt: null,
    };

    constructor(private readonly options: GitHubClientOptions) {
        this.fetchImpl = options.fetchImpl ?? fetch;
    }

    rateLimitState(): RateLimitState {
        return { ...this.rateLimit };
    }

    // ---------------------------------------------------------------- metadata

    async getRepo(owner: string, repo: string, access: AccessContext = PUBLIC_ACCESS): Promise<RepoSummary> {
        const key = listingCacheKey('repo', { owner: owner.toLowerCase(), repo: repo.toLowerCase() }, access.scope);
        const cached = await this.options.cache.get<RepoSummary>(key);
        if (cached) {
            this.assertVisible(cached, access);
            return cached;
        }

        const json = await this.getJson<Json>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
            { access },
        );

        const summary = toRepoSummary(json, owner, repo);

        // The numeric id is the cache identity for every diff in this repository,
        // so a response without one cannot be used at all.
        if (!Number.isFinite(summary.id)) {
            throw new HostedError('upstream_unavailable', { logDetail: 'repository response had no numeric id' });
        }
        // A deployment token may have access to private repositories. Hosted
        // mode has no user authentication, so serving one would expose it to
        // every visitor who can guess its owner/name.
        this.assertVisible(summary, access);

        await this.options.cache.set(key, summary, this.options.cacheTtls.repoMetaMs);
        return summary;
    }

    private assertVisible(summary: RepoSummary, access: AccessContext): void {
        if (summary.isPrivate && !access.allowPrivate) {
            throw new HostedError('not_found', { logDetail: 'private repository refused in public hosted mode' });
        }
    }

    /**
     * Resolve any ref (branch, tag, short or full SHA) to a full commit.
     *
     * This is the single choke point that turns mutable input into the immutable
     * identity used for every downstream fetch and cache key.
     */
    async resolveCommit(
        owner: string,
        repo: string,
        ref: string,
        access: AccessContext = PUBLIC_ACCESS,
    ): Promise<CommitSummary> {
        const json = await this.getJson<Json>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeRef(ref)}`,
            { access, conditional: true, ttlMs: this.options.cacheTtls.listingMs },
        );
        return toCommitSummary(json);
    }

    async listCommits(
        owner: string,
        repo: string,
        ref: string,
        limit: number,
        access: AccessContext = PUBLIC_ACCESS,
    ): Promise<CommitSummary[]> {
        const query = new URLSearchParams({ sha: ref, per_page: String(limit) });
        const json = await this.getJson<Json>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?${query.toString()}`,
            { access, conditional: true, ttlMs: this.options.cacheTtls.listingMs },
        );
        return array(json).map(toCommitSummary);
    }

    async listBranches(
        owner: string,
        repo: string,
        limit: number,
        defaultBranch: string,
        access: AccessContext = PUBLIC_ACCESS,
    ): Promise<BranchSummary[]> {
        const query = new URLSearchParams({ per_page: String(limit) });
        const json = await this.getJson<Json>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?${query.toString()}`,
            { access, conditional: true, ttlMs: this.options.cacheTtls.listingMs },
        );

        return array(json).map((entry) => ({
            name: str(record(entry).name),
            sha: str(at(entry, 'commit', 'sha')),
            isProtected: record(entry).protected === true,
            isDefault: str(record(entry).name) === defaultBranch,
        }));
    }

    async listPulls(
        owner: string,
        repo: string,
        params: { state?: 'open' | 'closed' | 'all'; limit: number },
        access: AccessContext = PUBLIC_ACCESS,
    ): Promise<PullSummary[]> {
        const query = new URLSearchParams({
            state: params.state ?? 'open',
            per_page: String(params.limit),
            sort: 'updated',
            direction: 'desc',
        });
        const json = await this.getJson<Json>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?${query.toString()}`,
            { access, conditional: true, ttlMs: this.options.cacheTtls.listingMs },
        );
        return array(json).map(toPullSummary);
    }

    async getPull(
        owner: string,
        repo: string,
        number: number,
        access: AccessContext = PUBLIC_ACCESS,
    ): Promise<PullSummary> {
        const json = await this.getJson<Json>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`,
            { access, conditional: true, ttlMs: this.options.cacheTtls.listingMs },
        );
        return toPullSummary(json);
    }

    // ------------------------------------------------------------------- diffs

    async getCommitDiff(
        owner: string,
        repo: string,
        repoId: number,
        commit: CommitSummary,
        access: AccessContext = PUBLIC_ACCESS,
    ): Promise<DiffResult> {
        // A root commit has no parent to diff against; GitHub still returns the
        // full introduction of every file, so treat the commit as its own base.
        const baseSha = commit.parents[0] ?? commit.sha;
        return this.fetchDiff({
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${commit.sha}`,
            identity: { repoId, kind: 'commit', baseSha, headSha: commit.sha },
            access,
        });
    }

    async getPullDiff(
        owner: string,
        repo: string,
        repoId: number,
        pull: PullSummary,
        access: AccessContext = PUBLIC_ACCESS,
    ): Promise<DiffResult> {
        // The URL carries the mutable PR number because that endpoint produces
        // the canonical PR diff, but the cache identity is the resolved SHA
        // pair, so a new push produces a new key instead of a stale hit.
        return this.fetchDiff({
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pull.number}`,
            identity: { repoId, kind: 'pull', baseSha: pull.baseSha, headSha: pull.headSha },
            access,
        });
    }

    /**
     * Diff two refs in a repository.
     *
     * `upstreamRefs` overrides what goes into the compare URL. Cross-fork specs
     * (`contributor:feature`) must be sent to GitHub verbatim: the fork's commits
     * are not reachable by SHA through the base repository, so substituting the
     * resolved SHA turns a valid comparison into a 404. The cache identity stays
     * the resolved SHA pair either way, so a new push still produces a new key.
     */
    async getCompareDiff(
        owner: string,
        repo: string,
        repoId: number,
        baseSha: string,
        headSha: string,
        separator: '...' | '..',
        access: AccessContext = PUBLIC_ACCESS,
        upstreamRefs?: { base: string; head: string },
    ): Promise<DiffResult> {
        const spec = upstreamRefs
            ? `${encodeRef(upstreamRefs.base)}${separator}${encodeRef(upstreamRefs.head)}`
            : `${baseSha}${separator}${headSha}`;
        return this.fetchDiff({
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${spec}`,
            identity: { repoId, kind: 'compare', baseSha, headSha, options: separator },
            access,
        });
    }

    private async fetchDiff(args: {
        path: string;
        identity: { repoId: number; kind: DiffKind; baseSha: string; headSha: string; options?: string };
        access: AccessContext;
        signal?: AbortSignal;
    }): Promise<DiffResult> {
        const key = diffCacheKey(args.identity, args.access.scope);
        const cached = await this.options.cache.get<DiffResult>(key);
        if (cached) {
            this.options.metrics?.increment('diff_cache_hit');
            return cached;
        }
        this.options.metrics?.increment('diff_cache_miss');

        const response = await this.request(args.path, {
            accept: 'application/vnd.github.diff',
            access: args.access,
            signal: args.signal,
        });

        if (response.status === 406) {
            // GitHub refuses to render diffs beyond its own file ceiling.
            throw new HostedError('diff_unavailable', {
                logDetail: 'upstream refused the diff as too large (406)',
            });
        }

        this.assertOk(response, args.path);

        const result = this.parseBoundedDiff(response, args.identity);
        await this.options.cache.set(key, result, this.options.cacheTtls.immutableMs);
        return result;
    }

    /**
     * Parse a diff body while enforcing file, line, and byte ceilings.
     *
     * Limits are applied after parsing rather than by truncating the text, so
     * the omission can be counted and reported precisely.
     */
    private parseBoundedDiff(
        response: RawResponse,
        identity: { repoId: number; kind: DiffKind; baseSha: string; headSha: string },
    ): DiffResult {
        const reasons = new Set<TruncationReason>();
        if (response.bodyTruncated) reasons.add('bytes');

        const text = response.bodyTruncated ? cutAtFileBoundary(response.text) : response.text;
        const parsed = this.parser.parse(text);

        let files = parsed;
        let omittedFiles = 0;

        if (files.length > this.options.maxFiles) {
            omittedFiles += files.length - this.options.maxFiles;
            files = files.slice(0, this.options.maxFiles);
            reasons.add('files');
        }

        // Drop hunks past the global line ceiling, and note per-file truncation
        // so one enormous file cannot crowd out everything after it.
        let lineBudget = this.options.maxDiffLines;
        const bounded: ParsedDiff[] = [];
        for (const rawFile of files) {
            if (lineBudget <= 0) {
                omittedFiles++;
                reasons.add('lines');
                continue;
            }

            // Apply the per-file byte cap before the line budget, so a single
            // generated or minified file is trimmed to its own limit instead of
            // spending the whole response's line allowance on one path.
            const file = this.capFileBytes(rawFile, reasons);
            const fileLines = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
            if (fileLines <= lineBudget) {
                lineBudget -= fileLines;
                bounded.push(file);
                continue;
            }

            const hunks: typeof file.hunks = [];
            for (const hunk of file.hunks) {
                if (hunk.lines.length > lineBudget) break;
                hunks.push(hunk);
                lineBudget -= hunk.lines.length;
            }
            reasons.add('lines');
            bounded.push({ ...file, hunks });
            lineBudget = 0;
        }

        return {
            files: bounded,
            summary: {
                files: bounded.length,
                additions: bounded.reduce((sum, file) => sum + file.additions, 0),
                deletions: bounded.reduce((sum, file) => sum + file.deletions, 0),
            },
            truncation: {
                truncated: reasons.size > 0,
                reasons: [...reasons],
                omittedFiles,
                ...(reasons.has('bytes') ? { byteLimit: this.options.maxDiffBytes } : {}),
            },
            identity,
        };
    }

    /**
     * Trim one file's hunks to the per-file byte cap.
     *
     * Whole hunks are dropped rather than cut mid-hunk so every hunk that is
     * rendered still has correct line numbers and context.
     */
    private capFileBytes(file: ParsedDiff, reasons: Set<TruncationReason>): ParsedDiff {
        const limit = this.options.maxFileDiffBytes;
        const hunkBytes = file.hunks.map((hunk) => (
            hunk.lines.reduce(
                (sum, line) => sum + Buffer.byteLength(line.content, 'utf8') + 1,
                Buffer.byteLength(hunk.header, 'utf8') + 1,
            )
        ));

        const total = hunkBytes.reduce((sum, bytes) => sum + bytes, 0);
        if (total <= limit) return file;

        const hunks: ParsedDiff['hunks'] = [];
        let used = 0;
        for (const [index, hunk] of file.hunks.entries()) {
            const bytes = hunkBytes[index] ?? 0;
            if (used + bytes > limit) break;
            hunks.push(hunk);
            used += bytes;
        }

        reasons.add('file_bytes');
        return { ...file, hunks };
    }

    // ------------------------------------------------------------------ plumbing

    private async getJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
        const access = options.access ?? PUBLIC_ACCESS;
        const cacheKey = options.conditional ? etagCacheKey(path, access.scope) : null;
        const stored = cacheKey
            ? await this.options.cache.get<{ etag: string; body: string }>(cacheKey)
            : undefined;

        const response = await this.request(path, {
            ...options,
            accept: options.accept ?? 'application/vnd.github+json',
            etag: stored?.etag,
        });

        // A 304 costs nothing against the GitHub rate limit, which is the whole
        // reason ETags are worth the extra cache entry.
        if (response.status === 304 && stored) {
            this.options.metrics?.increment('github_not_modified');
            await this.options.cache.set(cacheKey!, stored, options.ttlMs ?? this.options.cacheTtls.listingMs);
            return JSON.parse(stored.body) as T;
        }

        this.assertOk(response, path);

        if (response.bodyTruncated) {
            throw new HostedError('upstream_unavailable', {
                logDetail: `upstream JSON exceeded ${this.options.maxJsonBytes} bytes`,
            });
        }

        if (cacheKey) {
            const etag = response.headers.get('etag');
            if (etag) {
                await this.options.cache.set(
                    cacheKey,
                    { etag, body: response.text },
                    options.ttlMs ?? this.options.cacheTtls.listingMs,
                );
            }
        }

        try {
            return JSON.parse(response.text) as T;
        } catch {
            throw new HostedError('upstream_unavailable', { logDetail: 'upstream returned malformed JSON' });
        }
    }

    private async request(
        path: string,
        options: RequestOptions & { etag?: string } = {},
    ): Promise<RawResponse> {
        const url = path.startsWith('http') ? path : `${GITHUB_API}${path}`;
        const headers = new Headers({
            accept: options.accept ?? 'application/vnd.github+json',
            'x-github-api-version': API_VERSION,
            'user-agent': this.options.userAgent ?? 'DiffStudy',
        });

        const access = options.access ?? PUBLIC_ACCESS;
        const token = access.token ?? this.options.token;
        if (token) headers.set('authorization', `Bearer ${token}`);
        if (options.etag) headers.set('if-none-match', options.etag);

        const signal = combineSignals(this.options.timeoutMs, options.signal);
        const startedAt = Date.now();

        let response: Response;
        try {
            response = await this.fetchImpl(url, { headers, signal, redirect: 'follow' });
        } catch (error) {
            const name = error instanceof Error ? error.name : '';
            const message = error instanceof Error ? error.message : String(error);
            this.options.metrics?.increment('github_request_error');
            if (name === 'AbortError' || name === 'TimeoutError') {
                throw new HostedError('timeout', { logDetail: `github request timed out: ${path}`, cause: error });
            }
            throw new HostedError('upstream_unavailable', { logDetail: `github fetch failed: ${message}`, cause: error });
        } finally {
            this.options.metrics?.observe('github_request_ms', Date.now() - startedAt);
        }

        // User tokens have their own GitHub quota; only track the deployment token.
        if (!access.token) this.recordRateLimit(response.headers);
        this.options.metrics?.increment(`github_status_${response.status}`);

        const bodyLimit = options.accept === 'application/vnd.github.diff'
            ? this.options.maxDiffBytes
            : this.options.maxJsonBytes;
        const { text, truncated } = await readBounded(response, bodyLimit);
        return { status: response.status, headers: response.headers, text, bodyTruncated: truncated };
    }

    private recordRateLimit(headers: Headers): void {
        const limit = Number(headers.get('x-ratelimit-limit'));
        const remaining = Number(headers.get('x-ratelimit-remaining'));
        const reset = Number(headers.get('x-ratelimit-reset'));

        if (Number.isFinite(limit)) this.rateLimit.limit = limit;
        if (Number.isFinite(remaining)) {
            this.rateLimit.remaining = remaining;
            this.options.metrics?.gauge('github_rate_limit_remaining', remaining);
        }
        if (Number.isFinite(reset)) this.rateLimit.resetAt = reset * 1000;
        this.rateLimit.lastCheckedAt = Date.now();
    }

    /**
     * Map upstream status codes onto the opaque error model. Upstream bodies are
     * never forwarded; they can quote the caller's input or the server's token
     * state.
     */
    private assertOk(response: RawResponse, path: string): void {
        if (response.status >= 200 && response.status < 300) return;

        const retryAfterHeader = Number(response.headers.get('retry-after'));
        const retryAfter = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : undefined;

        switch (response.status) {
            case 401:
                throw new HostedError('upstream_unauthorized', { logDetail: `401 from ${path}` });
            case 403:
            case 429: {
                // GitHub uses 403 for both rate limiting and genuine denial, and
                // only the headers distinguish them.
                const remaining = Number(response.headers.get('x-ratelimit-remaining'));
                const isRateLimit = remaining === 0
                    || response.status === 429
                    || /rate limit|secondary/i.test(response.text);

                if (isRateLimit) {
                    const resetAt = Number(response.headers.get('x-ratelimit-reset'));
                    const waitSeconds = retryAfter
                        ?? (Number.isFinite(resetAt) ? Math.max(1, Math.ceil(resetAt - Date.now() / 1000)) : 60);
                    throw new HostedError('upstream_rate_limited', {
                        retryAfterSeconds: Math.min(waitSeconds, 3600),
                        logDetail: `rate limited on ${path}`,
                    });
                }
                throw new HostedError('not_found', { logDetail: `403 from ${path}` });
            }
            case 404:
                throw new HostedError('not_found', { logDetail: `404 from ${path}` });
            case 406:
                throw new HostedError('diff_unavailable', { logDetail: `406 from ${path}` });
            case 422:
                throw new HostedError('diff_unavailable', { logDetail: `422 from ${path}` });
            case 451:
                throw new HostedError('not_found', { logDetail: `451 from ${path}` });
            default:
                throw new HostedError('upstream_unavailable', {
                    retryAfterSeconds: retryAfter,
                    logDetail: `${response.status} from ${path}`,
                });
        }
    }
}

/**
 * Read a response body up to `maxBytes`.
 *
 * Bun exposes `response.body` as a stream, so oversized payloads are abandoned
 * mid-flight rather than buffered in full and trimmed afterwards.
 */
async function readBounded(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
    const body = response.body;
    if (!body) return { text: '', truncated: false };

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;

            total += value.byteLength;
            if (total > maxBytes) {
                const keep = value.byteLength - (total - maxBytes);
                if (keep > 0) chunks.push(value.subarray(0, keep));
                truncated = true;
                break;
            }
            chunks.push(value);
        }
    } finally {
        // Releasing the lock lets the runtime tear down the connection for a
        // body we stopped consuming.
        try {
            await reader.cancel();
        } catch {
            // Cancellation failures are not actionable here.
        }
        reader.releaseLock?.();
    }

    const merged = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return { text: new TextDecoder().decode(merged), truncated };
}

/**
 * Trim a truncated diff back to the last complete file header so the parser is
 * never handed a half-written file entry.
 */
function cutAtFileBoundary(text: string): string {
    const marker = '\ndiff --git ';
    const lastBoundary = text.lastIndexOf(marker);
    if (lastBoundary <= 0) return text;
    return text.slice(0, lastBoundary + 1);
}

/**
 * Refs go into a path segment but may legitimately contain `/`
 * (`refs/heads/main`) and `:` (`owner:branch`), which must survive encoding.
 */
function encodeRef(ref: string): string {
    return ref
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/')
        .replace(/%3A/gi, ':');
}

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    if (!external) return timeout;
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeout, external]);
    return external.aborted ? external : timeout;
}

/**
 * Narrowing helpers for upstream JSON.
 *
 * The GitHub response is untrusted input like any other: a missing or
 * unexpectedly-typed field must produce a defined fallback rather than an
 * `undefined` that surfaces later as a broken page or a malformed cache key.
 */
type Json = unknown;

function record(value: Json): Record<string, Json> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, Json>)
        : {};
}

function array(value: Json): Json[] {
    return Array.isArray(value) ? (value as Json[]) : [];
}

function str(value: Json, fallback = ''): string {
    return typeof value === 'string' ? value : fallback;
}

function optStr(value: Json): string | null {
    return typeof value === 'string' ? value : null;
}

function num(value: Json, fallback = 0): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function optNum(value: Json): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Read a nested field, treating any non-object along the way as absent. */
function at(value: Json, ...path: string[]): Json {
    let current = value;
    for (const key of path) current = record(current)[key];
    return current;
}

function toRepoSummary(json: Json, owner: string, repo: string): RepoSummary {
    return {
        id: num(record(json).id, Number.NaN),
        owner: str(at(json, 'owner', 'login'), owner),
        name: str(record(json).name, repo),
        fullName: str(record(json).full_name, `${owner}/${repo}`),
        description: optStr(record(json).description),
        defaultBranch: str(record(json).default_branch, 'main'),
        isPrivate: record(json).private === true,
        isArchived: record(json).archived === true,
        isFork: record(json).fork === true,
        stars: num(record(json).stargazers_count),
        sizeKb: num(record(json).size),
        pushedAt: optStr(record(json).pushed_at),
        htmlUrl: str(record(json).html_url, `https://github.com/${owner}/${repo}`),
    };
}

function toCommitSummary(json: Json): CommitSummary {
    const sha = str(record(json).sha);
    const message = str(at(json, 'commit', 'message'));

    return {
        sha,
        shortSha: sha.slice(0, 7),
        message,
        title: message.split('\n', 1)[0] ?? '',
        authorName: optStr(at(json, 'commit', 'author', 'name')),
        authorLogin: optStr(at(json, 'author', 'login')),
        authorAvatarUrl: optStr(at(json, 'author', 'avatar_url')),
        authoredAt: optStr(at(json, 'commit', 'author', 'date')),
        committedAt: optStr(at(json, 'commit', 'committer', 'date')),
        parents: array(record(json).parents).map((parent) => str(record(parent).sha)).filter(Boolean),
    };
}

function toPullSummary(json: Json): PullSummary {
    const fields = record(json);

    return {
        number: num(fields.number, 0),
        title: str(fields.title),
        body: optStr(fields.body),
        state: fields.state === 'closed' ? 'closed' : 'open',
        isDraft: fields.draft === true,
        // `merged` appears on a single pull request; a list only carries `merged_at`.
        isMerged: fields.merged === true || typeof fields.merged_at === 'string',
        authorLogin: optStr(at(json, 'user', 'login')),
        authorAvatarUrl: optStr(at(json, 'user', 'avatar_url')),
        baseRef: str(at(json, 'base', 'ref')),
        baseSha: str(at(json, 'base', 'sha')),
        headRef: str(at(json, 'head', 'ref')),
        headSha: str(at(json, 'head', 'sha')),
        headRepoFullName: optStr(at(json, 'head', 'repo', 'full_name')),
        changedFiles: optNum(fields.changed_files),
        additions: optNum(fields.additions),
        deletions: optNum(fields.deletions),
        commits: optNum(fields.commits),
        labels: array(fields.labels).map((label) => str(record(label).name)).filter(Boolean),
        createdAt: optStr(fields.created_at),
        updatedAt: optStr(fields.updated_at),
        htmlUrl: str(fields.html_url),
    };
}
