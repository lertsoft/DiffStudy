import { existsSync, readFileSync, realpathSync, statSync } from 'fs';
import { resolve, isAbsolute, relative, delimiter, join, dirname } from 'path';
import { readEnv } from '../env';
import { GitExtractor } from './extractor';

/**
 * Resolve a repository directory from an explicit path, the DIFFSTUDY_REPO
 * environment variable (or its deprecated DIFFLEARN_REPO alias), or the current
 * working directory (in that order).
 *
 * This is what makes DiffStudy seamless across many downloaded repos: point it
 * at any local clone without having to `cd` into it first.
 */
export function resolveRepoDir(input?: string): string {
    const candidate = (input && input.trim()) || readEnv('DIFFSTUDY_REPO') || process.cwd();
    const abs = isAbsolute(candidate) ? candidate : resolve(process.cwd(), candidate);

    if (!existsSync(abs)) {
        throw new Error(`Repository path does not exist: ${abs}`);
    }

    if (!statSync(abs).isDirectory()) {
        throw new Error(`Repository path is not a directory: ${abs}`);
    }

    return abs;
}

/**
 * Walk up from `dir` looking for a `.git` entry. Matches both normal clones
 * (a `.git` directory) and worktrees/submodules (a `.git` file).
 */
export function findGitRoot(dir: string): string | null {
    let current = resolve(dir);

    for (;;) {
        if (existsSync(join(current, '.git'))) return current;
        const parent = dirname(current);
        if (parent === current) return null;
        current = parent;
    }
}

/**
 * Fail early with a readable message when a path exists but is not part of a
 * repository, instead of letting git commands fail opaquely later on.
 */
export function assertGitRepository(dir: string): void {
    if (!findGitRoot(dir)) {
        throw new Error(`Not a git repository (or any parent directory): ${dir}`);
    }
}

function isWithinRoot(candidate: string, root: string): boolean {
    const rel = relative(root, candidate);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Resolve a repository selected by an HTTP caller and ensure it is inside an
 * explicitly trusted root. The default repository is always trusted;
 * additional roots can be configured with DIFFSTUDY_ALLOWED_REPO_ROOTS using
 * the platform path delimiter (`:` on macOS/Linux, `;` on Windows).
 */
export function resolveAllowedRepoDir(
    input?: string,
    defaultRepo?: string,
    allowedRoots?: string[],
): string {
    const defaultDir = realpathSync(resolveRepoDir(defaultRepo));
    const candidate = realpathSync(resolveRepoDir(input ?? defaultDir));
    const configuredRoots = allowedRoots
        ?? (readEnv('DIFFSTUDY_ALLOWED_REPO_ROOTS') || '')
            .split(delimiter)
            .map((root) => root.trim())
            .filter(Boolean);
    const roots = [defaultDir, ...configuredRoots.map((root) => realpathSync(resolveRepoDir(root)))];

    if (!roots.some((root) => isWithinRoot(candidate, root))) {
        throw new Error(
            `Repository path is not allowed: ${candidate}. `
            + 'Add its parent to DIFFSTUDY_ALLOWED_REPO_ROOTS to permit HTTP access.',
        );
    }

    return candidate;
}

/**
 * Upper bound on cached extractors. Each one owns a simple-git process pool,
 * and an HTTP caller can name any repo under the allowed roots, so the cache
 * has to be bounded rather than growing with the number of paths requested.
 */
export const MAX_CACHED_EXTRACTORS = 32;

const extractorCache = new Map<string, GitExtractor>();

/**
 * Get a cached GitExtractor for the given repo path. Reusing extractors keeps
 * simple-git's process pool warm and avoids re-resolving the same repo across
 * requests (API/MCP servers frequently hit the same handful of repos). The
 * cache evicts least-recently-used entries once it is full.
 */
export function getGitExtractor(repo?: string): GitExtractor {
    const dir = resolveRepoDir(repo);

    const cached = extractorCache.get(dir);
    if (cached) {
        // Re-insert so Map iteration order stays least-recently-used first.
        extractorCache.delete(dir);
        extractorCache.set(dir, cached);
        return cached;
    }

    const extractor = new GitExtractor(dir);
    extractorCache.set(dir, extractor);

    while (extractorCache.size > MAX_CACHED_EXTRACTORS) {
        const oldest = extractorCache.keys().next().value;
        if (oldest === undefined) break;
        extractorCache.delete(oldest);
    }

    return extractor;
}

/** Number of currently cached extractors (primarily for tests). */
export function gitExtractorCacheSize(): number {
    return extractorCache.size;
}

/** Clear the extractor cache (primarily for tests). */
export function clearGitExtractorCache(): void {
    extractorCache.clear();
}

/**
 * Resolve a canonical identity string for the Git repository owning `repoDir`
 * so the repo root, any nested subdirectory, symlinks, and linked worktrees
 * sharing refs/stash map to the same lock key. Falls back to the canonical
 * directory path when `repoDir` is not inside a Git repository.
 */
export function resolveGitRepoIdentity(repoDir: string): string {
    const resolved = realpathSync(resolveRepoDir(repoDir));
    const gitRoot = findGitRoot(resolved);
    if (!gitRoot) return resolved;

    const dotGit = join(gitRoot, '.git');
    try {
        const dotGitStat = statSync(dotGit);
        if (dotGitStat.isDirectory()) {
            return realpathSync(dotGit);
        }
        if (dotGitStat.isFile()) {
            const content = readFileSync(dotGit, 'utf-8');
            const match = /^gitdir:\s*(.+)$/m.exec(content);
            if (match?.[1]) {
                const gitDir = resolve(gitRoot, match[1].trim());
                const commonDirFile = join(gitDir, 'commondir');
                if (existsSync(commonDirFile) && statSync(commonDirFile).isFile()) {
                    const commonRel = readFileSync(commonDirFile, 'utf-8').trim();
                    if (commonRel) {
                        return realpathSync(resolve(gitDir, commonRel));
                    }
                }
                return realpathSync(gitDir);
            }
        }
    } catch {
        return realpathSync(gitRoot);
    }

    return realpathSync(gitRoot);
}

const repoMutationQueues = new Map<string, Promise<void>>();

/**
 * Serialize mutating git operations (branch switches, auto-stashing, local
 * tracking branch creation) per canonical Git repository identity so concurrent
 * HTTP requests cannot interleave working-tree or ref mutations on the same
 * repository even when addressed via subdirectories, symlinks, or worktrees.
 */
export async function withRepoMutationLock<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
    const key = resolveGitRepoIdentity(repoDir);
    const previous = repoMutationQueues.get(key) ?? Promise.resolve();

    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    const tail = previous.then(() => current);
    repoMutationQueues.set(key, tail);

    await previous;
    try {
        return await fn();
    } finally {
        release();
        if (repoMutationQueues.get(key) === tail) {
            repoMutationQueues.delete(key);
        }
    }
}
