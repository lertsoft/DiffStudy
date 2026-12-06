import { describe, test, expect } from 'bun:test';
import {
    parseHostedPath,
    parseCompareSpec,
    resolveUserInput,
    routeToPath,
    isValidOwner,
    isValidRepoName,
    isValidRef,
    isValidSha,
    splitQualifiedRef,
} from '../src/routes';

describe('supported URL shapes', () => {
    test('repository root', () => {
        const result = parseHostedPath('/facebook/react');
        expect(result).toEqual({ ok: true, route: { kind: 'repo', owner: 'facebook', repo: 'react' } });
    });

    test('pull request', () => {
        const result = parseHostedPath('/facebook/react/pull/12345');
        expect(result.ok && result.route).toEqual({ kind: 'pull', owner: 'facebook', repo: 'react', number: 12345 });
    });

    // GitHub itself serves /pulls/123 as an alias, so a hostname swap has to too.
    test('pulls is accepted as an alias for pull', () => {
        const result = parseHostedPath('/facebook/react/pulls/7');
        expect(result.ok && result.route.kind).toBe('pull');
    });

    test('commit with a full sha, normalized to lowercase', () => {
        const sha = 'ABCDEF1234567890abcdef1234567890ABCDEF12';
        const result = parseHostedPath(`/oven-sh/bun/commit/${sha}`);
        expect(result.ok && result.route).toEqual({
            kind: 'commit',
            owner: 'oven-sh',
            repo: 'bun',
            sha: sha.toLowerCase(),
        });
    });

    test('commit with an abbreviated sha', () => {
        const result = parseHostedPath('/oven-sh/bun/commit/abc1234');
        expect(result.ok && (result.route as any).sha).toBe('abc1234');
    });

    test('three-dot compare', () => {
        const result = parseHostedPath('/vercel/next.js/compare/main...canary');
        expect(result.ok && result.route).toEqual({
            kind: 'compare',
            owner: 'vercel',
            repo: 'next.js',
            base: 'main',
            head: 'canary',
            separator: '...',
        });
    });

    test('two-dot compare', () => {
        const result = parseHostedPath('/a/b/compare/main..dev');
        expect(result.ok && (result.route as any).separator).toBe('..');
    });

    // Refs legitimately contain single dots, so the split cannot be naive.
    test('compare with dotted version tags', () => {
        const result = parseHostedPath('/a/b/compare/v1.0.0...v2.0.0');
        expect(result.ok && result.route).toMatchObject({ base: 'v1.0.0', head: 'v2.0.0' });
    });

    test('compare across forks', () => {
        const result = parseHostedPath('/a/b/compare/upstream:main...contributor:feature');
        expect(result.ok && result.route).toMatchObject({
            base: 'upstream:main',
            head: 'contributor:feature',
        });
    });

    test('compare with slashed refs', () => {
        const result = parseHostedPath('/a/b/compare/refs/heads/main...refs/heads/dev');
        expect(result.ok && result.route).toMatchObject({
            base: 'refs/heads/main',
            head: 'refs/heads/dev',
        });
    });

    test('.git suffix is stripped from clone-style URLs', () => {
        const result = parseHostedPath('/facebook/react.git');
        expect(result.ok && (result.route as any).repo).toBe('react');
    });

    test('home', () => {
        expect(parseHostedPath('/')).toEqual({ ok: true, route: { kind: 'home' } });
        expect(parseHostedPath('')).toEqual({ ok: true, route: { kind: 'home' } });
    });
});

describe('unsupported URL shapes are refused, not guessed', () => {
    const cases: Array<[string, string]> = [
        ['/facebook/react/issues/1', 'unknown_shape'],
        ['/facebook/react/blob/main/README.md', 'unknown_shape'],
        ['/facebook/react/tree/main/src', 'unknown_shape'],
        ['/facebook/react/actions', 'unknown_shape'],
        ['/facebook/react/pull/0', 'invalid_pull_number'],
        ['/facebook/react/pull/-1', 'invalid_pull_number'],
        ['/facebook/react/pull/abc', 'invalid_pull_number'],
        ['/facebook/react/commit/nothex', 'invalid_sha'],
        ['/facebook/react/commit/abc', 'invalid_sha'],
        ['/a/b/compare/main', 'unknown_shape'],
        ['/a/b/compare/a...b...c', 'ambiguous_compare'],
        ['/-bad/repo', 'invalid_owner'],
        ['/bad-/repo', 'invalid_owner'],
        ['/o/..', 'invalid_repo'],
        ['/api/v1/meta', 'reserved_path'],
        ['/assets/app.js', 'reserved_path'],
        ['/docs', 'reserved_path'],
        ['/docs/cli', 'reserved_path'],
        ['/healthz', 'reserved_path'],
        ['/auth/callback', 'reserved_path'],
    ];

    for (const [path, reason] of cases) {
        test(`${path} → ${reason}`, () => {
            expect(parseHostedPath(path)).toEqual({ ok: false, reason });
        });
    }

    // A dangling percent escape must not throw out of the router.
    test('malformed percent-encoding is rejected', () => {
        expect(parseHostedPath('/owner/%E0%A4%A')).toEqual({ ok: false, reason: 'unknown_shape' });
    });

    test('encoded null bytes are rejected', () => {
        expect(parseHostedPath('/owner/re%00po')).toEqual({ ok: false, reason: 'unknown_shape' });
    });

    // A traversal segment in a ref would escape the repo slot in cache keys and
    // upstream paths alike.
    test('path traversal in a compare ref is rejected', () => {
        expect(parseHostedPath('/a/b/compare/main.../../../etc/passwd').ok).toBe(false);
    });
});

describe('owner, repo, ref, and sha validation', () => {
    test('owners follow GitHub account rules', () => {
        expect(isValidOwner('a')).toBe(true);
        expect(isValidOwner('oven-sh')).toBe(true);
        expect(isValidOwner('a'.repeat(39))).toBe(true);
        expect(isValidOwner('a'.repeat(40))).toBe(false);
        // Legacy accounts with consecutive hyphens predate GitHub's current
        // signup rule, and their URLs still have to resolve.
        expect(isValidOwner('has--double-hyphen')).toBe(true);
        expect(isValidOwner('-leading')).toBe(false);
        expect(isValidOwner('trailing-')).toBe(false);
        expect(isValidOwner('has_underscore')).toBe(false);
        expect(isValidOwner('has.dot')).toBe(false);
        expect(isValidOwner('')).toBe(false);
    });

    test('repository names allow dots, dashes, and underscores', () => {
        expect(isValidRepoName('next.js')).toBe(true);
        expect(isValidRepoName('my_repo-2')).toBe(true);
        expect(isValidRepoName('.')).toBe(false);
        expect(isValidRepoName('..')).toBe(false);
        expect(isValidRepoName('has/slash')).toBe(false);
        expect(isValidRepoName('a'.repeat(101))).toBe(false);
    });

    test('shas must be hex and of plausible length', () => {
        expect(isValidSha('abc1234')).toBe(true);
        expect(isValidSha('a'.repeat(40))).toBe(true);
        expect(isValidSha('a'.repeat(41))).toBe(false);
        expect(isValidSha('abc123')).toBe(false);
        expect(isValidSha('zzzzzzz')).toBe(false);
    });

    test('refs follow git check-ref-format', () => {
        expect(isValidRef('main')).toBe(true);
        expect(isValidRef('feature/thing')).toBe(true);
        expect(isValidRef('v1.2.3')).toBe(true);
        expect(isValidRef('owner:branch')).toBe(true);

        // A leading dash would be read as an option by anything shelling out.
        expect(isValidRef('-delete-everything')).toBe(false);
        expect(isValidRef('has..dots')).toBe(false);
        expect(isValidRef('has space')).toBe(false);
        expect(isValidRef('has~tilde')).toBe(false);
        expect(isValidRef('has^caret')).toBe(false);
        expect(isValidRef('has:colon:twice')).toBe(false);
        expect(isValidRef('has?question')).toBe(false);
        expect(isValidRef('has*star')).toBe(false);
        expect(isValidRef('has[bracket')).toBe(false);
        expect(isValidRef('has\\backslash')).toBe(false);
        expect(isValidRef('trailing.')).toBe(false);
        expect(isValidRef('branch.lock')).toBe(false);
        expect(isValidRef('has@{reflog}')).toBe(false);
        expect(isValidRef('@')).toBe(false);
        expect(isValidRef('/leading')).toBe(false);
        expect(isValidRef('trailing/')).toBe(false);
        expect(isValidRef('double//slash')).toBe(false);
        expect(isValidRef('refs/.hidden')).toBe(false);
        expect(isValidRef('with\nnewline')).toBe(false);
        expect(isValidRef('a'.repeat(256))).toBe(false);
        expect(isValidRef('')).toBe(false);
    });
});

describe('compare spec parsing', () => {
    test('prefers the three-dot form', () => {
        expect(parseCompareSpec('a...b')).toEqual({ base: 'a', head: 'b', separator: '...' });
    });

    test('rejects an empty side', () => {
        expect(parseCompareSpec('...b')).toEqual({ error: 'invalid_ref' });
        expect(parseCompareSpec('a...')).toEqual({ error: 'invalid_ref' });
    });

    test('rejects more than one separator', () => {
        expect(parseCompareSpec('a...b...c')).toEqual({ error: 'ambiguous_compare' });
    });

    test('keeps the fork qualifier on a cross-fork spec', () => {
        expect(parseCompareSpec('main...contributor:feature')).toEqual({
            base: 'main',
            head: 'contributor:feature',
            separator: '...',
        });
    });
});

/**
 * The owner qualifier decides which repository a ref is resolved against, so it
 * has to survive parsing and be validated as an owner rather than as part of the
 * branch name.
 */
describe('cross-fork ref qualifiers', () => {
    test('splits an owner-qualified ref', () => {
        expect(splitQualifiedRef('contributor:feature')).toEqual({
            owner: 'contributor',
            ref: 'feature',
        });
    });

    test('a plain ref is not qualified, even with slashes', () => {
        expect(splitQualifiedRef('main')).toBeNull();
        expect(splitQualifiedRef('feature/thing')).toBeNull();
    });

    test('the branch part keeps its slashes', () => {
        expect(splitQualifiedRef('contributor:feature/thing')).toEqual({
            owner: 'contributor',
            ref: 'feature/thing',
        });
        expect(isValidRef('contributor:feature/thing')).toBe(true);
    });

    test('an invalid owner rejects the whole ref', () => {
        expect(isValidRef('bad owner:feature')).toBe(false);
        expect(isValidRef('.hidden:feature')).toBe(false);
        expect(isValidRef(':feature')).toBe(false);
    });

    test('an invalid branch rejects the whole ref', () => {
        expect(isValidRef('contributor:')).toBe(false);
        expect(isValidRef('contributor:-delete')).toBe(false);
        expect(isValidRef('contributor:has..dots')).toBe(false);
    });
});

describe('pasted input resolution', () => {
    const expectPath = (input: string, path: string) => {
        const result = resolveUserInput(input);
        expect(result.ok).toBe(true);
        if (result.ok) expect(routeToPath(result.route)).toBe(path);
    };

    test('full GitHub URLs', () => {
        expectPath('https://github.com/facebook/react', '/facebook/react');
        expectPath('https://github.com/facebook/react/pull/99', '/facebook/react/pull/99');
        expectPath('https://www.github.com/facebook/react', '/facebook/react');
        expectPath('http://github.com/facebook/react/', '/facebook/react');
    });

    test('GitHub URLs without a scheme', () => {
        expectPath('github.com/facebook/react', '/facebook/react');
    });

    test('bare owner/repo', () => {
        expectPath('facebook/react', '/facebook/react');
        expectPath('/facebook/react', '/facebook/react');
    });

    test('query strings and fragments are dropped', () => {
        expectPath('https://github.com/facebook/react/pull/99?w=1#discussion', '/facebook/react/pull/99');
    });

    test('a URL already pointing at the hosted app', () => {
        expectPath('https://diffstudy.example/facebook/react/commit/abc1234', '/facebook/react/commit/abc1234');
    });

    // The paste box must not become a way to make the server look at other hosts.
    test('non-http schemes are refused', () => {
        expect(resolveUserInput('javascript:alert(1)')).toEqual({ ok: false, reason: 'wrong_host' });
        expect(resolveUserInput('file:///etc/passwd')).toEqual({ ok: false, reason: 'wrong_host' });
        expect(resolveUserInput('ssh://git@github.com/a/b')).toEqual({ ok: false, reason: 'wrong_host' });
    });

    test('other GitHub subdomains are refused', () => {
        expect(resolveUserInput('https://gist.github.com/a/b')).toEqual({ ok: false, reason: 'wrong_host' });
        expect(resolveUserInput('https://raw.github.com/a/b')).toEqual({ ok: false, reason: 'wrong_host' });
    });

    test('empty input', () => {
        expect(resolveUserInput('   ')).toEqual({ ok: false, reason: 'unknown_shape' });
    });
});

describe('canonicalization round-trips', () => {
    const paths = [
        '/',
        '/facebook/react',
        '/facebook/react/pull/1',
        '/facebook/react/commit/abcdef1234567890abcdef1234567890abcdef12',
        '/vercel/next.js/compare/main...canary',
        '/a/b/compare/v1.0.0..v2.0.0',
    ];

    for (const path of paths) {
        test(`${path} survives parse and render`, () => {
            const result = parseHostedPath(path);
            expect(result.ok).toBe(true);
            if (result.ok) expect(routeToPath(result.route)).toBe(path);
        });
    }

    // Aliases and suffixes normalize rather than round-tripping literally.
    test('aliases normalize to the canonical path', () => {
        const alias = parseHostedPath('/facebook/react.git/pulls/5');
        expect(alias.ok && routeToPath(alias.route)).toBe('/facebook/react/pull/5');
    });

    test('URL-significant characters in refs are encoded and round-trip', () => {
        const path = routeToPath({
            kind: 'compare',
            owner: 'a',
            repo: 'b',
            base: 'release#1',
            head: 'fork:feature/100%ready',
            separator: '...',
        });

        expect(path).toBe('/a/b/compare/release%231...fork%3Afeature/100%25ready');
        expect(parseHostedPath(path)).toEqual({
            ok: true,
            route: {
                kind: 'compare',
                owner: 'a',
                repo: 'b',
                base: 'release#1',
                head: 'fork:feature/100%ready',
                separator: '...',
            },
        });
    });
});
