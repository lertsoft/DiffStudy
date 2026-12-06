import * as fs from 'fs';
import * as path from 'path';
import { simpleGit, SimpleGit } from 'simple-git';
import { DiffParser, ParsedDiff } from './parser';

export interface DiffOptions {
    staged?: boolean;
    context?: number;
    /** Also return untracked files as new-file diffs (unstaged view only). */
    includeUntracked?: boolean;
}

/** Untracked files larger than this are listed without their contents. */
export const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
/**
 * Upper bound on untracked files read per call, so a missing .gitignore cannot
 * stall a diff. Files past it are still listed, marked `contentOmitted: 'file-limit'`.
 */
export const MAX_UNTRACKED_FILES = 300;

function isInside(root: string, candidate: string): boolean {
    return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** `O_NOFOLLOW` where the platform has it, so opening a path never follows a final symlink. */
const OPEN_NO_FOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

export interface CommitInfo {
    hash: string;
    date: string;
    message: string;
    author: string;
    files: string[];
    /** First parent; absent for a root commit. */
    parent?: string;
}

export interface BranchInfo {
    name: string;
    current: boolean;
    commit: string;
}

export type BranchKind = 'local' | 'remote';
export type BranchDiffMode = 'triple' | 'double';

export interface BranchEntry {
    name: string;
    ref: string;
    kind: BranchKind;
    current: boolean;
    remote: string | null;
    localName: string;
    needsLocalization: boolean;
    commit: string;
}

export interface EnsureBranchResult {
    input: string;
    resolvedLocalBranch: string;
    localized: boolean;
    wasRemote: boolean;
    remoteRef: string | null;
    message?: string;
}

export interface SwitchBranchOptions {
    autoStash?: boolean;
}

export interface SwitchBranchResult {
    previousBranch: string;
    currentBranch: string;
    stashCreated: boolean;
    stashMessage: string | null;
    localizedBranch: string | null;
    messages: string[];
}

/** Hunk fields for a new file made of `lines` (no hunk for an empty file). */
function addedLines(lines: string[]): Pick<ParsedDiff, 'hunks' | 'additions'> {
    if (lines.length === 0) return { hunks: [], additions: 0 };
    return {
        hunks: [{
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: lines.length,
            header: `@@ -0,0 +1,${lines.length} @@`,
            lines: lines.map((content, index) => ({ type: 'add' as const, content, newLineNumber: index + 1 })),
        }],
        additions: lines.length,
    };
}

export class GitExtractor {
    private git: SimpleGit;
    private parser: DiffParser;
    readonly repoPath: string;

    constructor(repoPath: string = process.cwd()) {
        this.repoPath = repoPath;
        // maxConcurrentProcesses keeps parallel git calls (branches + history +
        // diff on dashboard load) from spawning an unbounded number of children.
        this.git = simpleGit({
            baseDir: repoPath,
            maxConcurrentProcesses: 6,
            trimmed: false,
        });
        this.parser = new DiffParser();
    }

    private normalizeBranchDiffMode(mode?: BranchDiffMode): BranchDiffMode {
        return mode === 'double' ? 'double' : 'triple';
    }

    private getBranchRange(base: string, target: string, mode?: BranchDiffMode): string {
        return this.normalizeBranchDiffMode(mode) === 'double'
            ? `${base}..${target}`
            : `${base}...${target}`;
    }

    private findBranchEntry(branchRef: string, branches: BranchEntry[]): BranchEntry | undefined {
        const trimmed = branchRef.trim();
        if (!trimmed) return undefined;

        return branches.find((branch) => {
            if (branch.name === trimmed || branch.ref === trimmed) return true;
            if (branch.kind === 'local' && `refs/heads/${branch.name}` === trimmed) return true;
            if (branch.kind === 'remote' && `refs/remotes/${branch.name}` === trimmed) return true;
            return false;
        });
    }

    /**
     * Get local uncommitted changes (working directory vs HEAD)
     */
    async getLocalDiff(options: DiffOptions = {}): Promise<ParsedDiff[]> {
        const { staged = false, context = 3, includeUntracked = false } = options;

        const args = [`-U${context}`];

        let rawDiff: string;
        if (staged) {
            rawDiff = await this.git.diff(['--cached', ...args]);
        } else {
            rawDiff = await this.git.diff(args);
        }

        const diffs = this.parser.parse(rawDiff);
        if (staged || !includeUntracked) return diffs;
        return [...diffs, ...await this.getUntrackedDiffs()];
    }

    /**
     * Untracked, non-ignored files as new-file diffs. Binary and very large
     * files keep only their header so they still show up in the file list.
     */
    async getUntrackedDiffs(): Promise<ParsedDiff[]> {
        const output = await this.git.raw(['ls-files', '--others', '--exclude-standard', '-z']);
        const files = output.split('\0').filter(Boolean);
        const diffs: ParsedDiff[] = [];
        let root: string;
        try {
            root = fs.realpathSync(this.repoPath);
        } catch {
            return diffs;
        }

        let read = 0;
        for (const file of files) {
            const base: ParsedDiff = {
                oldFile: file,
                newFile: file,
                hunks: [],
                isBinary: false,
                isNew: true,
                isDeleted: false,
                isRenamed: false,
                additions: 0,
                deletions: 0,
                untracked: true,
            };

            if (read >= MAX_UNTRACKED_FILES) {
                diffs.push({ ...base, contentOmitted: 'file-limit' });
                continue;
            }
            read += 1;

            const entry = this.readUntrackedFile(root, file);
            if (entry === null) continue;
            if (entry.kind === 'symlink') {
                // Git records a symlink as its target path, never the contents it points to.
                diffs.push({ ...base, isSymlink: true, ...addedLines([entry.target]) });
            } else if (entry.kind === 'too-large') {
                diffs.push({ ...base, contentOmitted: 'too-large' });
            } else if (entry.buffer.subarray(0, 8000).includes(0)) {
                diffs.push({ ...base, isBinary: true });
            } else {
                const lines = entry.buffer.toString('utf-8').split('\n');
                if (lines[lines.length - 1] === '') lines.pop();
                diffs.push({ ...base, ...addedLines(lines) });
            }
        }

        return diffs;
    }

    /**
     * Read one untracked path without ever leaving the repository: the parent
     * directory must resolve inside it, a final symlink is reported as a link,
     * and the file is opened with O_NOFOLLOW and checked on the open handle.
     */
    private readUntrackedFile(root: string, file: string):
        | { kind: 'symlink'; target: string }
        | { kind: 'too-large' }
        | { kind: 'file'; buffer: Buffer }
        | null {
        const absolute = path.resolve(root, file);
        try {
            if (!isInside(root, absolute)) return null;
            if (!isInside(root, fs.realpathSync(path.dirname(absolute)))) return null;
            const link = fs.lstatSync(absolute);
            if (link.isSymbolicLink()) return { kind: 'symlink', target: fs.readlinkSync(absolute) };
            if (!link.isFile()) return null;

            const fd = fs.openSync(absolute, OPEN_NO_FOLLOW);
            try {
                const stat = fs.fstatSync(fd);
                if (!stat.isFile()) return null;
                if (stat.size > MAX_UNTRACKED_FILE_BYTES) return { kind: 'too-large' };
                return { kind: 'file', buffer: fs.readFileSync(fd) };
            } finally {
                fs.closeSync(fd);
            }
        } catch {
            return null;
        }
    }

    /** Short SHA for a ref, or `null` when git does not know it. */
    async resolveShortRef(ref: string): Promise<string | null> {
        try {
            const sha = (await this.git.raw(['rev-parse', '--short', '--verify', '--quiet', `${ref}^{commit}`])).trim();
            return sha || null;
        } catch {
            return null;
        }
    }

    /** First line of a commit's message, or `null` when unavailable. */
    async getCommitSubject(ref: string): Promise<string | null> {
        try {
            const subject = (await this.git.raw(['log', '-1', '--format=%s', ref])).trim();
            return subject || null;
        } catch {
            return null;
        }
    }

    /**
     * Get all local changes (both staged and unstaged)
     */
    async getAllLocalChanges(): Promise<{ staged: ParsedDiff[]; unstaged: ParsedDiff[] }> {
        const [staged, unstaged] = await Promise.all([
            this.getLocalDiff({ staged: true }),
            this.getLocalDiff({ staged: false }),
        ]);

        return { staged, unstaged };
    }

    /**
     * Get diff between two commits
     */
    async getCommitDiff(commit1: string, commit2?: string): Promise<ParsedDiff[]> {
        if (commit2) return this.parser.parse(await this.git.diff([`${commit1}..${commit2}`]));
        return this.parser.parse(await this.git.raw(await this.commitPatchArgs(commit1)));
    }

    /**
     * `diff-tree` arguments for what one commit changed. A merge is shown as
     * what it brought into the branch: the diff against its first parent.
     * (Plain diff-tree prints no patch for a merge, and `-m` prints one per
     * parent; `--diff-merges` would do it but needs git 2.31+.) `--root`
     * shows a first commit as additions instead of failing on `sha^`.
     */
    private async commitPatchArgs(commit: string, paths: string[] = []): Promise<string[]> {
        const parents = (await this.git.raw(['rev-list', '--parents', '-n', '1', `${commit}^{commit}`])).trim().split(/\s+/).slice(1);
        const range = parents.length > 1 ? [parents[0], commit] : ['--root', commit];
        return ['diff-tree', '-p', '-M', '--no-commit-id', '-U3', ...range, ...(paths.length ? ['--', ...paths] : [])];
    }

    /**
     * Get diff between two branches
     */
    async getBranchDiff(base: string, target: string, mode?: BranchDiffMode): Promise<ParsedDiff[]> {
        const rawDiff = await this.git.diff([this.getBranchRange(base, target, mode)]);
        return this.parser.parse(rawDiff);
    }

    /**
     * Get diff for a specific file
     */
    async getFileDiff(filePath: string, commit?: string): Promise<ParsedDiff[]> {
        let rawDiff: string;
        if (commit) {
            rawDiff = await this.git.raw(await this.commitPatchArgs(commit, [filePath]));
        } else {
            rawDiff = await this.git.diff(['--', filePath]);
        }
        return this.parser.parse(rawDiff);
    }

    /**
     * Get recent commit history
     */
    async getCommitHistory(limit: number = 20): Promise<CommitInfo[]> {
        const [log, parentList] = await Promise.all([
            this.git.log({ maxCount: limit, '--stat': null }),
            this.git.raw(['rev-list', '--parents', `--max-count=${limit}`, 'HEAD']).catch(() => ''),
        ]);
        const parents = new Map(parentList.split('\n').map((line) => line.trim().split(/\s+/)).filter((ids) => ids[0]).map((ids) => [ids[0], ids[1]]));

        return log.all.map(commit => {
            const parent = parents.get(commit.hash);
            return {
                hash: commit.hash,
                date: commit.date,
                message: commit.message,
                author: commit.author_name,
                files: commit.diff?.files.map(f => f.file) || [],
                ...(parent ? { parent } : {}),
            };
        });
    }

    /**
     * Get detailed branch list (local and remote)
     */
    async getBranchesDetailed(): Promise<BranchEntry[]> {
        const currentBranch = await this.getCurrentBranch().catch(() => '');
        const output = await this.git.raw([
            'for-each-ref',
            '--format=%(refname)%09%(refname:short)%09%(objectname)',
            'refs/heads',
            'refs/remotes',
        ]);

        const localBranches = new Map<string, BranchEntry>();
        const remoteBranches: BranchEntry[] = [];

        for (const line of output.split('\n')) {
            if (!line.trim()) continue;

            const [ref, shortName, commit] = line.split('\t');
            if (!ref || !shortName) continue;
            if (shortName.endsWith('/HEAD')) continue;

            if (ref.startsWith('refs/heads/')) {
                localBranches.set(shortName, {
                    name: shortName,
                    ref,
                    kind: 'local',
                    current: shortName === currentBranch,
                    remote: null,
                    localName: shortName,
                    needsLocalization: false,
                    commit: commit || '',
                });
                continue;
            }

            if (!ref.startsWith('refs/remotes/')) {
                continue;
            }

            const slashIndex = shortName.indexOf('/');
            if (slashIndex < 0) continue;

            const remote = shortName.slice(0, slashIndex);
            const localName = shortName.slice(slashIndex + 1);
            if (!localName) continue;

            remoteBranches.push({
                name: shortName,
                ref,
                kind: 'remote',
                current: false,
                remote,
                localName,
                needsLocalization: false,
                commit: commit || '',
            });
        }

        const localNames = new Set(localBranches.keys());
        const normalizedRemotes = remoteBranches.map((branch) => ({
            ...branch,
            needsLocalization: !localNames.has(branch.localName),
        }));

        const sortedLocals = [...localBranches.values()].sort((a, b) => a.name.localeCompare(b.name));
        const sortedRemotes = normalizedRemotes.sort((a, b) => a.name.localeCompare(b.name));

        return [...sortedLocals, ...sortedRemotes];
    }

    /**
     * Resolve refs that already exist locally without mutating the repository
     * or fetching from any remote. Returns `null` for any ref that is remote or
     * not found so callers can fall back to `ensureLocalBranch` under a lock.
     */
    async resolveLocalBranches(branchRefs: string[]): Promise<Array<EnsureBranchResult | null>> {
        const branches = await this.getBranchesDetailed();
        return branchRefs.map((branchRef) => {
            const selected = this.findBranchEntry(branchRef, branches);
            if (!selected || selected.kind !== 'local') {
                return null;
            }
            return {
                input: branchRef,
                resolvedLocalBranch: selected.name,
                localized: false,
                wasRemote: false,
                remoteRef: null,
            };
        });
    }

    /**
     * Ensure selected branch is available locally.
     */
    async ensureLocalBranch(branchRef: string): Promise<EnsureBranchResult> {
        const branches = await this.getBranchesDetailed();
        const selected = this.findBranchEntry(branchRef, branches);

        if (!selected) {
            throw new Error(`Branch not found: ${branchRef}`);
        }

        if (selected.kind === 'local') {
            return {
                input: branchRef,
                resolvedLocalBranch: selected.name,
                localized: false,
                wasRemote: false,
                remoteRef: null,
            };
        }

        const remote = selected.remote;
        if (!remote) {
            throw new Error(`Remote name missing for branch: ${selected.name}`);
        }

        await this.git.fetch(remote, selected.localName);

        const localSet = new Set(branches.filter((b) => b.kind === 'local').map((b) => b.name));
        let localized = false;

        if (!localSet.has(selected.localName)) {
            try {
                await this.git.raw(['branch', '--track', selected.localName, `${remote}/${selected.localName}`]);
                localized = true;
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (!message.includes('already exists')) {
                    throw error;
                }
            }
        }

        const action = localized ? 'created a local tracking branch' : 'resolved to local branch';
        const message = `DiffStudy fetched ${selected.name} and ${action} ${selected.localName} for comparison and learning.`;

        return {
            input: branchRef,
            resolvedLocalBranch: selected.localName,
            localized,
            wasRemote: true,
            remoteRef: selected.name,
            message,
        };
    }

    /**
     * Switch current working branch.
     */
    async switchBranch(branchRef: string, options: SwitchBranchOptions = {}): Promise<SwitchBranchResult> {
        const autoStash = options.autoStash ?? true;
        const previousBranch = await this.getCurrentBranch();
        const ensured = await this.ensureLocalBranch(branchRef);

        const messages: string[] = [];
        if (ensured.message) {
            messages.push(ensured.message);
        }

        let stashCreated = false;
        let stashMessage: string | null = null;

        if (autoStash) {
            const status = await this.git.status();
            if (!status.isClean()) {
                stashMessage = `DiffStudy auto-stash before switching to ${ensured.resolvedLocalBranch} at ${new Date().toISOString()}`;
                const output = await this.git.raw(['stash', 'push', '-u', '-m', stashMessage]);
                if (!output.includes('No local changes to save')) {
                    stashCreated = true;
                    messages.push(`Created stash: ${stashMessage}`);
                }
            }
        }

        await this.git.checkout(ensured.resolvedLocalBranch);
        const currentBranch = await this.getCurrentBranch();
        messages.push(`Switched from ${previousBranch} to ${currentBranch}.`);

        return {
            previousBranch,
            currentBranch,
            stashCreated,
            stashMessage,
            localizedBranch: ensured.localized ? ensured.resolvedLocalBranch : null,
            messages,
        };
    }

    /**
     * Get list of local branches
     */
    async getBranches(): Promise<BranchInfo[]> {
        const branches = await this.git.branchLocal();

        return branches.all.map(name => ({
            name,
            current: name === branches.current,
            commit: branches.branches[name]?.commit || '',
        }));
    }

    /**
     * Get current branch name
     */
    async getCurrentBranch(): Promise<string> {
        const branches = await this.git.branch();
        return branches.current;
    }

    /**
     * Check if directory is a git repository
     */
    async isRepo(): Promise<boolean> {
        try {
            await this.git.status();
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Get raw diff string (for direct LLM consumption)
     */
    async getRawDiff(type: 'local' | 'staged' | 'commit' | 'branch', options?: {
        commit1?: string;
        commit2?: string;
        branch1?: string;
        branch2?: string;
        branchMode?: BranchDiffMode;
    }): Promise<string> {
        switch (type) {
            case 'local':
                return this.git.diff();
            case 'staged':
                return this.git.diff(['--cached']);
            case 'commit':
                if (!options?.commit1) throw new Error('commit1 is required');
                const range = options.commit2
                    ? `${options.commit1}..${options.commit2}`
                    : `${options.commit1}^..${options.commit1}`;
                return this.git.diff([range]);
            case 'branch':
                if (!options?.branch1 || !options?.branch2) {
                    throw new Error('branch1 and branch2 are required');
                }
                return this.git.diff([this.getBranchRange(options.branch1, options.branch2, options.branchMode)]);
            default:
                throw new Error(`Unknown diff type: ${type}`);
        }
    }
}
