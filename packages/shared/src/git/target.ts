import * as os from 'os';
import * as path from 'path';
import type { GitExtractor } from './extractor';
import type { ParsedDiff } from './parser';

/**
 * Which code a request is about. One vocabulary for every surface:
 * CLI `--staged/--commit/--compare/--base/--head/--direct/--project`,
 * MCP and REST `staged/commit/compare/base/head/direct/project`.
 */
export type DiffTarget =
    | { kind: 'local' }
    | { kind: 'staged' }
    | { kind: 'commit'; commit: string; compare?: string }
    | { kind: 'branch'; base: string; head: string; direct: boolean }
    | { kind: 'project' };

/** Loose input as it arrives from flags, JSON arguments or query strings. */
export interface TargetInput {
    staged?: unknown;
    commit?: unknown;
    compare?: unknown;
    base?: unknown;
    head?: unknown;
    direct?: unknown;
    project?: unknown;
}

export type Surface = 'cli' | 'mcp' | 'web';

export type DiffStudyErrorCode =
    | 'target-conflict'
    | 'target-incomplete'
    | 'ref-not-found'
    | 'not-a-repo'
    | 'repo-not-found'
    | 'repo-not-allowed'
    | 'empty-diff';

/** A user-facing failure: one sentence plus a next step in the surface's own words. */
export class DiffStudyError extends Error {
    readonly code: DiffStudyErrorCode;
    readonly hint?: string;

    constructor(code: DiffStudyErrorCode, message: string, hint?: string) {
        super(message);
        this.name = 'DiffStudyError';
        this.code = code;
        this.hint = hint;
    }

    /** Message and hint on one or two lines. */
    toText(): string {
        return this.hint ? `${this.message}\n${this.hint}` : this.message;
    }
}

function asString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
}

function asFlag(value: unknown): boolean {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
    return false;
}

const OPTION_NAMES: Record<Surface, Record<'staged' | 'commit' | 'compare' | 'base' | 'head' | 'direct' | 'project', string>> = {
    cli: { staged: '--staged', commit: '--commit', compare: '--compare', base: '--base', head: '--head', direct: '--direct', project: '--project' },
    mcp: { staged: 'staged', commit: 'commit', compare: 'compare', base: 'base', head: 'head', direct: 'direct', project: 'project' },
    web: { staged: 'staged', commit: 'commit', compare: 'compare', base: 'base', head: 'head', direct: 'direct', project: 'project' },
};

/**
 * Validate a target. Exactly one of staged / commit / base / project may be
 * set; conflicts and half-specified targets are errors, never fallbacks.
 */
export function parseTarget(input: TargetInput = {}, surface: Surface = 'cli'): DiffTarget {
    const names = OPTION_NAMES[surface];
    const staged = asFlag(input.staged);
    const project = asFlag(input.project);
    const direct = asFlag(input.direct);
    const commit = asString(input.commit);
    const compare = asString(input.compare);
    const base = asString(input.base);
    const head = asString(input.head);

    const chosen = [staged && names.staged, commit && names.commit, base && names.base, project && names.project]
        .filter((name): name is string => Boolean(name));
    if (chosen.length > 1) {
        throw new DiffStudyError(
            'target-conflict',
            `Choose one target, not ${chosen.join(' and ')}.`,
            `Use one of ${names.staged}, ${names.commit}, ${names.base} or ${names.project} (or none for local changes).`,
        );
    }
    if (compare && !commit) {
        throw new DiffStudyError('target-incomplete', `${names.compare} needs ${names.commit}.`, `Example: ${surface === 'cli' ? '--commit abc123 --compare def456' : 'commit: "abc123", compare: "def456"'}`);
    }
    if ((head || direct) && !base) {
        throw new DiffStudyError('target-incomplete', `${head ? names.head : names.direct} needs ${names.base}.`, `Example: ${surface === 'cli' ? '--base main --head feature' : 'base: "main", head: "feature"'}`);
    }

    if (staged) return { kind: 'staged' };
    if (project) return { kind: 'project' };
    if (commit) return compare ? { kind: 'commit', commit, compare } : { kind: 'commit', commit };
    if (base) return { kind: 'branch', base, head: head ?? 'HEAD', direct };
    return { kind: 'local' };
}

export interface TargetDescription {
    /** "Local changes", "Commit abc1234", "Branch main...feature". */
    scope: string;
    /** Filename-safe subject: `local-changes`, `abc1234`, `main-feature`. */
    slug: string;
    /** Git command that shows the same diff (empty for a project). */
    gitCommand: string;
}

function branchRange(target: Extract<DiffTarget, { kind: 'branch' }>): string {
    return `${target.base}${target.direct ? '..' : '...'}${target.head}`;
}

export function describeTarget(target: DiffTarget): TargetDescription {
    switch (target.kind) {
        case 'local':
            return { scope: 'Local changes', slug: 'local-changes', gitCommand: 'git diff' };
        case 'staged':
            return { scope: 'Staged changes', slug: 'staged-changes', gitCommand: 'git diff --cached' };
        case 'commit':
            return target.compare
                ? {
                    scope: `Commits ${target.commit.slice(0, 12)}..${target.compare.slice(0, 12)}`,
                    slug: `${target.commit.slice(0, 7)}-${target.compare.slice(0, 7)}`,
                    gitCommand: `git diff ${target.commit}..${target.compare}`,
                }
                : { scope: `Commit ${target.commit.slice(0, 12)}`, slug: target.commit.slice(0, 7), gitCommand: `git show -m --first-parent ${target.commit}` };
        case 'branch':
            return { scope: `Branch ${branchRange(target)}`, slug: `${target.base}-${target.head}`, gitCommand: `git diff ${branchRange(target)}` };
        case 'project':
            return { scope: 'Whole project', slug: 'project', gitCommand: '' };
    }
}

/** Replace commit refs with short SHAs so saved names stay stable (`HEAD` becomes `a1b2c3d`). */
export async function resolveTargetRefs(extractor: GitExtractor, target: DiffTarget): Promise<DiffTarget> {
    if (target.kind !== 'commit') return target;
    const commit = await extractor.resolveShortRef(target.commit) ?? target.commit;
    const compare = target.compare ? await extractor.resolveShortRef(target.compare) ?? target.compare : undefined;
    return compare ? { kind: 'commit', commit, compare } : { kind: 'commit', commit };
}

/** Arguments that select the same target, for printing follow-up commands. */
export function targetToCliArgs(target: DiffTarget): string[] {
    switch (target.kind) {
        case 'local':
            return [];
        case 'staged':
            return ['--staged'];
        case 'commit':
            return target.compare ? ['--commit', target.commit, '--compare', target.compare] : ['--commit', target.commit];
        case 'branch':
            return [
                '--base', target.base,
                ...(target.head !== 'HEAD' ? ['--head', target.head] : []),
                ...(target.direct ? ['--direct'] : []),
            ];
        case 'project':
            return ['--project'];
    }
}

/** MCP / JSON arguments that select the same target. */
export function targetToArgs(target: DiffTarget): Record<string, string | boolean> {
    switch (target.kind) {
        case 'local':
            return {};
        case 'staged':
            return { staged: true };
        case 'commit':
            return target.compare ? { commit: target.commit, compare: target.compare } : { commit: target.commit };
        case 'branch':
            return { base: target.base, head: target.head, ...(target.direct ? { direct: true } : {}) };
        case 'project':
            return { project: true };
    }
}

export function shellQuote(value: string): string {
    return /^[\w@%+=:,./~-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `diffstudy [-C repo] <command> [target flags]` with shell-safe quoting. */
export function formatCliCommand(command: string, target: DiffTarget, repo?: string): string {
    const parts = ['diffstudy'];
    if (repo) parts.push('-C', shellQuote(repo));
    parts.push(command, ...targetToCliArgs(target).map(shellQuote));
    return parts.join(' ');
}

/** Expand a leading `~` so `~/code/api` works from MCP and HTTP callers too. */
export function expandHome(input: string): string {
    if (input === '~') return os.homedir();
    if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(os.homedir(), input.slice(2));
    return input;
}

const HINTS: Record<'ref' | 'repo' | 'empty', Record<Surface, string>> = {
    ref: {
        cli: 'See recent commits with `diffstudy history`, or branches with `git branch -a`.',
        mcp: 'Call list_commits to see recent commits.',
        web: 'Pick a commit from History or a branch from Branches.',
    },
    repo: {
        cli: 'Run DiffStudy inside a git checkout, or pass one with --repo <path>.',
        mcp: 'Pass repo as the absolute path of a git checkout. If you do not know it, ask the user.',
        web: 'Start DiffStudy from inside a git checkout, or pass ?repo=<path>.',
    },
    empty: {
        cli: 'Try --commit HEAD for the last commit, --base main for a branch, or --project for the whole codebase.',
        mcp: 'Try commit: "HEAD" for the last commit, base: "main" for a branch, or project: true for the whole codebase.',
        web: 'Pick a commit in History, compare branches, or switch to Staged.',
    },
};

/** "No changes in local changes." with a hint for the surface. */
export function emptyDiffError(target: DiffTarget, surface: Surface): DiffStudyError {
    return new DiffStudyError('empty-diff', `No changes in ${describeTarget(target).scope.toLowerCase()}.`, HINTS.empty[surface]);
}

function candidateRefs(target?: DiffTarget): string[] {
    if (!target) return [];
    if (target.kind === 'commit') return [target.commit, target.compare].filter((ref): ref is string => Boolean(ref));
    if (target.kind === 'branch') return [target.base, target.head];
    return [];
}

/**
 * Turn a raw git or filesystem failure into a one-line DiffStudyError.
 * Errors that are already user-facing pass through unchanged.
 */
export function toUserError(error: unknown, context: { target?: DiffTarget; repo?: string; surface: Surface }): Error {
    if (error instanceof DiffStudyError) {
        if (!error.hint && (error.code === 'not-a-repo' || error.code === 'repo-not-found')) {
            return new DiffStudyError(error.code, error.message, HINTS.repo[context.surface]);
        }
        return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    const where = context.repo ? ` in ${context.repo}` : '';

    if (/not a git repository/i.test(message)) {
        const dir = context.repo ?? process.cwd();
        return new DiffStudyError('not-a-repo', `${dir} is not a git repository.`, HINTS.repo[context.surface]);
    }

    if (/unknown revision|bad revision|ambiguous argument|invalid object name|not a valid object name|needed a single revision|bad object/i.test(message)) {
        const ref = candidateRefs(context.target).find((candidate) => message.includes(candidate))
            ?? message.match(/argument '([^'^.]+)/)?.[1]
            ?? candidateRefs(context.target)[0]
            ?? 'that ref';
        return new DiffStudyError('ref-not-found', `Commit or branch '${ref}' not found${where}.`, HINTS.ref[context.surface]);
    }

    if (/^Branch not found: (.+)$/m.test(message)) {
        const ref = message.match(/^Branch not found: (.+)$/m)?.[1] ?? 'that branch';
        return new DiffStudyError('ref-not-found', `Branch '${ref}' not found${where}.`, HINTS.ref[context.surface]);
    }

    return error instanceof Error ? error : new Error(message);
}

/**
 * Load the diffs for a target. Local changes include untracked files.
 * A project target has no diff and returns `[]`.
 */
export async function getTargetDiffs(extractor: GitExtractor, target: DiffTarget, surface: Surface = 'cli'): Promise<ParsedDiff[]> {
    try {
        switch (target.kind) {
            case 'local':
                return await extractor.getLocalDiff({ includeUntracked: true });
            case 'staged':
                return await extractor.getLocalDiff({ staged: true });
            case 'commit':
                return await extractor.getCommitDiff(target.commit, target.compare);
            case 'branch':
                return await extractor.getBranchDiff(target.base, target.head, target.direct ? 'double' : 'triple');
            case 'project':
                return [];
        }
    } catch (error) {
        throw toUserError(error, { target, repo: extractor.repoPath, surface });
    }
}
