import { describe, test, expect } from 'bun:test';
import { GitHubClient, type CommitSummary, type PullSummary } from '../src/github';
import { MemoryCache, PUBLIC_SCOPE } from '../src/cache';
import { DEFAULT_CACHE_TTLS } from '../src/config';
import { HostedError } from '../src/errors';

const SHA_HEAD = 'f'.repeat(40);
const SHA_BASE = 'e'.repeat(40);

interface StubCall {
    url: string;
    headers: Record<string, string>;
}

interface StubReply {
    status?: number;
    body?: string;
    headers?: Record<string, string>;
}

/** Queue-driven fetch stub that records what the client actually sent. */
function stubFetch(replies: StubReply[] | ((url: string) => StubReply)) {
    const calls: StubCall[] = [];
    const queue = Array.isArray(replies) ? [...replies] : null;

    const impl = (async (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : input.url;
        const headers: Record<string, string> = {};
        new Headers(init?.headers ?? {}).forEach((value, key) => { headers[key] = value; });
        calls.push({ url, headers });

        const reply = queue ? (queue.shift() ?? { status: 500 }) : (replies as any)(url);
        return new Response(reply.body ?? '', {
            status: reply.status ?? 200,
            headers: reply.headers ?? {},
        });
    }) as unknown as typeof fetch;

    return { impl, calls };
}

function makeClient(fetchImpl: typeof fetch, overrides: Record<string, unknown> = {}) {
    return new GitHubClient({
        cache: new MemoryCache(),
        cacheTtls: DEFAULT_CACHE_TTLS,
        timeoutMs: 5_000,
        maxDiffBytes: 64 * 1024,
        maxJsonBytes: 8 * 1024 * 1024,
        maxFiles: 300,
        maxDiffLines: 20_000,
        maxFileDiffBytes: 32 * 1024,
        fetchImpl,
        ...overrides,
    });
}

const REPO_JSON = JSON.stringify({
    id: 4242,
    name: 'repo',
    full_name: 'owner/repo',
    default_branch: 'main',
    owner: { login: 'owner' },
    private: false,
    stargazers_count: 7,
    size: 100,
    html_url: 'https://github.com/owner/repo',
});

function commit(sha: string, parents: string[] = []): CommitSummary {
    return {
        sha,
        shortSha: sha.slice(0, 7),
        message: 'msg',
        title: 'msg',
        authorName: 'A',
        authorLogin: 'a',
        authorAvatarUrl: null,
        authoredAt: null,
        committedAt: null,
        parents,
    };
}

function pull(): PullSummary {
    return {
        number: 5,
        title: 'A change',
        body: null,
        state: 'open',
        isDraft: false,
        isMerged: false,
        authorLogin: 'a',
        authorAvatarUrl: null,
        baseRef: 'main',
        baseSha: SHA_BASE,
        headRef: 'feature',
        headSha: SHA_HEAD,
        headRepoFullName: 'owner/repo',
        changedFiles: 1,
        additions: 1,
        deletions: 0,
        commits: 1,
        labels: [],
        createdAt: null,
        updatedAt: null,
        htmlUrl: 'https://github.com/owner/repo/pull/5',
    };
}

const SIMPLE_DIFF = [
    'diff --git a/src/one.ts b/src/one.ts',
    'index 111..222 100644',
    '--- a/src/one.ts',
    '+++ b/src/one.ts',
    '@@ -1,2 +1,3 @@',
    ' context',
    '-removed',
    '+added',
    '+also added',
    '',
].join('\n');

describe('request construction', () => {
    test('sends the API version, a user agent, and the JSON media type', async () => {
        const { impl, calls } = stubFetch([{ body: REPO_JSON }]);
        await makeClient(impl, { userAgent: 'DiffStudy (+https://example.test)' }).getRepo('owner', 'repo');

        expect(calls[0].url).toBe('https://api.github.com/repos/owner/repo');
        expect(calls[0].headers['x-github-api-version']).toBe('2022-11-28');
        expect(calls[0].headers['user-agent']).toBe('DiffStudy (+https://example.test)');
        expect(calls[0].headers.accept).toBe('application/vnd.github+json');
    });

    test('sends a bearer token when configured, and none when not', async () => {
        const withToken = stubFetch([{ body: REPO_JSON }]);
        await makeClient(withToken.impl, { token: 'ghp_example' }).getRepo('owner', 'repo');
        expect(withToken.calls[0].headers.authorization).toBe('Bearer ghp_example');

        const without = stubFetch([{ body: REPO_JSON }]);
        await makeClient(without.impl).getRepo('owner', 'repo');
        expect(without.calls[0].headers.authorization).toBeUndefined();
    });

    test('requests the diff media type for diffs', async () => {
        const { impl, calls } = stubFetch([{ body: SIMPLE_DIFF }]);
        await makeClient(impl).getCommitDiff('owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]));
        expect(calls[0].headers.accept).toBe('application/vnd.github.diff');
    });

    test('uses the larger JSON ceiling for metadata responses', async () => {
        const body = JSON.stringify({
            ...JSON.parse(REPO_JSON),
            description: 'x'.repeat(2_000),
        });
        const { impl } = stubFetch([{ body }]);

        await expect(makeClient(impl, { maxDiffBytes: 256, maxJsonBytes: 4_096 }).getRepo('owner', 'repo'))
            .resolves.toMatchObject({ id: 4242 });
    });

    // Refs contain characters that must survive into the path unescaped.
    test('encodes refs while preserving slashes and fork qualifiers', async () => {
        const { impl, calls } = stubFetch(() => ({ body: '{"sha":"' + SHA_HEAD + '"}' }));
        const client = makeClient(impl);

        await client.resolveCommit('owner', 'repo', 'refs/heads/feature/one');
        expect(calls[0].url).toContain('/commits/refs/heads/feature/one');

        await client.resolveCommit('owner', 'repo', 'fork:branch');
        expect(calls[1].url).toContain('/commits/fork:branch');

        await client.resolveCommit('owner', 'repo', 'feature+plus');
        expect(calls[2].url).toContain('feature%2Bplus');
    });
});

describe('conditional requests', () => {
    test('an ETag is replayed and a 304 serves the cached body without re-reading', async () => {
        const cache = new MemoryCache();
        const { impl, calls } = stubFetch([
            { body: JSON.stringify({ sha: SHA_HEAD, commit: { message: 'first' }, parents: [] }), headers: { etag: 'W/"abc"' } },
            { status: 304 },
        ]);
        const client = makeClient(impl, { cache });

        const first = await client.resolveCommit('owner', 'repo', 'main');
        const second = await client.resolveCommit('owner', 'repo', 'main');

        expect(calls[0].headers['if-none-match']).toBeUndefined();
        expect(calls[1].headers['if-none-match']).toBe('W/"abc"');
        expect(second).toEqual(first);
    });

    test('a fresh 200 replaces the stored ETag', async () => {
        const cache = new MemoryCache();
        const { impl, calls } = stubFetch([
            { body: JSON.stringify({ sha: SHA_BASE, commit: { message: 'v1' }, parents: [] }), headers: { etag: '"one"' } },
            { body: JSON.stringify({ sha: SHA_HEAD, commit: { message: 'v2' }, parents: [] }), headers: { etag: '"two"' } },
            { status: 304 },
        ]);
        const client = makeClient(impl, { cache });

        await client.resolveCommit('owner', 'repo', 'main');
        const updated = await client.resolveCommit('owner', 'repo', 'main');
        expect(updated.sha).toBe(SHA_HEAD);

        const third = await client.resolveCommit('owner', 'repo', 'main');
        expect(calls[2].headers['if-none-match']).toBe('"two"');
        expect(third.sha).toBe(SHA_HEAD);
    });
});

describe('upstream failure mapping', () => {
    const expectCode = async (reply: StubReply, code: string) => {
        const { impl } = stubFetch([reply]);
        try {
            await makeClient(impl).getRepo('owner', 'repo');
            throw new Error('expected a rejection');
        } catch (error) {
            expect(error).toBeInstanceOf(HostedError);
            expect((error as HostedError).code).toBe(code);
        }
    };

    test('404 becomes not_found', async () => {
        await expectCode({ status: 404, body: '{"message":"Not Found"}' }, 'not_found');
    });

    test('401 becomes upstream_unauthorized', async () => {
        await expectCode({ status: 401, body: '{"message":"Bad credentials"}' }, 'upstream_unauthorized');
    });

    // GitHub returns 403 both for rate limiting and for genuine denial, and only
    // the headers tell them apart.
    test('403 with an exhausted quota becomes upstream_rate_limited', async () => {
        await expectCode(
            { status: 403, body: '{"message":"API rate limit exceeded"}', headers: { 'x-ratelimit-remaining': '0' } },
            'upstream_rate_limited',
        );
    });

    test('403 with quota remaining becomes not_found', async () => {
        await expectCode(
            { status: 403, body: '{"message":"Forbidden"}', headers: { 'x-ratelimit-remaining': '4000' } },
            'not_found',
        );
    });

    test('secondary rate limits are detected from the body', async () => {
        await expectCode(
            { status: 403, body: '{"message":"You have exceeded a secondary rate limit"}' },
            'upstream_rate_limited',
        );
    });

    test('429 becomes upstream_rate_limited', async () => {
        await expectCode({ status: 429, body: '{}' }, 'upstream_rate_limited');
    });

    test('422 becomes diff_unavailable', async () => {
        await expectCode({ status: 422, body: '{"message":"No common ancestor"}' }, 'diff_unavailable');
    });

    test('451 becomes not_found', async () => {
        await expectCode({ status: 451, body: '{}' }, 'not_found');
    });

    test('500 becomes upstream_unavailable', async () => {
        await expectCode({ status: 500, body: 'oops' }, 'upstream_unavailable');
    });

    test('malformed JSON becomes upstream_unavailable', async () => {
        await expectCode({ status: 200, body: 'not json at all' }, 'upstream_unavailable');
    });

    test('a repository response with no numeric id is refused', async () => {
        await expectCode({ status: 200, body: '{"name":"repo"}' }, 'upstream_unavailable');
    });

    test('a 406 on a diff becomes diff_unavailable', async () => {
        const { impl } = stubFetch([{ status: 406, body: '' }]);
        try {
            await makeClient(impl).getCommitDiff('owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]));
            throw new Error('expected a rejection');
        } catch (error) {
            expect((error as HostedError).code).toBe('diff_unavailable');
        }
    });

    test('a retry-after header is surfaced on the error', async () => {
        const { impl } = stubFetch([{ status: 429, body: '{}', headers: { 'retry-after': '42' } }]);
        try {
            await makeClient(impl).getRepo('owner', 'repo');
            throw new Error('expected a rejection');
        } catch (error) {
            expect((error as HostedError).retryAfterSeconds).toBe(42);
        }
    });

    // A visitor controls the owner and repo, so upstream text must never be echoed.
    test('upstream text never reaches the public message', async () => {
        const { impl } = stubFetch([{ status: 404, body: '{"message":"secret-internal-detail"}' }]);
        try {
            await makeClient(impl).getRepo('owner', 'repo');
            throw new Error('expected a rejection');
        } catch (error) {
            const hosted = error as HostedError;
            expect(hosted.publicMessage).not.toContain('secret-internal-detail');
            expect(JSON.stringify(hosted.toBody())).not.toContain('secret-internal-detail');
        }
    });

    test('a network failure becomes upstream_unavailable', async () => {
        const impl = (async () => { throw new TypeError('connection refused'); }) as unknown as typeof fetch;
        try {
            await makeClient(impl).getRepo('owner', 'repo');
            throw new Error('expected a rejection');
        } catch (error) {
            expect((error as HostedError).code).toBe('upstream_unavailable');
        }
    });

    test('an abort becomes timeout', async () => {
        const impl = (async () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            throw error;
        }) as unknown as typeof fetch;

        try {
            await makeClient(impl).getRepo('owner', 'repo');
            throw new Error('expected a rejection');
        } catch (error) {
            expect((error as HostedError).code).toBe('timeout');
        }
    });
});

describe('rate limit tracking', () => {
    test('records the headers for health reporting', async () => {
        const { impl } = stubFetch([{
            body: REPO_JSON,
            headers: {
                'x-ratelimit-limit': '5000',
                'x-ratelimit-remaining': '4321',
                'x-ratelimit-reset': '1700000000',
            },
        }]);

        const client = makeClient(impl);
        await client.getRepo('owner', 'repo');

        expect(client.rateLimitState()).toMatchObject({
            limit: 5000,
            remaining: 4321,
            resetAt: 1700000000000,
        });
    });
});

describe('diff bounds', () => {
    test('parses a normal diff and reports no truncation', async () => {
        const { impl } = stubFetch([{ body: SIMPLE_DIFF }]);
        const result = await makeClient(impl).getCommitDiff('owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]));

        expect(result.summary).toEqual({ files: 1, additions: 2, deletions: 1 });
        expect(result.truncation.truncated).toBe(false);
        expect(result.files[0].newFile).toBe('src/one.ts');
    });

    test('caps the file count and reports how many were dropped', async () => {
        const many = Array.from({ length: 10 }, (_, index) => [
            `diff --git a/f${index}.ts b/f${index}.ts`,
            '--- a/f.ts',
            '+++ b/f.ts',
            '@@ -1 +1,2 @@',
            ' ctx',
            '+add',
        ].join('\n')).join('\n');

        const { impl } = stubFetch([{ body: many }]);
        const result = await makeClient(impl, { maxFiles: 4 }).getCommitDiff(
            'owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]),
        );

        expect(result.files).toHaveLength(4);
        expect(result.truncation.truncated).toBe(true);
        expect(result.truncation.reasons).toContain('files');
        expect(result.truncation.omittedFiles).toBe(6);
    });

    test('caps the line count', async () => {
        const lines = Array.from({ length: 500 }, (_, index) => `+line ${index}`).join('\n');
        const body = [
            'diff --git a/big.ts b/big.ts',
            '--- a/big.ts',
            '+++ b/big.ts',
            '@@ -1 +1,500 @@',
            lines,
        ].join('\n');

        const { impl } = stubFetch([{ body }]);
        const result = await makeClient(impl, { maxDiffLines: 100 }).getCommitDiff(
            'owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]),
        );

        expect(result.truncation.reasons).toContain('lines');
    });

    // Reading an unbounded body is how a hosted service runs out of memory.
    test('stops reading past the byte ceiling and reports the limit', async () => {
        const hugeFile = (index: number) => [
            `diff --git a/f${index}.ts b/f${index}.ts`,
            '--- a/f.ts',
            '+++ b/f.ts',
            '@@ -1 +1,2 @@',
            ' ctx',
            `+${'x'.repeat(2000)}`,
        ].join('\n');

        const body = Array.from({ length: 50 }, (_, index) => hugeFile(index)).join('\n');
        const { impl } = stubFetch([{ body }]);
        const result = await makeClient(impl, { maxDiffBytes: 8_000 }).getCommitDiff(
            'owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]),
        );

        expect(result.truncation.truncated).toBe(true);
        expect(result.truncation.reasons).toContain('bytes');
        expect(result.truncation.byteLimit).toBe(8_000);
        // Cut at a file boundary, so no half-parsed file leaks through.
        expect(result.files.length).toBeGreaterThan(0);
        expect(result.files.every((file) => file.newFile.endsWith('.ts'))).toBe(true);
    });

    /**
     * The per-file cap exists so one generated or minified file cannot spend the
     * whole response budget and push every later file out of the diff.
     */
    test('caps a single oversized file without dropping the files after it', async () => {
        const file = (name: string, lines: number) => [
            `diff --git a/${name} b/${name}`,
            `--- a/${name}`,
            `+++ b/${name}`,
            `@@ -1 +1,${lines} @@`,
            ...Array.from({ length: lines }, (_, index) => `+${'x'.repeat(200)} ${index}`),
        ].join('\n');

        const { impl } = stubFetch([{ body: [file('generated.js', 60), file('small.ts', 2)].join('\n') }]);
        const result = await makeClient(impl, { maxFileDiffBytes: 4_000 }).getCommitDiff(
            'owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]),
        );

        expect(result.truncation.reasons).toContain('file_bytes');
        expect(result.files.map((f) => f.newFile)).toEqual(['generated.js', 'small.ts']);
        expect(result.files[1].hunks[0].lines).toHaveLength(2);
    });

    test('a file within the per-file cap is left intact', async () => {
        const { impl } = stubFetch([{ body: SIMPLE_DIFF }]);
        const result = await makeClient(impl, { maxFileDiffBytes: 64 * 1024 }).getCommitDiff(
            'owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]),
        );

        expect(result.truncation.reasons).not.toContain('file_bytes');
    });

    test('an empty diff yields no files', async () => {
        const { impl } = stubFetch([{ body: '' }]);
        const result = await makeClient(impl).getCommitDiff('owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]));
        expect(result.files).toHaveLength(0);
        expect(result.summary.files).toBe(0);
    });

    test('binary files are marked rather than rendered', async () => {
        const body = [
            'diff --git a/logo.png b/logo.png',
            'index 111..222 100644',
            'Binary files a/logo.png and b/logo.png differ',
        ].join('\n');

        const { impl } = stubFetch([{ body }]);
        const result = await makeClient(impl).getCommitDiff('owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]));
        expect(result.files[0].isBinary).toBe(true);
    });
});

describe('cache identity for diffs', () => {
    test('a second request for the same SHA pair does not hit the network', async () => {
        const { impl, calls } = stubFetch([{ body: SIMPLE_DIFF }, { body: SIMPLE_DIFF }]);
        const client = makeClient(impl);

        await client.getCommitDiff('owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]));
        await client.getCommitDiff('owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]));

        expect(calls).toHaveLength(1);
    });

    // The PR number is stable while its head SHA is not, so a new push has to
    // produce a new fetch rather than a cache hit on the old diff.
    test('a pull request that moves its head sha is re-fetched', async () => {
        const updatedDiff = SIMPLE_DIFF.replace('also added', 'changed again');
        const { impl, calls } = stubFetch([{ body: SIMPLE_DIFF }, { body: updatedDiff }]);
        const client = makeClient(impl);

        const before = await client.getPullDiff('owner', 'repo', 1, pull());
        const after = await client.getPullDiff('owner', 'repo', 1, { ...pull(), headSha: 'd'.repeat(40) });

        expect(calls).toHaveLength(2);
        expect(after.files[0].hunks[0].lines).not.toEqual(before.files[0].hunks[0].lines);
    });

    test('forks that share a sha do not share a cache entry', async () => {
        const forkDiff = SIMPLE_DIFF.replaceAll('src/one.ts', 'src/fork.ts');
        const { impl, calls } = stubFetch([{ body: SIMPLE_DIFF }, { body: forkDiff }]);
        const client = makeClient(impl);

        const original = await client.getCommitDiff('owner', 'repo', 1, commit(SHA_HEAD, [SHA_BASE]));
        const fork = await client.getCommitDiff('other', 'repo', 2, commit(SHA_HEAD, [SHA_BASE]));

        expect(calls).toHaveLength(2);
        expect(original.files[0].newFile).toBe('src/one.ts');
        expect(fork.files[0].newFile).toBe('src/fork.ts');
    });

    test('a root commit diffs against itself instead of a missing parent', async () => {
        const { impl } = stubFetch([{ body: SIMPLE_DIFF }]);
        const result = await makeClient(impl).getCommitDiff('owner', 'repo', 1, commit(SHA_HEAD, []));
        expect(result.identity.baseSha).toBe(SHA_HEAD);
    });

    test('compare diffs are requested against resolved shas', async () => {
        const { impl, calls } = stubFetch([{ body: SIMPLE_DIFF }]);
        await makeClient(impl).getCompareDiff('owner', 'repo', 1, SHA_BASE, SHA_HEAD, '...');
        expect(calls[0].url).toBe(`https://api.github.com/repos/owner/repo/compare/${SHA_BASE}...${SHA_HEAD}`);
    });
});

/**
 * A fork's commits are not reachable by SHA through the base repository, so a
 * cross-fork comparison has to keep the `owner:ref` form GitHub understands.
 * Substituting the resolved SHA turns a working comparison into a 404.
 */
describe('cross-fork comparisons', () => {
    test('qualified refs are sent to GitHub verbatim', async () => {
        const { impl, calls } = stubFetch([{ body: SIMPLE_DIFF }]);

        await makeClient(impl).getCompareDiff(
            'owner',
            'repo',
            1,
            SHA_BASE,
            SHA_HEAD,
            '...',
            PUBLIC_SCOPE,
            { base: 'main', head: 'contributor:feature' },
        );

        expect(calls[0].url).toBe(
            'https://api.github.com/repos/owner/repo/compare/main...contributor:feature',
        );
    });

    test('slashes in a fork ref survive, but the owner separator is preserved', async () => {
        const { impl, calls } = stubFetch([{ body: SIMPLE_DIFF }]);

        await makeClient(impl).getCompareDiff(
            'owner',
            'repo',
            1,
            SHA_BASE,
            SHA_HEAD,
            '...',
            PUBLIC_SCOPE,
            { base: 'release/v1', head: 'contributor:feature/new thing' },
        );

        expect(calls[0].url).toBe(
            'https://api.github.com/repos/owner/repo/compare/release/v1...contributor:feature/new%20thing',
        );
    });

    /**
     * The URL carries mutable refs, so the cache has to key on the resolved SHA
     * pair or a new push on the fork would serve the previous diff.
     */
    test('the cache still keys on the resolved sha pair', async () => {
        const updatedDiff = SIMPLE_DIFF.replace('also added', 'pushed again');
        const { impl, calls } = stubFetch([{ body: SIMPLE_DIFF }, { body: updatedDiff }]);
        const client = makeClient(impl);
        const refs = { base: 'main', head: 'contributor:feature' };

        const first = await client.getCompareDiff(
            'owner', 'repo', 1, SHA_BASE, SHA_HEAD, '...', PUBLIC_SCOPE, refs,
        );
        const repeat = await client.getCompareDiff(
            'owner', 'repo', 1, SHA_BASE, SHA_HEAD, '...', PUBLIC_SCOPE, refs,
        );
        expect(calls).toHaveLength(1);
        expect(repeat.files[0].hunks[0].lines).toEqual(first.files[0].hunks[0].lines);

        const afterPush = await client.getCompareDiff(
            'owner', 'repo', 1, SHA_BASE, 'd'.repeat(40), '...', PUBLIC_SCOPE, refs,
        );
        expect(calls).toHaveLength(2);
        expect(afterPush.files[0].hunks[0].lines).not.toEqual(first.files[0].hunks[0].lines);
    });
});
