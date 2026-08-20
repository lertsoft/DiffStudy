import { describe, test, expect, afterEach } from 'bun:test';
import {
    resolveRepoDir,
    resolveAllowedRepoDir,
    getGitExtractor,
    clearGitExtractorCache,
    gitExtractorCacheSize,
    findGitRoot,
    assertGitRepository,
    MAX_CACHED_EXTRACTORS,
} from '../src/git/repo';
import { join, resolve } from 'path';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';

describe('repo resolution', () => {
    const originalRepoEnv = process.env.DIFFSTUDY_REPO;

    afterEach(() => {
        if (originalRepoEnv === undefined) {
            delete process.env.DIFFSTUDY_REPO;
        } else {
            process.env.DIFFSTUDY_REPO = originalRepoEnv;
        }
        clearGitExtractorCache();
    });

    test('defaults to current working directory', () => {
        delete process.env.DIFFSTUDY_REPO;
        expect(resolveRepoDir()).toBe(process.cwd());
    });

    test('resolves relative paths against cwd', () => {
        expect(resolveRepoDir('.')).toBe(process.cwd());
        expect(resolveRepoDir('./packages/shared')).toBe(resolve(process.cwd(), 'packages/shared'));
    });

    test('honors DIFFSTUDY_REPO env when no explicit path is given', () => {
        process.env.DIFFSTUDY_REPO = process.cwd();
        expect(resolveRepoDir()).toBe(process.cwd());
    });

    test('throws for non-existent paths', () => {
        expect(() => resolveRepoDir('/definitely/not/a/real/path/xyz')).toThrow('does not exist');
    });

    test('caches extractors per resolved repo path', () => {
        const a = getGitExtractor(process.cwd());
        const b = getGitExtractor(process.cwd());
        expect(a).toBe(b);
    });

    test('rejects HTTP-selected repositories outside trusted roots', () => {
        expect(() => resolveAllowedRepoDir('/', process.cwd(), [])).toThrow('not allowed');
    });

    test('allows repositories under an explicitly trusted root', () => {
        expect(resolveAllowedRepoDir('/tmp', process.cwd(), ['/tmp'])).toBe(realpathSync('/tmp'));
    });
});

describe('extractor cache bounds', () => {
    let scratch: string;

    afterEach(() => {
        clearGitExtractorCache();
        if (scratch) rmSync(scratch, { recursive: true, force: true });
    });

    // Each extractor owns a simple-git process pool, and an HTTP caller can name
    // any directory under the allowed roots, so the cache must not grow forever.
    test('evicts least-recently-used entries past the limit', () => {
        clearGitExtractorCache();
        scratch = mkdtempSync(join(tmpdir(), 'diffstudy-cache-'));

        const dirs = Array.from({ length: MAX_CACHED_EXTRACTORS + 5 }, (_, i) => {
            const dir = join(scratch, `repo-${i}`);
            mkdirSync(dir);
            return dir;
        });

        const first = getGitExtractor(dirs[0]);
        for (const dir of dirs) getGitExtractor(dir);

        expect(gitExtractorCacheSize()).toBe(MAX_CACHED_EXTRACTORS);
        // dirs[0] was evicted, so it comes back as a fresh instance.
        expect(getGitExtractor(dirs[0])).not.toBe(first);
    });

    test('keeps recently used repos alive across evictions', () => {
        clearGitExtractorCache();
        scratch = mkdtempSync(join(tmpdir(), 'diffstudy-cache-'));

        const hot = join(scratch, 'hot');
        mkdirSync(hot);
        const hotExtractor = getGitExtractor(hot);

        for (let i = 0; i < MAX_CACHED_EXTRACTORS; i++) {
            const dir = join(scratch, `cold-${i}`);
            mkdirSync(dir);
            getGitExtractor(dir);
            // Touch the hot repo so it stays at the recent end of the cache.
            getGitExtractor(hot);
        }

        expect(getGitExtractor(hot)).toBe(hotExtractor);
    });
});

describe('git repository detection', () => {
    test('finds the root from the repo itself and from a subdirectory', () => {
        const root = findGitRoot(process.cwd());
        expect(root).not.toBeNull();
        expect(findGitRoot(join(process.cwd(), 'src', 'git'))).toBe(root);
    });

    test('returns null outside any repository', () => {
        const scratch = mkdtempSync(join(tmpdir(), 'diffstudy-nogit-'));
        try {
            expect(findGitRoot(scratch)).toBeNull();
            expect(() => assertGitRepository(scratch)).toThrow('Not a git repository');
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });

    test('accepts a real repository', () => {
        expect(() => assertGitRepository(process.cwd())).not.toThrow();
    });
});
