import { describe, test, expect } from 'bun:test';
import { RateLimiter, ConcurrencyLimiter, SpendTracker, clientKey } from '../src/quota';
import { DEFAULT_CLIENT_IP_HEADERS } from '../src/config';

describe('RateLimiter', () => {
    test('allows requests up to the limit and then refuses', () => {
        const limiter = new RateLimiter({ limit: 3, windowMs: 1_000 });

        expect(limiter.check('ip').allowed).toBe(true);
        expect(limiter.check('ip').allowed).toBe(true);
        expect(limiter.check('ip').allowed).toBe(true);

        const refused = limiter.check('ip');
        expect(refused.allowed).toBe(false);
        expect(refused.remaining).toBe(0);
    });

    test('reports how long until the window resets', () => {
        let now = 0;
        const limiter = new RateLimiter({ limit: 1, windowMs: 1_000, now: () => now });

        limiter.check('ip');
        now = 400;
        expect(limiter.check('ip').resetMs).toBe(600);
    });

    test('the allowance returns after the window', () => {
        let now = 0;
        const limiter = new RateLimiter({ limit: 1, windowMs: 1_000, now: () => now });

        expect(limiter.check('ip').allowed).toBe(true);
        expect(limiter.check('ip').allowed).toBe(false);

        now = 1_001;
        expect(limiter.check('ip').allowed).toBe(true);
    });

    test('clients are metered independently', () => {
        const limiter = new RateLimiter({ limit: 1, windowMs: 1_000 });
        expect(limiter.check('a').allowed).toBe(true);
        expect(limiter.check('b').allowed).toBe(true);
        expect(limiter.check('a').allowed).toBe(false);
    });

    test('peek reports the allowance without consuming it', () => {
        const limiter = new RateLimiter({ limit: 2, windowMs: 1_000 });
        expect(limiter.peek('ip').remaining).toBe(2);
        expect(limiter.peek('ip').remaining).toBe(2);
        limiter.check('ip');
        expect(limiter.peek('ip').remaining).toBe(1);
    });

    // Work rejected downstream should not cost the caller their allowance.
    test('refund returns one unit', () => {
        const limiter = new RateLimiter({ limit: 1, windowMs: 1_000 });
        expect(limiter.check('ip').allowed).toBe(true);
        expect(limiter.check('ip').allowed).toBe(false);

        limiter.refund('ip');
        expect(limiter.check('ip').allowed).toBe(true);
    });

    // A spray of unique keys must not grow memory without bound.
    test('tracked keys stay bounded', () => {
        const limiter = new RateLimiter({ limit: 5, windowMs: 60_000, maxKeys: 10 });
        for (let index = 0; index < 500; index++) limiter.check(`ip-${index}`);
        expect(limiter.check('ip-499').remaining).toBeLessThanOrEqual(5);
    });
});

describe('ConcurrencyLimiter', () => {
    test('enforces the per-key limit', () => {
        const limiter = new ConcurrencyLimiter(10, 2);

        expect(limiter.tryAcquire('a')).not.toBeNull();
        expect(limiter.tryAcquire('a')).not.toBeNull();
        expect(limiter.tryAcquire('a')).toBeNull();
        expect(limiter.tryAcquire('b')).not.toBeNull();
    });

    test('enforces the global limit across keys', () => {
        const limiter = new ConcurrencyLimiter(2, 5);

        expect(limiter.tryAcquire('a')).not.toBeNull();
        expect(limiter.tryAcquire('b')).not.toBeNull();
        expect(limiter.tryAcquire('c')).toBeNull();
    });

    test('releasing frees the slot', () => {
        const limiter = new ConcurrencyLimiter(1, 1);
        const slot = limiter.tryAcquire('a')!;
        expect(limiter.tryAcquire('a')).toBeNull();

        slot.release();
        expect(limiter.inFlight).toBe(0);
        expect(limiter.tryAcquire('a')).not.toBeNull();
    });

    // A double release would corrupt the counters and silently raise the limit.
    test('a repeated release is ignored', () => {
        const limiter = new ConcurrencyLimiter(1, 1);
        const slot = limiter.tryAcquire('a')!;

        slot.release();
        slot.release();
        slot.release();

        expect(limiter.inFlight).toBe(0);
        expect(limiter.tryAcquire('a')).not.toBeNull();
        expect(limiter.tryAcquire('a')).toBeNull();
    });
});

describe('SpendTracker', () => {
    test('admits spending below the cap', () => {
        const tracker = new SpendTracker({ capUsd: 1 });
        expect(tracker.canSpend()).toBe(true);
        tracker.record(0.5);
        expect(tracker.canSpend()).toBe(true);
    });

    test('refuses once the cap is reached', () => {
        const tracker = new SpendTracker({ capUsd: 1 });
        tracker.record(1.2);
        expect(tracker.canSpend()).toBe(false);
        expect(tracker.snapshot().remainingUsd).toBe(0);
    });

    test('a zero cap refuses immediately', () => {
        const tracker = new SpendTracker({ capUsd: 0 });
        expect(tracker.canSpend()).toBe(false);
    });

    test('the window rolls over and resets spend', () => {
        let now = 0;
        const tracker = new SpendTracker({ capUsd: 1, windowMs: 1_000, now: () => now });

        tracker.record(2);
        expect(tracker.canSpend()).toBe(false);

        now = 1_001;
        expect(tracker.canSpend()).toBe(true);
        expect(tracker.snapshot().spentUsd).toBe(0);
    });

    test('ignores non-finite and negative amounts', () => {
        const tracker = new SpendTracker({ capUsd: 1 });
        tracker.record(Number.NaN);
        tracker.record(-5);
        tracker.record(Number.POSITIVE_INFINITY);
        expect(tracker.snapshot().spentUsd).toBe(0);
    });
});

describe('client identity', () => {
    const headers = (entries: Record<string, string>) => new Headers(entries);

    const trusted = {
        trustProxy: true,
        clientIpHeaders: DEFAULT_CLIENT_IP_HEADERS,
        trustedProxyHops: 1,
    };
    const untrusted = { trustProxy: false };

    // Without a trusted proxy, a client could set this header and mint unlimited
    // identities, defeating every per-IP limit at once.
    test('forwarded headers are ignored when the proxy is not trusted', () => {
        expect(clientKey(headers({ 'x-forwarded-for': '1.2.3.4' }), '10.0.0.1', untrusted)).toBe('10.0.0.1');
        expect(clientKey(headers({ 'fly-client-ip': '1.2.3.4' }), '10.0.0.1', untrusted)).toBe('10.0.0.1');
    });

    test('a single trusted proxy yields the address it observed', () => {
        const key = clientKey(headers({ 'x-forwarded-for': '1.2.3.4' }), '10.0.0.1', trusted);
        expect(key).toBe('1.2.3.4');
    });

    // The whole point of counting from the right: a proxy that preserves the
    // inbound header leaves the client's own value on the left, so reading the
    // left-most entry would let a rotating forgery bypass every limit.
    test('a forged inbound forwarded entry is not used as the identity', () => {
        const key = clientKey(
            headers({ 'x-forwarded-for': '9.9.9.9, 1.2.3.4' }),
            '10.0.0.1',
            trusted,
        );
        expect(key).toBe('1.2.3.4');
    });

    test('reads the chain hop-count entries from the right', () => {
        const key = clientKey(
            headers({ 'x-forwarded-for': '9.9.9.9, 1.2.3.4, 10.0.0.9' }),
            '10.0.0.1',
            { ...trusted, trustedProxyHops: 2 },
        );
        expect(key).toBe('1.2.3.4');
    });

    // A chain shorter than the configured hop count means the request did not
    // traverse the expected proxies, so no entry in it is trustworthy.
    test('falls back to the socket address when the chain is shorter than expected', () => {
        const key = clientKey(headers({ 'x-forwarded-for': '9.9.9.9' }), '10.0.0.1', {
            ...trusted,
            trustedProxyHops: 3,
        });
        expect(key).toBe('10.0.0.1');
    });

    test('prefers a verified platform header over the forwarded chain', () => {
        const key = clientKey(
            headers({ 'fly-client-ip': '5.6.7.8', 'x-forwarded-for': '9.9.9.9, 1.2.3.4' }),
            '10.0.0.1',
            trusted,
        );
        expect(key).toBe('5.6.7.8');
    });

    // A platform header holds exactly one verified address. A list means
    // something appended to it, so it is no longer that guarantee.
    test('ignores a platform header carrying a list', () => {
        const key = clientKey(
            headers({ 'fly-client-ip': '9.9.9.9, 5.6.7.8', 'x-forwarded-for': '1.2.3.4' }),
            '10.0.0.1',
            trusted,
        );
        expect(key).toBe('1.2.3.4');
    });

    test('only consults the platform headers the operator configured', () => {
        const key = clientKey(headers({ 'x-real-ip': '5.6.7.9' }), '10.0.0.1', trusted);
        expect(key).toBe('10.0.0.1');

        const configured = clientKey(headers({ 'x-real-ip': '5.6.7.9' }), '10.0.0.1', {
            ...trusted,
            clientIpHeaders: ['x-real-ip'],
        });
        expect(configured).toBe('5.6.7.9');
    });

    test('falls back to the socket address when no headers are present', () => {
        expect(clientKey(headers({}), '10.0.0.1', trusted)).toBe('10.0.0.1');
        expect(clientKey(headers({}), undefined, trusted)).toBe('unknown');
    });

    // The same client must produce the same key regardless of address notation,
    // or a limit can be bypassed by switching representation.
    test('normalizes address notation', () => {
        expect(clientKey(headers({ 'x-forwarded-for': '1.2.3.4:5678' }), undefined, trusted)).toBe('1.2.3.4');
        expect(clientKey(headers({ 'x-forwarded-for': '[2001:db8::1]' }), undefined, trusted)).toBe('2001:db8::1');
        expect(clientKey(headers({ 'x-forwarded-for': '::ffff:1.2.3.4' }), undefined, trusted)).toBe('1.2.3.4');
        expect(clientKey(headers({ 'x-forwarded-for': '2001:DB8::1' }), undefined, trusted)).toBe('2001:db8::1');
    });
});
