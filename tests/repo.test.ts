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
    listAllowedFolders,
} from '../src/git/repo';
import { dirname, join, resolve } from 'path';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, rmSync, writeFileSync } from 'fs';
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
        expect(resolveRepoDir('./src')).toBe(resolve(process.cwd(), 'src'));
    });

    test('honors DIFFSTUDY_REPO env when no explicit path is given', () => {
        process.env.DIFFSTUDY_REPO = process.cwd();
        expect(resolveRepoDir()).toBe(process.cwd());
    });

    test('throws for non-existent paths', () => {
        expect(() => resolveRepoDir('/definitely/not/a/real/path/xyz')).toThrow('is not a folder on this machine.');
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

describe('folder picker listing', () => {
    let scratch: string;

    afterEach(() => {
        if (scratch) rmSync(scratch, { recursive: true, force: true });
    });

    function setup() {
        scratch = realpathSync(mkdtempSync(join(tmpdir(), 'diffstudy-folders-')));
        mkdirSync(join(scratch, 'beta', '.git'), { recursive: true });
        mkdirSync(join(scratch, 'Alpha', 'nested'), { recursive: true });
        mkdirSync(join(scratch, '.hidden'));
        writeFileSync(join(scratch, 'file.txt'), '');
        return scratch;
    }

    test('lists the allowed roots without a path', () => {
        const root = setup();
        const listing = listAllowedFolders(undefined, process.cwd(), [root]);
        expect(listing.path).toBeNull();
        expect(listing.roots).toEqual([realpathSync(process.cwd()), root]);
        expect(listing.folders.map((f) => f.path)).toEqual(listing.roots);
    });

    test('lists visible subfolders, sorted, and flags repositories', () => {
        const root = setup();
        const listing = listAllowedFolders(root, process.cwd(), [root]);
        expect(listing.path).toBe(root);
        expect(listing.parent).toBeNull();
        expect(listing.folders).toEqual([
            { name: 'Alpha', path: join(root, 'Alpha'), repo: false },
            { name: 'beta', path: join(root, 'beta'), repo: true },
        ]);
        expect(listAllowedFolders(join(root, 'Alpha'), process.cwd(), [root]).parent).toBe(root);
    });

    test.skipIf(process.platform === 'win32')('omits a directory link outside the allowed roots', () => {
        const root = setup();
        const outside = mkdtempSync(join(tmpdir(), 'diffstudy-outside-'));
        try {
            mkdirSync(join(outside, '.git'));
            symlinkSync(outside, join(root, 'external'));
            symlinkSync(join(root, 'beta'), join(root, 'internal'));
            const entries = listAllowedFolders(root, process.cwd(), [root]).folders;
            expect(entries.map((entry) => entry.name)).toEqual(['Alpha', 'beta', 'internal']);
            expect(entries.at(-1)?.repo).toBe(true);
        } finally {
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test('refuses folders outside the allowed roots', () => {
        const root = setup();
        expect(() => listAllowedFolders(dirname(root), process.cwd(), [root])).toThrow('not allowed');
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
            expect(() => assertGitRepository(scratch)).toThrow('is not a git repository.');
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });

    test('accepts a real repository', () => {
        expect(() => assertGitRepository(process.cwd())).not.toThrow();
    });
});
