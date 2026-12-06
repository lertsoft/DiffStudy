import { describe, test, expect, afterEach, beforeEach } from 'bun:test';
import { resetLegacyEnvState, setLegacyNoticeSuppressed } from '../src/env';
import {
    resolveRepoDir,
    resolveAllowedRepoDir,
    getGitExtractor,
    clearGitExtractorCache,
    gitExtractorCacheSize,
    findGitRoot,
    assertGitRepository,
    resolveGitRepoIdentity,
    withRepoMutationLock,
    MAX_CACHED_EXTRACTORS,
    listAllowedFolders,
} from '../src/git/repo';
import { dirname, join, resolve } from 'path';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, rmSync, writeFileSync } from 'fs';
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
        const subdir = existsSync(join(process.cwd(), 'src')) ? 'src' : 'packages/shared';
        expect(resolveRepoDir(`./${subdir}`)).toBe(resolve(process.cwd(), subdir));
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

/**
 * Losing these on upgrade would make a server reject repositories it previously
 * served, so the deprecated names stay wired up.
 */
describe('deprecated DiffLearn repo variables', () => {
    const MANAGED = [
        'DIFFSTUDY_REPO',
        'DIFFLEARN_REPO',
        'DIFFSTUDY_ALLOWED_REPO_ROOTS',
        'DIFFLEARN_ALLOWED_REPO_ROOTS',
    ];

    beforeEach(() => {
        for (const name of MANAGED) delete process.env[name];
        resetLegacyEnvState();
        setLegacyNoticeSuppressed(true);
    });

    afterEach(() => {
        for (const name of MANAGED) delete process.env[name];
        resetLegacyEnvState();
    });

    test('DIFFLEARN_REPO still selects the default repository', () => {
        process.env.DIFFLEARN_REPO = process.cwd();
        expect(resolveRepoDir()).toBe(process.cwd());
    });

    test('DIFFSTUDY_REPO wins when both are set', () => {
        process.env.DIFFLEARN_REPO = '/definitely/not/a/real/path/xyz';
        process.env.DIFFSTUDY_REPO = process.cwd();
        expect(resolveRepoDir()).toBe(process.cwd());
    });

    test('DIFFLEARN_ALLOWED_REPO_ROOTS still widens HTTP access', () => {
        process.env.DIFFLEARN_ALLOWED_REPO_ROOTS = '/tmp';
        expect(resolveAllowedRepoDir('/tmp', process.cwd())).toBe(realpathSync('/tmp'));
    });

    test('DIFFSTUDY_ALLOWED_REPO_ROOTS wins when both are set', () => {
        process.env.DIFFLEARN_ALLOWED_REPO_ROOTS = '/tmp';
        process.env.DIFFSTUDY_ALLOWED_REPO_ROOTS = process.cwd();
        expect(() => resolveAllowedRepoDir('/tmp', process.cwd())).toThrow('not allowed');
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
        expect(findGitRoot(join(import.meta.dir, '../src/git'))).toBe(root);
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

describe('repository mutation lock', () => {
    test('serializes overlapping mutations on the same repository while allowing distinct repos in parallel', async () => {
        const scratch = mkdtempSync(join(tmpdir(), 'diffstudy-lock-'));
        const repoA = join(scratch, 'a');
        const repoB = join(scratch, 'b');
        mkdirSync(repoA);
        mkdirSync(repoB);

        const events: string[] = [];
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

        try {
            const firstA = withRepoMutationLock(repoA, async () => {
                events.push('a1:start');
                await firstGate;
                events.push('a1:end');
                return 'a1';
            });
            const secondA = withRepoMutationLock(repoA, async () => {
                events.push('a2:start');
                events.push('a2:end');
                return 'a2';
            });
            const firstB = withRepoMutationLock(repoB, async () => {
                events.push('b1:run');
                return 'b1';
            });

            // Repo B completes without waiting on Repo A; Repo A's second task waits for firstA
            expect(await firstB).toBe('b1');
            expect(events).toEqual(['a1:start', 'b1:run']);

            releaseFirst();
            expect(await Promise.all([firstA, secondA])).toEqual(['a1', 'a2']);
            expect(events).toEqual(['a1:start', 'b1:run', 'a1:end', 'a2:start', 'a2:end']);
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });

    test('serializes mutations across a repository root, nested subdirectories, and linked worktrees', async () => {
        const scratch = mkdtempSync(join(tmpdir(), 'diffstudy-git-lock-'));
        const repoRoot = join(scratch, 'main-repo');
        const subDir = join(repoRoot, 'packages', 'nested');
        const worktreeDir = join(scratch, 'linked-wt');
        mkdirSync(subDir, { recursive: true });

        const runGit = (cwd: string, args: string[]) => {
            const proc = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
            if (proc.exitCode !== 0) {
                throw new Error(`git ${args.join(' ')} failed: ${new TextDecoder().decode(proc.stderr)}`);
            }
        };

        try {
            runGit(repoRoot, ['init']);
            writeFileSync(join(repoRoot, 'README.md'), 'hello\n');
            runGit(repoRoot, ['add', 'README.md']);
            runGit(repoRoot, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);
            runGit(repoRoot, ['worktree', 'add', '-b', 'wt-branch', worktreeDir]);

            const rootId = resolveGitRepoIdentity(repoRoot);
            expect(resolveGitRepoIdentity(subDir)).toBe(rootId);
            expect(resolveGitRepoIdentity(worktreeDir)).toBe(rootId);

            const events: string[] = [];
            let releaseRoot!: () => void;
            const rootGate = new Promise<void>((resolve) => { releaseRoot = resolve; });

            const fromRoot = withRepoMutationLock(repoRoot, async () => {
                events.push('root:start');
                await rootGate;
                events.push('root:end');
            });
            const fromSub = withRepoMutationLock(subDir, async () => {
                events.push('sub:run');
            });
            const fromWorktree = withRepoMutationLock(worktreeDir, async () => {
                events.push('wt:run');
            });

            await Promise.resolve();
            await Promise.resolve();
            expect(events).toEqual(['root:start']);

            releaseRoot();
            await Promise.all([fromRoot, fromSub, fromWorktree]);
            expect(events).toEqual(['root:start', 'root:end', 'sub:run', 'wt:run']);
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });
});
