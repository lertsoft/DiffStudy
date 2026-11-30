/**
 * Bounded AI for hosted mode.
 *
 * The operator pays for every token, so this module is built around limits
 * rather than capability:
 *
 * - The model is pinned server-side. Clients pick an action, never a model.
 * - The diff is trimmed to a byte budget before it becomes a prompt, because an
 *   unbounded diff is both a context-window failure and an unbounded bill.
 * - Answers are cached against the exact bytes sent to the model, so the same
 *   commit explained twice costs once.
 * - Every call carries a timeout, a per-client quota, a concurrency slot, and a
 *   daily spend ceiling.
 */

import { Buffer } from 'buffer';
import { DiffFormatter } from '@diffstudy/shared/git/formatter';
import type { ParsedDiff, ParsedHunk, ParsedLine } from '@diffstudy/shared/git/parser';
import { LLMClient } from '@diffstudy/shared/llm/client';
import {
    SYSTEM_PROMPT,
    createExplainPrompt,
    createReviewPrompt,
    createSummaryPrompt,
    createQuestionPrompt,
    createHighlightsPrompt,
} from '@diffstudy/shared/llm/prompts';
import { aiCacheKey, sha256Hex, PUBLIC_SCOPE, type CacheScope, type HostedCache } from './cache';
import type { HostedConfig } from './config';
import { HostedError } from './errors';
import { ConcurrencyLimiter, RateLimiter, SpendTracker, rateLimitError, type ConcurrencyRelease } from './quota';
import type { Logger, Metrics } from './telemetry';

const formatter = new DiffFormatter();

export type AiAction = 'explain' | 'review' | 'summary' | 'ask' | 'highlights';

export interface DiffBudget {
    files: ParsedDiff[];
    /** Files dropped entirely because the budget ran out. */
    omittedFiles: number;
    /** Files included with only some of their hunks. */
    partialFiles: number;
    bytes: number;
}

export interface SelectDiffOptions {
    /** Reorder files before budgeting; indices refer to the original array. */
    order?: number[];
}

/**
 * Trim a diff down to a byte budget.
 *
 * Files are considered in their original order so the result still reads like
 * the change under review, but no single file may claim more than a quarter of
 * the budget: otherwise one generated lockfile crowds out every file a reviewer
 * actually cares about.
 *
 * When `order` is supplied, files are visited in that sequence instead.
 */
export function selectDiffForModel(
    diffs: ParsedDiff[],
    maxBytes: number,
    options: SelectDiffOptions = {},
): DiffBudget {
    const ordered = options.order && options.order.length > 0
        ? options.order.map((index) => diffs[index]).filter(Boolean)
        : diffs;

    if (maxBytes <= 0 || ordered.length === 0) {
        return { files: [], omittedFiles: ordered.length, partialFiles: 0, bytes: 0 };
    }

    const perFileCeiling = Math.max(4096, Math.floor(maxBytes / 4));
    const selected: ParsedDiff[] = [];
    let remaining = maxBytes;
    let omittedFiles = 0;
    let partialFiles = 0;

    for (const file of ordered) {
        if (remaining <= 0) {
            omittedFiles++;
            continue;
        }

        const fileBudget = Math.min(remaining, perFileCeiling);
        const whole = measureFile(file);

        if (whole <= fileBudget) {
            selected.push(file);
            remaining -= whole;
            continue;
        }

        const trimmed = trimFileToBudget(file, fileBudget);
        if (trimmed.hunks.length === 0) {
            omittedFiles++;
            continue;
        }

        selected.push(trimmed);
        remaining -= measureFile(trimmed);
        partialFiles++;
    }

    return {
        files: selected,
        omittedFiles,
        partialFiles,
        bytes: maxBytes - Math.max(0, remaining),
    };
}

/** Rendered cost of a file, matching how `DiffFormatter` will lay it out. */
function measureFile(file: ParsedDiff): number {
    let bytes = Buffer.byteLength(file.newFile, 'utf8') + 64;
    for (const hunk of file.hunks) bytes += measureHunk(hunk);
    return bytes;
}

/**
 * Trim a file to a byte budget, preferring whole hunks.
 *
 * When not even the first hunk fits — the usual shape of a newly added large
 * file, which is a single enormous hunk — the hunk is cut at a line boundary
 * rather than dropping the file. Sending the first part of a new file is far
 * more useful than sending nothing about it.
 */
function trimFileToBudget(file: ParsedDiff, budget: number): ParsedDiff {
    const hunks: ParsedHunk[] = [];
    const overhead = Buffer.byteLength(file.newFile, 'utf8') + 64;
    let used = overhead;

    for (const hunk of file.hunks) {
        const hunkBytes = measureHunk(hunk);
        if (used + hunkBytes > budget) break;
        hunks.push(hunk);
        used += hunkBytes;
    }

    if (hunks.length === 0 && file.hunks.length > 0) {
        const first = file.hunks[0];
        let remaining = budget - overhead - (Buffer.byteLength(first.header, 'utf8') + 1);
        const lines: ParsedLine[] = [];

        for (const line of first.lines) {
            const cost = Buffer.byteLength(line.content, 'utf8') + 2;
            if (cost > remaining) break;
            lines.push(line);
            remaining -= cost;
        }

        if (lines.length > 0) hunks.push({ ...first, lines });
    }

    return { ...file, hunks };
}

function measureHunk(hunk: ParsedHunk): number {
    let bytes = Buffer.byteLength(hunk.header, 'utf8') + 1;
    for (const line of hunk.lines) bytes += Buffer.byteLength(line.content, 'utf8') + 2;
    return bytes;
}

/**
 * Model pricing in USD per million tokens.
 *
 * These figures drive the spend ceiling, not billing, so being approximate is
 * acceptable; an unknown model falls back to a deliberately pessimistic rate so
 * a misconfiguration cannot silently spend without limit.
 */
const MODEL_PRICING: Record<string, { inputPerMTok: number; outputPerMTok: number }> = {
    'gpt-4o-mini': { inputPerMTok: 0.15, outputPerMTok: 0.6 },
    'gpt-4o': { inputPerMTok: 2.5, outputPerMTok: 10 },
    'gpt-4.1-mini': { inputPerMTok: 0.4, outputPerMTok: 1.6 },
    'claude-3-5-haiku-20241022': { inputPerMTok: 0.8, outputPerMTok: 4 },
    'claude-3-5-sonnet-20241022': { inputPerMTok: 3, outputPerMTok: 15 },
    'claude-sonnet-4-20250514': { inputPerMTok: 3, outputPerMTok: 15 },
    'gemini-2.0-flash': { inputPerMTok: 0.1, outputPerMTok: 0.4 },
    'gemini-1.5-flash': { inputPerMTok: 0.075, outputPerMTok: 0.3 },
};

const FALLBACK_PRICING = { inputPerMTok: 5, outputPerMTok: 15 };

export function estimateCostUsd(
    model: string,
    provider: string,
    inputTokens: number,
    outputTokens: number,
): number {
    // Self-hosted inference has no per-token cost to meter.
    if (provider === 'ollama' || provider === 'lmstudio') return 0;

    const pricing = MODEL_PRICING[model] ?? FALLBACK_PRICING;
    return (inputTokens / 1_000_000) * pricing.inputPerMTok
        + (outputTokens / 1_000_000) * pricing.outputPerMTok;
}

/** Rough token count for providers that do not report usage. */
export function estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
}

export interface AiRequest {
    action: AiAction;
    diffs: ParsedDiff[];
    question?: string;
    /** Stable identity of the underlying diff content, for cache keying. */
    contentKey: string;
    clientKey: string;
    /** Optional ranked file order for budgeting. */
    fileOrder?: number[];
    scope?: CacheScope;
    signal?: AbortSignal;
}

export interface AiResult {
    action: AiAction;
    answer: string;
    cached: boolean;
    budget: {
        includedFiles: number;
        omittedFiles: number;
        partialFiles: number;
        truncated: boolean;
    };
    model: string;
}

export interface AiServiceOptions {
    config: HostedConfig;
    cache: HostedCache;
    logger: Logger;
    metrics: Metrics;
    /** Injection point for tests. */
    createClient?: (config: HostedConfig) => Pick<LLMClient, 'chat'>;
    now?: () => number;
}

/**
 * One model call, shared by every request asking the same question.
 *
 * Cancellation has to be reference-counted rather than taken from whichever
 * request happened to start the call. Aborting on the first disconnect would
 * fail the other visitors who joined the same in-flight answer, so the provider
 * call is only aborted once *every* participant has gone away.
 */
class SharedRun {
    private readonly controller = new AbortController();
    private participants = 0;
    /** Participants that carry a signal, and so are able to leave. */
    private abortable = 0;
    private departed = 0;

    get signal(): AbortSignal {
        return this.controller.signal;
    }

    /**
     * Attach a request to this run. Returns false when the run has already been
     * abandoned, in which case the caller should start a fresh one.
     */
    join(signal?: AbortSignal): boolean {
        if (this.controller.signal.aborted || signal?.aborted) return false;

        this.participants++;
        if (!signal) return true;

        this.abortable++;
        signal.addEventListener('abort', () => this.depart(), { once: true });
        return true;
    }

    private depart(): void {
        this.departed++;
        // A participant without a signal can never leave, so a run with one is
        // always carried to completion.
        if (this.abortable === this.participants && this.departed === this.participants) {
            this.controller.abort();
        }
    }
}

export class AiService {
    private readonly dailyLimiter: RateLimiter;
    private readonly concurrency: ConcurrencyLimiter;
    private readonly spend: SpendTracker;
    private readonly client: Pick<LLMClient, 'chat'> | null;
    private readonly model: string;
    private readonly provider: string;
    private readonly inFlight = new Map<string, { run: SharedRun; promise: Promise<AiResult> }>();

    constructor(private readonly options: AiServiceOptions) {
        const limits = options.config.limits;

        this.dailyLimiter = new RateLimiter({
            limit: limits.aiRequestsPerDayPerIp,
            windowMs: 24 * 60 * 60 * 1000,
            now: options.now,
        });
        this.concurrency = new ConcurrencyLimiter(limits.aiConcurrencyGlobal, limits.aiConcurrencyPerIp);
        this.spend = new SpendTracker({ capUsd: limits.dailyAiSpendUsd, now: options.now });

        const ai = options.config.ai;
        if (ai) {
            this.model = ai.model;
            this.provider = ai.provider;
            this.client = options.createClient
                ? options.createClient(options.config)
                : new LLMClient(ai.config);
        } else {
            this.model = '';
            this.provider = '';
            this.client = null;
        }
    }

    get enabled(): boolean {
        return this.client !== null;
    }

    /** Remaining allowance for a client, for display in the UI. */
    quotaFor(clientKey: string): { remaining: number; limit: number; resetMs: number } {
        const decision = this.dailyLimiter.peek(clientKey);
        return {
            remaining: decision.remaining,
            limit: this.options.config.limits.aiRequestsPerDayPerIp,
            resetMs: decision.resetMs,
        };
    }

    spendSnapshot() {
        return this.spend.snapshot();
    }

    async run(request: AiRequest): Promise<AiResult> {
        if (!this.client) {
            throw new HostedError('ai_unavailable', {
                logDetail: this.options.config.aiDisabledReason ?? 'no provider configured',
            });
        }

        // The client can already be gone by the time the diff has been fetched.
        // Bailing out here keeps a disconnected request from taking a quota unit,
        // a concurrency slot, and a provider call that nobody will read.
        this.assertNotAborted(request.signal);

        const limits = this.options.config.limits;
        const scope = request.scope ?? PUBLIC_SCOPE;

        const question = this.normalizeQuestion(request);
        const budget = selectDiffForModel(request.diffs, limits.maxModelInputBytes, {
            order: request.fileOrder,
        });

        if (budget.files.length === 0) {
            throw new HostedError('invalid_request', { logDetail: 'no diff content available to analyze' });
        }

        const prompt = this.buildPrompt(request.action, budget.files, question);
        const cacheKey = aiCacheKey(
            {
                model: this.model,
                promptKind: request.action,
                // Hash the prompt itself: it is exactly what the model sees, so
                // identical prompts share an answer and any budgeting change
                // naturally produces a new key.
                diffHash: sha256Hex(`${request.contentKey}\n${prompt}`),
                question,
            },
            scope,
        );

        const cached = await this.options.cache.get<string>(cacheKey);
        if (cached) {
            this.options.metrics.increment('ai_cache_hit');
            return this.toResult(request.action, cached, true, budget);
        }
        this.assertNotAborted(request.signal);
        this.options.metrics.increment('ai_cache_miss');

        const existing = this.inFlight.get(cacheKey);
        if (existing?.run.join(request.signal)) {
            this.options.metrics.increment('ai_inflight_hit');
            const result = await existing.promise;
            return { ...result, cached: true };
        }

        // Perform all admission checks synchronously BEFORE publishing into
        // `inFlight` so a rejected caller (quota/concurrency/budget) can never
        // poison a concurrent caller requesting the same cache key.
        if (!this.spend.canSpend()) {
            this.options.metrics.increment('ai_budget_exhausted');
            throw new HostedError('budget_exhausted', {
                retryAfterSeconds: Math.ceil(this.spend.snapshot().resetMs / 1000),
                logDetail: 'daily AI spend cap reached',
            });
        }

        const quota = this.dailyLimiter.check(request.clientKey);
        if (!quota.allowed) {
            this.options.metrics.increment('ai_quota_exceeded');
            throw rateLimitError(quota);
        }

        const slot = this.concurrency.tryAcquire(request.clientKey);
        if (!slot) {
            // The request never ran, so it should not consume the daily allowance.
            this.dailyLimiter.refund(request.clientKey);
            this.options.metrics.increment('ai_busy');
            throw new HostedError('busy', { retryAfterSeconds: 5, logDetail: 'AI concurrency limit reached' });
        }

        const run = new SharedRun();
        run.join(request.signal);
        const promise = this.executeAdmitted(request, prompt, cacheKey, budget, run.signal, slot);
        const entry = { run, promise };
        this.inFlight.set(cacheKey, entry);
        try {
            return await promise;
        } finally {
            if (this.inFlight.get(cacheKey) === entry) this.inFlight.delete(cacheKey);
        }
    }

    private async executeAdmitted(
        request: AiRequest,
        prompt: string,
        cacheKey: string,
        budget: DiffBudget,
        signal: AbortSignal,
        slot: ConcurrencyRelease,
    ): Promise<AiResult> {
        const startedAt = Date.now();
        try {
            // Re-checked with the slot held: the disconnect may have landed while
            // waiting on the quota and spend checks above.
            this.assertNotAborted(signal);
            const response = await this.callModel(prompt, signal);
            let answer = response.content.trim();

            if (!answer) {
                throw new HostedError('ai_failed', { logDetail: 'model returned an empty response' });
            }

            if (request.action === 'highlights') {
                answer = formatHighlightsAnswer(answer);
            }

            const inputTokens = response.usage?.inputTokens ?? estimateTokens(`${SYSTEM_PROMPT}\n${prompt}`);
            const outputTokens = response.usage?.outputTokens ?? estimateTokens(answer);
            const cost = estimateCostUsd(this.model, this.provider, inputTokens, outputTokens);

            this.spend.record(cost);
            this.options.metrics.increment('ai_tokens_input', inputTokens);
            this.options.metrics.increment('ai_tokens_output', outputTokens);
            this.options.metrics.observe('ai_request_ms', Date.now() - startedAt);
            this.options.logger.info('ai_completed', {
                action: request.action,
                model: this.model,
                inputTokens,
                outputTokens,
                estimatedCostUsd: Number(cost.toFixed(6)),
                includedFiles: budget.files.length,
                omittedFiles: budget.omittedFiles,
            });

            await this.options.cache.set(cacheKey, answer, this.options.config.cacheTtls.aiMs);
            return this.toResult(request.action, answer, false, budget);
        } catch (error) {
            // No answer was produced, so the attempt should not consume the daily
            // allowance: a provider outage would otherwise lock every visitor out
            // for a full day without ever having answered them. Abuse is still
            // bounded by the per-IP rate limit and the concurrency cap, and money
            // is tracked separately by `spend`, which only records real usage.
            this.dailyLimiter.refund(request.clientKey);
            throw error;
        } finally {
            slot.release();
        }
    }

    private normalizeQuestion(request: AiRequest): string | undefined {
        if (request.action !== 'ask') return undefined;

        const question = request.question?.trim();
        if (!question) {
            throw new HostedError('invalid_request', { logDetail: 'ask action requires a question' });
        }
        if (question.length > this.options.config.limits.maxQuestionChars) {
            throw new HostedError('payload_too_large', { logDetail: 'question exceeded the character limit' });
        }
        return question;
    }

    private buildPrompt(action: AiAction, files: ParsedDiff[], question?: string): string {
        switch (action) {
            case 'explain':
                return createExplainPrompt(files);
            case 'review':
                return createReviewPrompt(files);
            case 'summary':
                return createSummaryPrompt(files);
            case 'ask':
                return createQuestionPrompt(files, question ?? '');
            case 'highlights':
                return createHighlightsPrompt(files);
        }
    }

    /**
     * Refuse work for a client that has already gone away.
     *
     * Reported as a timeout because the response never reaches anyone: the code
     * only shapes the log line and the metric.
     */
    private assertNotAborted(signal?: AbortSignal): void {
        if (!signal?.aborted) return;
        this.options.metrics.increment('ai_client_aborted');
        throw new HostedError('timeout', { logDetail: 'client disconnected before the model call' });
    }

    /**
     * Invoke the model under a timeout.
     *
     * The signal is passed to the provider SDK so the underlying HTTP request is
     * actually aborted, and the race is a backstop for a provider that ignores
     * it and would otherwise hold the slot forever.
     */
    private async callModel(prompt: string, external?: AbortSignal) {
        const controller = new AbortController();
        const timeoutMs = this.options.config.limits.llmTimeoutMs;
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        const onExternalAbort = () => controller.abort();
        external?.addEventListener('abort', onExternalAbort, { once: true });

        try {
            return await Promise.race([
                this.client!.chat(
                    [
                        { role: 'system', content: SYSTEM_PROMPT },
                        { role: 'user', content: prompt },
                    ],
                    { signal: controller.signal },
                ),
                new Promise<never>((_, reject) => {
                    controller.signal.addEventListener('abort', () => {
                        reject(new HostedError('timeout', { logDetail: `model call exceeded ${timeoutMs}ms` }));
                    }, { once: true });
                }),
            ]);
        } catch (error) {
            if (error instanceof HostedError) throw error;
            const name = error instanceof Error ? error.name : '';
            if (name === 'AbortError' || name === 'TimeoutError') {
                throw new HostedError('timeout', { logDetail: 'model call aborted', cause: error });
            }
            this.options.metrics.increment('ai_provider_error');
            // Provider errors can quote the API key or the prompt, so they are
            // logged and replaced rather than forwarded.
            throw new HostedError('ai_failed', {
                logDetail: error instanceof Error ? error.message : String(error),
                cause: error,
            });
        } finally {
            clearTimeout(timer);
            external?.removeEventListener('abort', onExternalAbort);
        }
    }

    private toResult(action: AiAction, answer: string, cached: boolean, budget: DiffBudget): AiResult {
        return {
            action,
            answer,
            cached,
            budget: {
                includedFiles: budget.files.length,
                omittedFiles: budget.omittedFiles,
                partialFiles: budget.partialFiles,
                truncated: budget.omittedFiles > 0 || budget.partialFiles > 0,
            },
            model: this.model,
        };
    }
}

/** Markdown rendering of a budgeted diff, used by tests and diagnostics. */
export function renderBudgetedDiff(files: ParsedDiff[]): string {
    return formatter.toMarkdown(files);
}

/**
 * Parse a highlights JSON response from the model, falling back to raw markdown
 * when the model does not comply with the schema.
 */
export function formatHighlightsAnswer(raw: string): string {
    const json = extractJsonObject(raw);
    if (!json) return raw;

    try {
        const parsed = JSON.parse(json) as {
            headline?: string;
            items?: Array<{ file?: string; what?: string; why?: string; risk?: string }>;
        };
        if (parsed.items !== undefined && !Array.isArray(parsed.items)) return raw;

        const lines: string[] = [];
        if (typeof parsed.headline === 'string' && parsed.headline) {
            lines.push(`**${parsed.headline}**`, '');
        }

        for (const item of (parsed.items ?? []).slice(0, 5)) {
            if (!item || typeof item !== 'object' || typeof item.file !== 'string' || !item.file) continue;
            lines.push(`### \`${item.file}\``);
            if (typeof item.what === 'string' && item.what) lines.push(item.what);
            if (typeof item.why === 'string' && item.why) lines.push(`*Why:* ${item.why}`);
            if (typeof item.risk === 'string' && item.risk) lines.push(`*Risk:* ${item.risk}`);
            lines.push('');
        }

        return lines.join('\n').trim() || raw;
    } catch {
        return raw;
    }
}

/** Pull the first JSON object out of a model response that may include fences. */
function extractJsonObject(text: string): string | null {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    if (fenced?.[1]) return fenced[1].trim();

    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return text.slice(start, end + 1);

    return null;
}
