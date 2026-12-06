import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { resolve, isAbsolute, relative, delimiter, join, dirname } from 'path';
import { readEnv } from '../env';
import { GitExtractor } from './extractor';
import { DiffStudyError, expandHome } from './target';

/**
 * Resolve a repository directory from an explicit path, the DIFFSTUDY_REPO
 * environment variable (or its deprecated DIFFLEARN_REPO alias), or the current
 * working directory (in that order).
 *
 * This is what makes DiffStudy seamless across many downloaded repos: point it
 * at any local clone without having to `cd` into it first.
 */
export function resolveRepoDir(input?: string): string {
    const candidate = expandHome((input && input.trim()) || readEnv('DIFFSTUDY_REPO') || process.cwd());
    const abs = isAbsolute(candidate) ? candidate : resolve(process.cwd(), candidate);

    if (!existsSync(abs)) {
        throw new DiffStudyError('repo-not-found', `${abs} is not a folder on this machine.`);
    }

    if (!statSync(abs).isDirectory()) {
        throw new DiffStudyError('repo-not-found', `${abs} is not a folder on this machine.`);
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
        throw new DiffStudyError('not-a-repo', `${dir} is not a git repository.`);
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
    const roots = trustedRepoRoots(defaultRepo, allowedRoots);
    const candidate = realpathSync(resolveRepoDir(input ?? roots[0]));

    if (!roots.some((root) => isWithinRoot(candidate, root))) {
        throw new DiffStudyError(
            'repo-not-allowed',
            `Repository path is not allowed: ${candidate}. `
            + 'Add its parent to DIFFSTUDY_ALLOWED_REPO_ROOTS to permit HTTP access.',
        );
    }

    return candidate;
}

/**
 * The real paths an HTTP caller may open: the default repository first, then
 * each configured root (nil reads DIFFSTUDY_ALLOWED_REPO_ROOTS).
 */
function trustedRepoRoots(defaultRepo?: string, allowedRoots?: string[]): string[] {
    const defaultDir = realpathSync(resolveRepoDir(defaultRepo));
    const configuredRoots = allowedRoots
        ?? (readEnv('DIFFSTUDY_ALLOWED_REPO_ROOTS') || '')
            .split(delimiter)
            .map((root) => root.trim())
            .filter(Boolean);
    const roots = [defaultDir];
    for (const root of configuredRoots) {
        const real = realpathSync(resolveRepoDir(root));
        if (!roots.includes(real)) roots.push(real);
    }
    return roots;
}

export interface FolderEntry {
    name: string;
    path: string;
    /** The folder holds a `.git` entry, so it can be opened as a repository. */
    repo: boolean;
}

export interface FolderListing {
    /** The folder listed, or null for the list of allowed roots. */
    path: string | null;
    /** Where "up" leads: a folder, or null for the list of allowed roots. */
    parent: string | null;
    roots: string[];
    folders: FolderEntry[];
    truncated: boolean;
}

/** Upper bound on folders listed at once, so a huge directory stays cheap. */
const MAX_LISTED_FOLDERS = 500;

/**
 * List the subfolders of `input` for the web folder picker. Browsing never
 * leaves the allowed roots; without `input` the roots themselves are listed.
 * Hidden folders are skipped.
 */
export function listAllowedFolders(input?: string, defaultRepo?: string, allowedRoots?: string[]): FolderListing {
    const roots = trustedRepoRoots(defaultRepo, allowedRoots);
    const hasGitMarker = (dir: string) => {
        try {
            return Boolean(lstatSync(join(dir, '.git'), { throwIfNoEntry: false }));
        } catch {
            return false;
        }
    };
    const entry = (dir: string, name: string): FolderEntry => ({
        name, path: dir, repo: hasGitMarker(dir),
    });

    if (!input || !input.trim()) {
        return { path: null, parent: null, roots, folders: roots.map((root) => entry(root, root)), truncated: false };
    }

    const dir = resolveAllowedRepoDir(input, defaultRepo, roots);
    const folders: FolderEntry[] = [];
    let truncated = false;
    const names = readdirSync(dir, { withFileTypes: true })
        .filter((dirent) => !dirent.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    for (const dirent of names) {
        const child = join(dir, dirent.name);
        if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
        let resolved: string;
        try {
            resolved = realpathSync(child);
            if (!roots.some((root) => isWithinRoot(resolved, root)) || !statSync(resolved).isDirectory()) continue;
        } catch {
            continue;
        }
        if (folders.length >= MAX_LISTED_FOLDERS) {
            truncated = true;
            break;
        }
        folders.push({ ...entry(resolved, dirent.name), path: child });
    }

    const up = dirname(dir);
    const parent = up !== dir && roots.some((root) => isWithinRoot(up, root)) ? up : null;
    return { path: dir, parent, roots, folders, truncated };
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
