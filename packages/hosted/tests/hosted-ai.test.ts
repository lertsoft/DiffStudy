import { describe, test, expect } from 'bun:test';
import {
    AiService,
    selectDiffForModel,
    estimateCostUsd,
    estimateTokens,
    formatHighlightsAnswer,
} from '../src/ai';
import { MemoryCache } from '../src/cache';
import { DEFAULT_CACHE_TTLS, DEFAULT_CLIENT_IP_HEADERS, DEFAULT_LIMITS, type HostedConfig, type HostedLimits } from '../src/config';
import { HostedError } from '../src/errors';
import { Metrics, createLogger } from '../src/telemetry';
import type { ParsedDiff } from '@diffstudy/shared/git/parser';
import type { ChatMessage, LLMResponse } from '@diffstudy/shared/llm/client';

function makeFile(name: string, lineCount: number, lineLength = 20): ParsedDiff {
    const lines = Array.from({ length: lineCount }, (_, index) => ({
        type: 'add' as const,
        content: `${'x'.repeat(lineLength)}${index}`,
        newLineNumber: index + 1,
    }));

    return {
        oldFile: name,
        newFile: name,
        hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: lineCount, header: '@@ -0,0 +1 @@', lines }],
        isBinary: false,
        isNew: true,
        isDeleted: false,
        isRenamed: false,
        additions: lineCount,
        deletions: 0,
    };
}

function makeConfig(limits: Partial<HostedLimits> = {}, aiEnabled = true): HostedConfig {
    return {
        publicHost: 'test.local',
        publicScheme: 'http',
        port: 8080,
        bindHost: '127.0.0.1',
        isProduction: false,
        trustProxy: false,
        clientIpHeaders: DEFAULT_CLIENT_IP_HEADERS,
        trustedProxyHops: 1,
        limits: { ...DEFAULT_LIMITS, ...limits },
        cacheTtls: DEFAULT_CACHE_TTLS,
        metricsEnabled: false,
        logLevel: 'error',
        ...(aiEnabled
            ? {
                ai: {
                    provider: 'openai' as const,
                    model: 'gpt-4o-mini',
                    config: {
                        provider: 'openai' as const,
                        model: 'gpt-4o-mini',
                        apiKey: 'test',
                        useCLI: false,
                    },
                },
            }
            : { aiDisabledReason: 'no key' }),
    };
}

interface StubClient {
    chat: (messages: ChatMessage[], options?: { signal?: AbortSignal }) => Promise<LLMResponse>;
    calls: ChatMessage[][];
}

function stubClient(reply: Partial<LLMResponse> | (() => Promise<LLMResponse>)): StubClient {
    const calls: ChatMessage[][] = [];
    return {
        calls,
        chat: async (messages) => {
            calls.push(messages);
            if (typeof reply === 'function') return reply();
            return { content: 'answer', ...reply };
        },
    };
}

function makeService(
    client: StubClient,
    limits: Partial<HostedLimits> = {},
    cache = new MemoryCache(),
    aiEnabled = true,
) {
    const config = makeConfig(limits, aiEnabled);
    return new AiService({
        config,
        cache,
        logger: createLogger({ level: 'error', write: () => {} }),
        metrics: new Metrics(),
        createClient: () => client,
    });
}

describe('diff budgeting', () => {
    test('a small diff is sent whole', () => {
        const files = [makeFile('a.ts', 10), makeFile('b.ts', 10)];
        const budget = selectDiffForModel(files, 1_000_000);

        expect(budget.files).toHaveLength(2);
        expect(budget.omittedFiles).toBe(0);
        expect(budget.partialFiles).toBe(0);
    });

    test('files past the budget are dropped and counted', () => {
        const files = Array.from({ length: 20 }, (_, index) => makeFile(`f${index}.ts`, 50));
        const budget = selectDiffForModel(files, 4_000);

        expect(budget.files.length).toBeLessThan(files.length);
        expect(budget.omittedFiles + budget.files.length).toBe(files.length);
    });

    // One generated lockfile must not consume the whole context and push out
    // every file a reviewer actually cares about.
    test('no single file may claim more than a quarter of the budget', () => {
        const files = [makeFile('lock.json', 5_000), makeFile('src/real.ts', 5)];
        const budget = selectDiffForModel(files, 40_000);

        expect(budget.files.map((file) => file.newFile)).toContain('src/real.ts');
        expect(budget.partialFiles).toBe(1);
    });

    // A newly added large file is a single enormous hunk, so hunk-granularity
    // trimming alone would drop it entirely and say nothing about it.
    test('an oversized single-hunk file is cut down rather than dropped', () => {
        const budget = selectDiffForModel([makeFile('new-file.ts', 5_000)], 8_000);

        expect(budget.files).toHaveLength(1);
        expect(budget.partialFiles).toBe(1);
        expect(budget.omittedFiles).toBe(0);
        expect(budget.files[0].hunks[0].lines.length).toBeGreaterThan(0);
        expect(budget.files[0].hunks[0].lines.length).toBeLessThan(5_000);
    });

    test('a partially included file keeps whole hunks only', () => {
        const file = makeFile('a.ts', 200);
        file.hunks = [
            { ...file.hunks[0], lines: file.hunks[0].lines.slice(0, 100) },
            { ...file.hunks[0], lines: file.hunks[0].lines.slice(100) },
        ];

        const budget = selectDiffForModel([file], 3_000);
        for (const hunk of budget.files[0]?.hunks ?? []) {
            expect(hunk.lines.length).toBeGreaterThan(0);
        }
    });

    test('a zero budget selects nothing', () => {
        expect(selectDiffForModel([makeFile('a.ts', 5)], 0)).toMatchObject({ omittedFiles: 1 });
    });

    test('honours an explicit file order', () => {
        const lock = makeFile('package-lock.json', 50);
        const source = makeFile('src/main.ts', 50);
        const files = [lock, source];

        const defaultBudget = selectDiffForModel(files, 4_000);
        const orderedBudget = selectDiffForModel(files, 4_000, { order: [1, 0] });

        expect(defaultBudget.files[0].newFile).toBe('package-lock.json');
        expect(orderedBudget.files[0].newFile).toBe('src/main.ts');
    });

    test('without order, behaviour is unchanged', () => {
        const files = [makeFile('a.ts', 10), makeFile('b.ts', 10)];
        const withEmpty = selectDiffForModel(files, 1_000_000, { order: [] });
        const without = selectDiffForModel(files, 1_000_000);

        expect(withEmpty.files.map((f) => f.newFile)).toEqual(without.files.map((f) => f.newFile));
    });

    test('counts UTF-8 bytes rather than UTF-16 characters', () => {
        const file = makeFile('unicode.ts', 100, 0);
        for (const line of file.hunks[0].lines) line.content = '😀'.repeat(50);

        const budget = selectDiffForModel([file], 1_000);
        expect(budget.bytes).toBeLessThanOrEqual(1_000);
        expect(budget.partialFiles).toBe(1);
        expect(budget.files[0].hunks[0].lines.length).toBeLessThan(10);
    });

    test('an empty diff selects nothing', () => {
        expect(selectDiffForModel([], 1_000)).toEqual({
            files: [],
            omittedFiles: 0,
            partialFiles: 0,
            bytes: 0,
        });
    });
});

describe('cost estimation', () => {
    test('uses the price table for a known model', () => {
        const cost = estimateCostUsd('gpt-4o-mini', 'openai', 1_000_000, 0);
        expect(cost).toBeCloseTo(0.15, 5);
    });

    test('output tokens cost more than input tokens', () => {
        const input = estimateCostUsd('gpt-4o-mini', 'openai', 100_000, 0);
        const output = estimateCostUsd('gpt-4o-mini', 'openai', 0, 100_000);
        expect(output).toBeGreaterThan(input);
    });

    // A model missing from the table must not read as free, or a typo in
    // configuration would silently disable the spend cap.
    test('an unknown model falls back to a pessimistic rate', () => {
        expect(estimateCostUsd('some-new-model', 'openai', 1_000_000, 0)).toBeGreaterThan(0);
    });

    test('self-hosted inference is free', () => {
        expect(estimateCostUsd('llama3.2', 'ollama', 1_000_000, 1_000_000)).toBe(0);
        expect(estimateCostUsd('local-model', 'lmstudio', 1_000_000, 1_000_000)).toBe(0);
    });

    test('token estimation scales with length', () => {
        expect(estimateTokens('')).toBe(0);
        expect(estimateTokens('x'.repeat(400))).toBe(100);
    });
});

describe('AiService', () => {
    const baseRequest = {
        action: 'explain' as const,
        diffs: [makeFile('a.ts', 5)],
        contentKey: 'repo:commit:abc',
        clientKey: '1.2.3.4',
    };

    test('returns the model answer', async () => {
        const client = stubClient({ content: '## Summary\nIt changed.' });
        const result = await makeService(client).run(baseRequest);

        expect(result.answer).toBe('## Summary\nIt changed.');
        expect(result.cached).toBe(false);
        expect(result.model).toBe('gpt-4o-mini');
    });

    test('pins the server model regardless of the request', async () => {
        const client = stubClient({ content: 'ok' });
        const result = await makeService(client).run({ ...baseRequest, model: 'gpt-4o' } as never);
        expect(result.model).toBe('gpt-4o-mini');
    });

    test('sends the system prompt ahead of the user prompt', async () => {
        const client = stubClient({ content: 'ok' });
        await makeService(client).run(baseRequest);

        expect(client.calls[0][0].role).toBe('system');
        expect(client.calls[0][1].role).toBe('user');
    });

    test('an identical request is served from cache without calling the model', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client);

        await service.run(baseRequest);
        const second = await service.run(baseRequest);

        expect(client.calls).toHaveLength(1);
        expect(second.cached).toBe(true);
    });

    test('concurrent identical requests share one model call', async () => {
        let resolveModel!: (value: LLMResponse) => void;
        const pending = new Promise<LLMResponse>((resolve) => { resolveModel = resolve; });
        const client = stubClient(() => pending);
        const service = makeService(client);

        const first = service.run(baseRequest);
        const second = service.run(baseRequest);
        await Promise.resolve();
        await Promise.resolve();
        resolveModel({ content: 'shared answer' });

        const [firstResult, secondResult] = await Promise.all([first, second]);
        expect(client.calls).toHaveLength(1);
        expect(firstResult.answer).toBe('shared answer');
        expect(secondResult).toMatchObject({ answer: 'shared answer', cached: true });
    });

    // A cached answer must be bound to the content it described.
    test('different content is not served from another entry', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client);

        await service.run(baseRequest);
        await service.run({ ...baseRequest, contentKey: 'repo:commit:def' });

        expect(client.calls).toHaveLength(2);
    });

    test('a different action is not served from another entry', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client);

        await service.run(baseRequest);
        await service.run({ ...baseRequest, action: 'review' });

        expect(client.calls).toHaveLength(2);
    });

    test('a cached answer does not consume the daily quota', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, { aiRequestsPerDayPerIp: 1 });

        await service.run(baseRequest);
        const cached = await service.run(baseRequest);

        expect(cached.cached).toBe(true);
        expect(service.quotaFor('1.2.3.4').remaining).toBe(0);
    });

    test('enforces the per-client daily quota', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, { aiRequestsPerDayPerIp: 2 });

        await service.run({ ...baseRequest, contentKey: 'a' });
        await service.run({ ...baseRequest, contentKey: 'b' });

        await expect(service.run({ ...baseRequest, contentKey: 'c' }))
            .rejects.toMatchObject({ code: 'quota_exceeded' });
    });

    test('quotas are per client', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, { aiRequestsPerDayPerIp: 1 });

        await service.run({ ...baseRequest, contentKey: 'a' });
        await expect(service.run({ ...baseRequest, contentKey: 'b' })).rejects.toBeInstanceOf(HostedError);
        await expect(service.run({ ...baseRequest, contentKey: 'c', clientKey: '5.6.7.8' })).resolves.toBeTruthy();
    });

    // The spend cap is checked before admission, so an exhausted budget cannot
    // be overshot by a queue of already-accepted requests.
    test('refuses once the daily spend cap is reached', async () => {
        const client = stubClient({
            content: 'ok',
            usage: { inputTokens: 10_000_000, outputTokens: 10_000_000 },
        });
        const service = makeService(client, { dailyAiSpendUsd: 0.5 });

        await service.run({ ...baseRequest, contentKey: 'a' });

        await expect(service.run({ ...baseRequest, contentKey: 'b' }))
            .rejects.toMatchObject({ code: 'budget_exhausted' });
    });

    test('a zero spend cap refuses every call', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, { dailyAiSpendUsd: 0 });

        await expect(service.run(baseRequest)).rejects.toMatchObject({ code: 'budget_exhausted' });
        expect(client.calls).toHaveLength(0);
    });

    test('a refused request does not consume the daily quota', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, { dailyAiSpendUsd: 0, aiRequestsPerDayPerIp: 3 });

        await expect(service.run(baseRequest)).rejects.toBeInstanceOf(HostedError);
        expect(service.quotaFor('1.2.3.4').remaining).toBe(3);
    });

    /**
     * A provider outage would otherwise spend a visitor's whole daily allowance on
     * requests that returned nothing, locking them out for a day over a fault on
     * the server side.
     */
    test('a failed provider call does not consume the daily quota', async () => {
        const client = stubClient(() => Promise.reject(new Error('provider down')));
        const service = makeService(client, { aiRequestsPerDayPerIp: 2 });

        await expect(service.run(baseRequest)).rejects.toMatchObject({ code: 'ai_failed' });
        expect(service.quotaFor('1.2.3.4').remaining).toBe(2);
    });

    test('a timed-out provider call does not consume the daily quota', async () => {
        const client = stubClient(() => new Promise<LLMResponse>(() => {}));
        const service = makeService(client, { aiRequestsPerDayPerIp: 2, llmTimeoutMs: 1_000 });

        await expect(service.run(baseRequest)).rejects.toMatchObject({ code: 'timeout' });
        expect(service.quotaFor('1.2.3.4').remaining).toBe(2);
    });

    // The successful path must still charge, or the quota means nothing.
    test('a successful call does consume the daily quota', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, { aiRequestsPerDayPerIp: 2 });

        await service.run(baseRequest);
        expect(service.quotaFor('1.2.3.4').remaining).toBe(1);
    });

    test('rejects a request when no diff content is available', async () => {
        const client = stubClient({ content: 'ok' });
        await expect(makeService(client).run({ ...baseRequest, diffs: [] }))
            .rejects.toMatchObject({ code: 'invalid_request' });
    });

    test('an ask action requires a question', async () => {
        const client = stubClient({ content: 'ok' });
        await expect(makeService(client).run({ ...baseRequest, action: 'ask' }))
            .rejects.toMatchObject({ code: 'invalid_request' });
    });

    test('an over-long question is refused', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, { maxQuestionChars: 10 });

        await expect(service.run({ ...baseRequest, action: 'ask', question: 'x'.repeat(11) }))
            .rejects.toMatchObject({ code: 'payload_too_large' });
    });

    test('different questions get different answers rather than a shared cache entry', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client);

        await service.run({ ...baseRequest, action: 'ask', question: 'why?' });
        await service.run({ ...baseRequest, action: 'ask', question: 'how?' });

        expect(client.calls).toHaveLength(2);
    });

    test('an empty model response is refused instead of cached', async () => {
        const client = stubClient({ content: '   ' });
        const service = makeService(client);

        await expect(service.run(baseRequest)).rejects.toMatchObject({ code: 'ai_failed' });
        await expect(service.run(baseRequest)).rejects.toBeInstanceOf(HostedError);
    });

    // Provider errors routinely quote the prompt or the credential that failed.
    test('provider error text is not forwarded to the caller', async () => {
        const client = stubClient(() => Promise.reject(new Error('401 invalid api key sk-secret123')));
        const service = makeService(client);

        try {
            await service.run(baseRequest);
            throw new Error('expected a rejection');
        } catch (error) {
            const hosted = error as HostedError;
            expect(hosted.code).toBe('ai_failed');
            expect(hosted.publicMessage).not.toContain('sk-secret123');
        }
    });

    // A model failure once reported "GitHub could not be reached", which sends the
    // visitor to check a status page that has nothing to do with the outage.
    test('a model failure is not reported as a GitHub outage', async () => {
        const client = stubClient(() => Promise.reject(new Error('model overloaded')));
        const service = makeService(client);

        try {
            await service.run(baseRequest);
            throw new Error('expected a rejection');
        } catch (error) {
            const hosted = error as HostedError;
            expect(hosted.code).not.toBe('upstream_unavailable');
            expect(hosted.publicMessage).not.toContain('GitHub');
        }
    });

    test('a hung provider is cut off by the timeout', async () => {
        const client = stubClient(() => new Promise<LLMResponse>(() => {}));
        const service = makeService(client, { llmTimeoutMs: 1_000 });

        await expect(service.run(baseRequest)).rejects.toMatchObject({ code: 'timeout' });
    });

    test('the abort signal reaches the provider so the request is really cancelled', async () => {
        let observed: AbortSignal | undefined;
        const client: StubClient = {
            calls: [],
            chat: async (_messages, options) => {
                observed = options?.signal;
                return { content: 'ok' };
            },
        };

        await makeService(client).run(baseRequest);
        expect(observed).toBeInstanceOf(AbortSignal);
    });

    test('a released concurrency slot is reusable after a failure', async () => {
        let attempt = 0;
        const client: StubClient = {
            calls: [],
            chat: async () => {
                attempt++;
                if (attempt === 1) throw new Error('transient');
                return { content: 'ok' };
            },
        };
        const service = makeService(client, { aiConcurrencyGlobal: 1, aiConcurrencyPerIp: 1 });

        await expect(service.run({ ...baseRequest, contentKey: 'a' })).rejects.toBeInstanceOf(HostedError);
        await expect(service.run({ ...baseRequest, contentKey: 'b' })).resolves.toMatchObject({ answer: 'ok' });
    });

    test('reports when the diff was trimmed for the model', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, { maxModelInputBytes: 2_000 });

        const result = await service.run({
            ...baseRequest,
            diffs: Array.from({ length: 30 }, (_, index) => makeFile(`f${index}.ts`, 40)),
        });

        expect(result.budget.truncated).toBe(true);
        expect(result.budget.omittedFiles + result.budget.includedFiles).toBeGreaterThan(0);
    });

    test('formats and caches highlights using the ranked file order', async () => {
        const client = stubClient({
            content: JSON.stringify({
                headline: 'Source behavior changed',
                items: [{ file: 'src/main.ts', what: 'Adds behavior', why: 'User impact', risk: 'low' }],
            }),
        });
        const service = makeService(client, { aiRequestsPerDayPerIp: 1 });
        const request = {
            ...baseRequest,
            action: 'highlights' as const,
            diffs: [makeFile('package-lock.json', 5), makeFile('src/main.ts', 5)],
            fileOrder: [1, 0],
        };

        const first = await service.run(request);
        const second = await service.run(request);
        const prompt = client.calls[0][1].content;

        expect(first.answer).toContain('**Source behavior changed**');
        expect(first.answer).toContain('### `src/main.ts`');
        expect(prompt.indexOf('src/main.ts')).toBeLessThan(prompt.indexOf('package-lock.json'));
        expect(second.cached).toBe(true);
        expect(client.calls).toHaveLength(1);
        expect(service.quotaFor(baseRequest.clientKey).remaining).toBe(0);
    });

    test('is disabled when no provider is configured', async () => {
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, {}, new MemoryCache(), false);

        expect(service.enabled).toBe(false);
        await expect(service.run(baseRequest)).rejects.toMatchObject({ code: 'ai_unavailable' });
    });
});

/**
 * A visitor who closes the tab should stop costing tokens. But identical
 * requests share one model call, so cancellation has to be counted: aborting on
 * the first disconnect would fail everyone else waiting on the same answer.
 */
describe('client disconnect', () => {
    const baseRequest = {
        action: 'explain' as const,
        diffs: [makeFile('a.ts', 5)],
        contentKey: 'repo:commit:abc',
        clientKey: '1.2.3.4',
    };

    /**
     * Attach a handler immediately so a rejection that lands while the test is
     * still arranging aborts is not reported as unhandled.
     */
    function settled(promise: Promise<unknown>): Promise<unknown> {
        return promise.then((value) => value, (error: unknown) => error);
    }

    /** A client that reports when the model call starts and holds it open. */
    function hangingClient() {
        const signals: AbortSignal[] = [];
        const calls: ChatMessage[][] = [];
        let announce!: () => void;
        const started = new Promise<void>((resolve) => { announce = resolve; });
        let settle!: (value: LLMResponse) => void;
        const pending = new Promise<LLMResponse>((resolve) => { settle = resolve; });

        const client: StubClient = {
            calls,
            chat: (messages, options) => {
                calls.push(messages);
                if (options?.signal) signals.push(options.signal);
                announce();
                return pending;
            },
        };

        return { client, signals, started, resolve: (content: string) => settle({ content }) };
    }

    test('a request that is already gone never reaches the model', async () => {
        const controller = new AbortController();
        controller.abort();
        const client = stubClient({ content: 'ok' });
        const service = makeService(client, { aiRequestsPerDayPerIp: 3 });

        await expect(service.run({ ...baseRequest, signal: controller.signal }))
            .rejects.toMatchObject({ code: 'timeout' });

        expect(client.calls).toHaveLength(0);
        expect(service.quotaFor(baseRequest.clientKey).remaining).toBe(3);
    });

    test('disconnecting mid-call aborts the provider request', async () => {
        const { client, signals, started } = hangingClient();
        const service = makeService(client, { llmTimeoutMs: 60_000 });
        const controller = new AbortController();

        const outcome = settled(service.run({ ...baseRequest, signal: controller.signal }));
        await started;
        expect(signals[0].aborted).toBe(false);

        controller.abort();
        expect(signals[0].aborted).toBe(true);
        expect(await outcome).toMatchObject({ code: 'timeout' });
    });

    test('an abandoned call does not consume the daily quota', async () => {
        const { client, started } = hangingClient();
        const service = makeService(client, { aiRequestsPerDayPerIp: 4, llmTimeoutMs: 60_000 });
        const controller = new AbortController();

        const outcome = settled(service.run({ ...baseRequest, signal: controller.signal }));
        await started;
        controller.abort();
        expect(await outcome).toBeInstanceOf(HostedError);

        expect(service.quotaFor(baseRequest.clientKey).remaining).toBe(4);
    });

    test('one visitor leaving does not cancel the answer another is waiting for', async () => {
        const { client, signals, started, resolve } = hangingClient();
        const service = makeService(client, { llmTimeoutMs: 60_000 });
        const leaving = new AbortController();
        const staying = new AbortController();

        const first = settled(service.run({ ...baseRequest, signal: leaving.signal }));
        await started;
        const second = settled(service.run({ ...baseRequest, signal: staying.signal }));
        await Promise.resolve();

        leaving.abort();
        expect(signals[0].aborted).toBe(false);

        resolve('shared answer');
        expect(await second).toMatchObject({ answer: 'shared answer' });
        expect(await first).toMatchObject({ answer: 'shared answer' });
        expect(client.calls).toHaveLength(1);
    });

    test('the call is abandoned once every waiting visitor has gone', async () => {
        const { client, signals, started } = hangingClient();
        const service = makeService(client, { llmTimeoutMs: 60_000 });
        const first = new AbortController();
        const second = new AbortController();

        const firstOutcome = settled(service.run({ ...baseRequest, signal: first.signal }));
        await started;
        const secondOutcome = settled(service.run({ ...baseRequest, signal: second.signal }));
        await Promise.resolve();

        first.abort();
        expect(signals[0].aborted).toBe(false);
        second.abort();
        expect(signals[0].aborted).toBe(true);

        expect(await firstOutcome).toMatchObject({ code: 'timeout' });
        expect(await secondOutcome).toBeInstanceOf(HostedError);
    });

    /**
     * A request with no signal — an MCP call, or a client whose disconnect the
     * runtime does not surface — can never depart, so the call must run to
     * completion rather than being cancelled by the browser tab next to it.
     */
    test('a request without a signal keeps the shared call alive', async () => {
        const { client, signals, started, resolve } = hangingClient();
        const service = makeService(client, { llmTimeoutMs: 60_000 });
        const controller = new AbortController();

        const withSignal = settled(service.run({ ...baseRequest, signal: controller.signal }));
        await started;
        const withoutSignal = settled(service.run(baseRequest));
        await Promise.resolve();

        controller.abort();
        expect(signals[0].aborted).toBe(false);

        resolve('kept going');
        expect(await withoutSignal).toMatchObject({ answer: 'kept going' });
        expect(await withSignal).toMatchObject({ answer: 'kept going' });
    });

    test('a later request starts a fresh call after an abandoned one', async () => {
        const { client, started } = hangingClient();
        const service = makeService(client, { llmTimeoutMs: 60_000 });
        const controller = new AbortController();

        const abandoned = settled(service.run({ ...baseRequest, signal: controller.signal }));
        await started;
        controller.abort();
        expect(await abandoned).toBeInstanceOf(HostedError);

        const retryClient = stubClient({ content: 'second attempt' });
        // A new service shares nothing but the request shape; the point is that the
        // abandoned attempt left no cached answer behind to serve.
        await expect(makeService(retryClient).run(baseRequest))
            .resolves.toMatchObject({ answer: 'second attempt', cached: false });
        expect(client.calls).toHaveLength(1);
    });

    test('an initiator rejected by daily quota does not poison a concurrent caller for the same key', async () => {
        const client = stubClient({ content: 'fresh answer' });
        const service = makeService(client, { aiRequestsPerDayPerIp: 1 });

        // Exhaust client A's daily quota on a different content key first.
        await service.run({ ...baseRequest, contentKey: 'repo:commit:earlier', clientKey: 'client-a' });

        // Client A and Client B concurrently request the same uncached key.
        const [resA, resB] = await Promise.allSettled([
            service.run({ ...baseRequest, contentKey: 'repo:commit:shared', clientKey: 'client-a' }),
            service.run({ ...baseRequest, contentKey: 'repo:commit:shared', clientKey: 'client-b' }),
        ]);

        expect(resA.status).toBe('rejected');
        if (resA.status === 'rejected') {
            expect(resA.reason).toMatchObject({ code: 'quota_exceeded' });
        }
        expect(resB.status).toBe('fulfilled');
        if (resB.status === 'fulfilled') {
            expect(resB.value.answer).toBe('fresh answer');
        }
    });

    test('a caller aborted during cache lookup does not join an in-flight run', async () => {
        const controller = new AbortController();
        const slowCache = {
            get: async <T>() => {
                controller.abort();
                return undefined as T | undefined;
            },
            set: async () => {},
            delete: async () => {},
            clear: async () => {},
            stats: () => ({ entries: 0, hits: 0, misses: 1, evictions: 0, expirations: 0 }),
        };
        const client = stubClient({ content: 'never called' });
        const service = makeService(client, {}, slowCache);

        await expect(service.run({ ...baseRequest, signal: controller.signal }))
            .rejects.toMatchObject({ code: 'timeout' });
        expect(client.calls).toHaveLength(0);
    });
});

describe('formatHighlightsAnswer', () => {
    test('parses valid JSON into markdown', () => {
        const raw = JSON.stringify({
            headline: 'Fixes spawn uid validation',
            items: [{ file: 'src/spawn.ts', what: 'Reject NaN uid', why: 'Prevents root execution', risk: 'high' }],
        });

        const formatted = formatHighlightsAnswer(raw);
        expect(formatted).toContain('Fixes spawn uid validation');
        expect(formatted).toContain('src/spawn.ts');
        expect(formatted).toContain('Reject NaN uid');
    });

    test('extracts JSON from fenced code blocks', () => {
        const raw = 'Here is the analysis:\n```json\n{"headline":"Summary","items":[]}\n```';
        const formatted = formatHighlightsAnswer(raw);
        expect(formatted).toContain('Summary');
    });

    test('falls back to raw text when JSON is invalid', () => {
        const raw = 'Not valid JSON at all';
        expect(formatHighlightsAnswer(raw)).toBe(raw);
    });

    test('falls back when items does not match the expected array schema', () => {
        const raw = '{"headline":"Summary","items":{"file":"src/main.ts"}}';
        expect(formatHighlightsAnswer(raw)).toBe(raw);
    });

    test('renders at most five items even if the model exceeds the requested limit', () => {
        const raw = JSON.stringify({
            headline: 'Summary',
            items: Array.from({ length: 20 }, (_, index) => ({
                file: `src/${index}.ts`,
                what: 'Changed',
            })),
        });
        const formatted = formatHighlightsAnswer(raw);
        expect(formatted.match(/^### /gm)).toHaveLength(5);
        expect(formatted).not.toContain('src/5.ts');
    });
});
