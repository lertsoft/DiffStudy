/**
 * Prev/next neighbor resolution for hosted change pages.
 *
 * Each kind walks a sibling list (PRs, commits, branches) and returns links
 * the client can render as a stepper without re-fetching the diff.
 */

import type { BranchSummary, CommitSummary, PullSummary } from './github';
import { routeToPath, type CompareRoute, type CommitRoute, type PullRoute } from './routes';

export interface NeighborLink {
    path: string;
    label: string;
    title: string;
}

export interface Neighbors {
    kind: 'pull' | 'commit' | 'branch';
    context: { label: string; path: string };
    index: number | null;
    total: number;
    /** Toward the top of the list (newer / higher index). */
    prev: NeighborLink | null;
    /** Toward the bottom of the list (older / lower index). */
    next: NeighborLink | null;
}

function pullPath(route: Pick<PullRoute, 'owner' | 'repo' | 'number'>): string {
    return routeToPath({ kind: 'pull', owner: route.owner, repo: route.repo, number: route.number });
}

function commitPath(route: Pick<CommitRoute, 'owner' | 'repo' | 'sha'>): string {
    return routeToPath({ kind: 'commit', owner: route.owner, repo: route.repo, sha: route.sha });
}

function comparePath(route: Pick<CompareRoute, 'owner' | 'repo' | 'base' | 'head' | 'separator'>): string {
    return routeToPath({
        kind: 'compare',
        owner: route.owner,
        repo: route.repo,
        base: route.base,
        head: route.head,
        separator: route.separator,
    });
}

function encodeRefPath(ref: string): string {
    return ref.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

/**
 * Resolve prev/next for a pull request within a listing.
 *
 * Lists are sorted by `updated` descending, so index 0 is the most recently
 * updated PR. "prev" moves toward index 0; "next" moves toward higher indices.
 */
export function resolvePullNeighbors(
    owner: string,
    repo: string,
    currentNumber: number,
    pulls: PullSummary[],
): Neighbors {
    const repoPath = `/${owner}/${repo}`;
    const index = pulls.findIndex((p) => p.number === currentNumber);

    const makeLink = (pull: PullSummary): NeighborLink => ({
        path: pullPath({ owner, repo, number: pull.number }),
        label: `#${pull.number}`,
        title: pull.title,
    });

    return {
        kind: 'pull',
        context: { label: 'Pull requests', path: repoPath },
        index: index >= 0 ? index + 1 : null,
        total: pulls.length,
        prev: index > 0 ? makeLink(pulls[index - 1]) : null,
        next: index >= 0 && index < pulls.length - 1 ? makeLink(pulls[index + 1]) : null,
    };
}

/**
 * Default PR list state: open PRs use `open`, merged/closed use `all`.
 */
export function defaultPullListState(pull: Pick<PullSummary, 'state' | 'isMerged'>): 'open' | 'closed' | 'all' {
    if (pull.isMerged || pull.state === 'closed') return 'all';
    return 'open';
}

/**
 * Resolve prev/next for a commit within the default-branch listing.
 *
 * Commits are newest-first. When the current commit is outside the fetched
 * window, or is its last entry, `next` falls back to `parents[0]` (one step
 * toward the root). The list is bounded by `maxNeighborScan`, so its last entry
 * is a scan boundary rather than the end of history: stopping there would strand
 * the visitor even though the parent SHA names exactly where to go next.
 */
export function resolveCommitNeighbors(
    owner: string,
    repo: string,
    currentSha: string,
    commits: CommitSummary[],
    parents: string[] = [],
): Neighbors {
    const repoPath = `/${owner}/${repo}?tab=commits`;
    const normalized = currentSha.toLowerCase();
    const index = commits.findIndex((c) => c.sha.toLowerCase() === normalized);

    const makeLink = (commit: CommitSummary): NeighborLink => ({
        path: commitPath({ owner, repo, sha: commit.sha }),
        label: commit.shortSha,
        title: commit.title || (commit.message.split('\n', 1)[0] ?? ''),
    });

    const atScanBoundary = index >= 0 && index === commits.length - 1;

    let next: NeighborLink | null = null;
    if (index >= 0 && index < commits.length - 1) {
        next = makeLink(commits[index + 1]);
    } else if ((index < 0 || atScanBoundary) && parents.length > 0) {
        const parentSha = parents[0];
        next = {
            path: commitPath({ owner, repo, sha: parentSha }),
            label: parentSha.slice(0, 7),
            title: 'Parent commit',
        };
    }

    return {
        kind: 'commit',
        context: { label: 'Commits', path: repoPath },
        index: index >= 0 ? index + 1 : null,
        total: commits.length,
        prev: index > 0 ? makeLink(commits[index - 1]) : null,
        next,
    };
}

/**
 * Resolve prev/next for a branch comparison within the branch listing.
 */
export function resolveBranchNeighbors(
    owner: string,
    repo: string,
    base: string,
    head: string,
    branches: BranchSummary[],
    separator: '...' | '..' = '...',
): Neighbors {
    const repoPath = `/${owner}/${repo}?tab=branches`;
    const index = branches.findIndex((b) => b.name === head);

    const makeLink = (branch: BranchSummary): NeighborLink => ({
        path: comparePath({ owner, repo, base, head: branch.name, separator }),
        label: branch.name,
        title: `Compare ${base}...${branch.name}`,
    });

    return {
        kind: 'branch',
        context: { label: 'Branches', path: repoPath },
        index: index >= 0 ? index + 1 : null,
        total: branches.length,
        prev: index > 0 ? makeLink(branches[index - 1]) : null,
        next: index >= 0 && index < branches.length - 1 ? makeLink(branches[index + 1]) : null,
    };
}

/** Encode a ref for use in compare URLs (re-export for server use). */
export { encodeRefPath };
