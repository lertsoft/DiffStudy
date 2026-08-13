import { describe, test, expect } from 'bun:test';
import {
    createLogger,
    redactString,
    redactFields,
    normalizeRequestId,
    newRequestId,
    Metrics,
} from '../src/hosted/telemetry';
import { HostedError, toHostedError, errorMessage } from '../src/hosted/errors';

function captureLogger(level: 'debug' | 'info' | 'warn' | 'error' = 'debug') {
    const lines: string[] = [];
    const logger = createLogger({ level, write: (line) => lines.push(line) });
    return { logger, lines, parsed: () => lines.map((line) => JSON.parse(line)) };
}

describe('log redaction', () => {
    // A credential reaching log storage is a credential that has to be rotated,
    // so redaction happens at write time rather than at each call site.
    test('token-shaped values are removed wherever they appear', () => {
        const samples = [
            'ghp_abcdefghijklmnopqrstuvwxyz012345',
            'github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuv',
            'sk-abcdefghijklmnopqrstuvwxyz',
            'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
            'AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456',
            'Bearer abc.def.ghijklmnop',
        ];

        for (const sample of samples) {
            const output = redactString(`request failed with ${sample} attached`);
            expect(output).not.toContain(sample);
            expect(output).toContain('[redacted]');
        }
    });

    test('sensitive field names are replaced regardless of value', () => {
        const output = redactFields({
            githubToken: 'plain-value',
            authorization: 'Basic abc',
            cookie: 'session=1',
            apiKey: 'x',
            api_key: 'x',
            password: 'hunter2',
            sessionId: 'abc',
            path: '/owner/repo',
        });

        expect(output.githubToken).toBe('[redacted]');
        expect(output.authorization).toBe('[redacted]');
        expect(output.cookie).toBe('[redacted]');
        expect(output.apiKey).toBe('[redacted]');
        expect(output.api_key).toBe('[redacted]');
        expect(output.password).toBe('[redacted]');
        expect(output.sessionId).toBe('[redacted]');
        expect(output.path).toBe('/owner/repo');
    });

    test('nested objects and arrays are redacted', () => {
        const output = redactFields({
            upstream: { headers: { authorization: 'Bearer secret' } },
            samples: ['sk-abcdefghijklmnopqrstuvwxyz'],
        }) as any;

        expect(output.upstream.headers.authorization).toBe('[redacted]');
        expect(output.samples[0]).toBe('[redacted]');
    });

    test('deeply nested structures do not recurse without bound', () => {
        let nested: Record<string, unknown> = { value: 'leaf' };
        for (let depth = 0; depth < 50; depth++) nested = { child: nested };
        expect(() => redactFields(nested)).not.toThrow();
    });

    test('errors are reduced to a redacted message', () => {
        const output = redactFields({ cause: new Error('failed with sk-abcdefghijklmnopqrstuvwxyz') });
        expect(String(output.cause)).not.toContain('sk-abc');
    });
});

describe('structured logging', () => {
    test('writes one JSON object per line', () => {
        const { logger, parsed } = captureLogger();
        logger.info('http_request', { status: 200 });

        const [record] = parsed();
        expect(record).toMatchObject({ level: 'info', event: 'http_request', status: 200 });
        expect(typeof record.time).toBe('string');
    });

    test('respects the configured level', () => {
        const { logger, lines } = captureLogger('warn');
        logger.debug('ignored');
        logger.info('ignored');
        logger.warn('kept');
        logger.error('kept');

        expect(lines).toHaveLength(2);
    });

    test('child loggers inherit and merge base fields', () => {
        const { logger, parsed } = captureLogger();
        logger.child({ requestId: 'abc' }).info('event', { extra: 1 });

        expect(parsed()[0]).toMatchObject({ requestId: 'abc', extra: 1 });
    });

    // A circular field must not take down the request that logged it.
    test('an unserializable field does not throw', () => {
        const { logger, parsed } = captureLogger();
        const circular: any = {};
        circular.self = circular;

        expect(() => logger.info('event', { circular })).not.toThrow();
        expect(parsed()[0].event).toBeTruthy();
    });
});

describe('request ids', () => {
    test('generated ids are unique and well-formed', () => {
        const ids = new Set(Array.from({ length: 100 }, () => newRequestId()));
        expect(ids.size).toBe(100);
        for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    });

    test('a plausible inbound id is preserved', () => {
        expect(normalizeRequestId('abcdefgh')).toBe('abcdefgh');
        expect(normalizeRequestId('trace-id_123')).toBe('trace-id_123');
    });

    test('an implausible inbound id is replaced', () => {
        for (const forged of [undefined, null, '', 'short', 'has space', 'a'.repeat(65), '{"level":"error"}']) {
            const id = normalizeRequestId(forged);
            expect(id).not.toBe(forged);
            expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
        }
    });
});

describe('metrics', () => {
    test('counts and gauges', () => {
        const metrics = new Metrics();
        metrics.increment('requests');
        metrics.increment('requests', 4);
        metrics.gauge('rate_limit_remaining', 4321);

        const snapshot = metrics.snapshot();
        expect(snapshot.counters.requests).toBe(5);
        expect(snapshot.gauges.rate_limit_remaining).toBe(4321);
    });

    test('summarizes durations as percentiles', () => {
        const metrics = new Metrics();
        for (let value = 1; value <= 100; value++) metrics.observe('latency', value);

        const { latency } = metrics.snapshot().durations;
        expect(latency.count).toBe(100);
        expect(latency.p50Ms).toBe(50);
        expect(latency.p95Ms).toBe(95);
        expect(latency.maxMs).toBe(100);
    });

    // Memory has to stay flat under sustained traffic, so the reservoir is bounded.
    test('duration samples are bounded', () => {
        const metrics = new Metrics(10);
        for (let value = 0; value < 1_000; value++) metrics.observe('latency', value);

        expect(metrics.snapshot().durations.latency.count).toBe(10);
    });

    test('an empty histogram reports zeros', () => {
        expect(new Metrics().snapshot().durations).toEqual({});
    });
});

describe('opaque error model', () => {
    test('each code carries a fixed status and safe message', () => {
        expect(new HostedError('not_found').status).toBe(404);
        expect(new HostedError('quota_exceeded').status).toBe(429);
        expect(new HostedError('timeout').status).toBe(504);
        expect(new HostedError('internal').publicMessage).toBe(errorMessage('internal'));
    });

    // The whole point of the model: detail goes to logs, never to the client.
    test('log detail is kept off the response body', () => {
        const error = new HostedError('not_found', { logDetail: '404 from /repos/private/thing' });
        const body = JSON.stringify(error.toBody('req-1'));

        expect(error.message).toContain('/repos/private/thing');
        expect(body).not.toContain('/repos/private/thing');
        expect(JSON.parse(body).error).toMatchObject({ code: 'not_found', requestId: 'req-1' });
    });

    test('an arbitrary thrown value collapses to internal', () => {
        const hosted = toHostedError(new Error('provider said sk-secret'));
        expect(hosted.code).toBe('internal');
        expect(hosted.publicMessage).not.toContain('sk-secret');
    });

    test('an abort is recognized as a timeout', () => {
        const abort = new Error('aborted');
        abort.name = 'AbortError';
        expect(toHostedError(abort).code).toBe('timeout');
    });

    test('an existing hosted error passes through unchanged', () => {
        const original = new HostedError('busy');
        expect(toHostedError(original)).toBe(original);
    });

    test('non-error values are handled', () => {
        expect(toHostedError('a string').code).toBe('internal');
        expect(toHostedError(undefined).code).toBe('internal');
    });
});
