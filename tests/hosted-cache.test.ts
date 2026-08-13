import { describe, test, expect } from 'bun:test';
import {
    MemoryCache,
    diffCacheKey,
    aiCacheKey,
    listingCacheKey,
    etagCacheKey,
    PUBLIC_SCOPE,
} from '../src/hosted/cache';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

describe('MemoryCache', () => {
    test('stores and returns values', async () => {
        const cache = new MemoryCache();
        await cache.set('k', { value: 1 }, 1000);
        expect(await cache.get('k')).toEqual({ value: 1 });
    });

    test('expires entries once the TTL passes', async () => {
        let now = 1_000;
        const cache = new MemoryCache({ now: () => now });

        await cache.set('k', 'v', 100);
        now = 1_050;
        expect(await cache.get('k')).toBe('v');

        now = 1_101;
        expect(await cache.get('k')).toBeUndefined();
        expect(cache.stats().expirations).toBe(1);
    });

    test('a zero or negative TTL stores nothing', async () => {
        const cache = new MemoryCache();
        await cache.set('k', 'v', 0);
        expect(await cache.get('k')).toBeUndefined();
    });

    test('evicts the least recently used entry past the entry limit', async () => {
        const cache = new MemoryCache({ maxEntries: 3 });
        for (const key of ['a', 'b', 'c']) await cache.set(key, key, 10_000);

        // Touching `a` makes `b` the oldest.
        await cache.get('a');
        await cache.set('d', 'd', 10_000);

        expect(await cache.get('b')).toBeUndefined();
        expect(await cache.get('a')).toBe('a');
        expect(cache.stats().evictions).toBeGreaterThan(0);
    });

    test('a single oversized entry is skipped rather than evicting everything', async () => {
        const cache = new MemoryCache({ maxBytes: 1_000 });
        await cache.set('small', 'x', 10_000);
        await cache.set('huge', 'x'.repeat(10_000), 10_000);

        expect(await cache.get('huge')).toBeUndefined();
        expect(await cache.get('small')).toBe('x');
    });

    test('overwriting a key does not double-count its size', async () => {
        const cache = new MemoryCache({ maxEntries: 2, maxBytes: 10_000 });
        await cache.set('k', 'a'.repeat(100), 10_000);
        await cache.set('k', 'b'.repeat(100), 10_000);
        await cache.set('other', 'c', 10_000);

        expect(await cache.get('k')).toBe('b'.repeat(100));
        expect(await cache.get('other')).toBe('c');
        expect(cache.stats().entries).toBe(2);
    });

    test('tracks hits and misses', async () => {
        const cache = new MemoryCache();
        await cache.set('k', 'v', 1_000);
        await cache.get('k');
        await cache.get('missing');
        expect(cache.stats()).toMatchObject({ hits: 1, misses: 1 });
    });
});

describe('diff cache identity', () => {
    const base = { repoId: 1, kind: 'commit' as const, baseSha: SHA_A, headSha: SHA_B };

    test('the same content produces the same key', () => {
        expect(diffCacheKey(base)).toBe(diffCacheKey({ ...base }));
    });

    // These are the stale-data cases the key exists to prevent.
    test('a different head sha produces a different key', () => {
        expect(diffCacheKey(base)).not.toBe(diffCacheKey({ ...base, headSha: SHA_C }));
    });

    test('a different base sha produces a different key', () => {
        expect(diffCacheKey(base)).not.toBe(diffCacheKey({ ...base, baseSha: SHA_C }));
    });

    // Two repositories can share a SHA when one is a fork of the other.
    test('a different repository produces a different key', () => {
        expect(diffCacheKey(base)).not.toBe(diffCacheKey({ ...base, repoId: 2 }));
    });

    test('a different diff kind produces a different key', () => {
        expect(diffCacheKey(base)).not.toBe(diffCacheKey({ ...base, kind: 'compare' }));
    });

    test('compare options are part of the key', () => {
        expect(diffCacheKey({ ...base, kind: 'compare', options: '...' }))
            .not.toBe(diffCacheKey({ ...base, kind: 'compare', options: '..' }));
    });

    // A shared cache entry would leak a private diff between visitors.
    test('user scope is isolated from public scope and from other users', () => {
        const publicKey = diffCacheKey(base, PUBLIC_SCOPE);
        const alice = diffCacheKey(base, { kind: 'user', userId: 'alice' });
        const bob = diffCacheKey(base, { kind: 'user', userId: 'bob' });

        expect(new Set([publicKey, alice, bob]).size).toBe(3);
    });

    test('keys do not embed the raw user id', () => {
        expect(diffCacheKey(base, { kind: 'user', userId: 'alice@example.com' })).not.toContain('alice');
    });
});

describe('AI cache identity', () => {
    const base = { model: 'gpt-4o-mini', promptKind: 'explain', diffHash: 'hash-1' };

    test('the same inputs produce the same key', () => {
        expect(aiCacheKey(base)).toBe(aiCacheKey({ ...base }));
    });

    // Pinning the model into the key stops a model change from serving answers
    // attributed to the wrong model.
    test('a different model produces a different key', () => {
        expect(aiCacheKey(base)).not.toBe(aiCacheKey({ ...base, model: 'gpt-4o' }));
    });

    test('a different action produces a different key', () => {
        expect(aiCacheKey(base)).not.toBe(aiCacheKey({ ...base, promptKind: 'review' }));
    });

    test('a different diff produces a different key', () => {
        expect(aiCacheKey(base)).not.toBe(aiCacheKey({ ...base, diffHash: 'hash-2' }));
    });

    test('a different question produces a different key', () => {
        expect(aiCacheKey({ ...base, question: 'why?' }))
            .not.toBe(aiCacheKey({ ...base, question: 'how?' }));
    });

    test('the question text is hashed, not embedded', () => {
        expect(aiCacheKey({ ...base, question: 'secret question' })).not.toContain('secret');
    });
});

describe('listing and etag keys', () => {
    test('listing keys separate namespaces', () => {
        expect(listingCacheKey('pulls', { owner: 'a', repo: 'b' }))
            .not.toBe(listingCacheKey('commits', { owner: 'a', repo: 'b' }));
    });

    test('listing keys ignore property order', () => {
        expect(listingCacheKey('pulls', { owner: 'a', repo: 'b' }))
            .toBe(listingCacheKey('pulls', { repo: 'b', owner: 'a' }));
    });

    test('undefined values do not change a key', () => {
        expect(listingCacheKey('pulls', { owner: 'a', state: undefined }))
            .toBe(listingCacheKey('pulls', { owner: 'a' }));
    });

    test('etag keys are per-URL and per-scope', () => {
        expect(etagCacheKey('/repos/a/b')).not.toBe(etagCacheKey('/repos/a/c'));
        expect(etagCacheKey('/repos/a/b')).not.toBe(etagCacheKey('/repos/a/b', { kind: 'user', userId: 'u' }));
    });
});
