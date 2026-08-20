import { describe, test, expect } from 'bun:test';
import {
    defaultPullListState,
    resolveBranchNeighbors,
    resolveCommitNeighbors,
    resolvePullNeighbors,
} from '../src/neighbors';
import type { BranchSummary, CommitSummary, PullSummary } from '../src/github';

const OWNER = 'owner';
const REPO = 'repo';

function pull(number: number, title: string, state: 'open' | 'closed' = 'open', isMerged = false): PullSummary {
    return {
        number,
        title,
        body: null,
        state,
        isDraft: false,
        isMerged,
        authorLogin: 'dev',
        authorAvatarUrl: null,
        baseRef: 'main',
        baseSha: 'b'.repeat(40),
        headRef: 'feature',
        headSha: 'a'.repeat(40),
        headRepoFullName: `${OWNER}/${REPO}`,
        changedFiles: 1,
        additions: 1,
        deletions: 0,
        commits: 1,
        labels: [],
        createdAt: null,
        updatedAt: null,
        htmlUrl: `https://github.com/${OWNER}/${REPO}/pull/${number}`,
    };
}

function commit(sha: string, title: string, parents: string[] = []): CommitSummary {
    return {
        sha,
        shortSha: sha.slice(0, 7),
        message: title,
        title,
        authorName: 'Ada',
        authorLogin: 'ada',
        authorAvatarUrl: null,
        authoredAt: '2024-01-01T00:00:00Z',
        committedAt: '2024-01-01T00:00:00Z',
        parents,
    };
}

function branch(name: string, sha: string, isDefault = false): BranchSummary {
    return { name, sha, isProtected: false, isDefault };
}

describe('defaultPullListState', () => {
    test('open PRs default to open list', () => {
        expect(defaultPullListState({ state: 'open', isMerged: false })).toBe('open');
    });

    test('merged or closed PRs default to all list', () => {
        expect(defaultPullListState({ state: 'closed', isMerged: true })).toBe('all');
        expect(defaultPullListState({ state: 'closed', isMerged: false })).toBe('all');
    });
});

describe('resolvePullNeighbors', () => {
    const pulls = [pull(10, 'Latest'), pull(7, 'Middle'), pull(3, 'Oldest')];

    test('locates index and prev/next links', () => {
        const result = resolvePullNeighbors(OWNER, REPO, 7, pulls);

        expect(result.index).toBe(2);
        expect(result.total).toBe(3);
        expect(result.prev?.path).toBe(`/${OWNER}/${REPO}/pull/10`);
        expect(result.next?.path).toBe(`/${OWNER}/${REPO}/pull/3`);
    });

    test('first entry has no prev', () => {
        const result = resolvePullNeighbors(OWNER, REPO, 10, pulls);
        expect(result.prev).toBeNull();
        expect(result.next?.path).toBe(`/${OWNER}/${REPO}/pull/7`);
    });

    test('last entry has no next', () => {
        const result = resolvePullNeighbors(OWNER, REPO, 3, pulls);
        expect(result.prev?.path).toBe(`/${OWNER}/${REPO}/pull/7`);
        expect(result.next).toBeNull();
    });
});

describe('resolveCommitNeighbors', () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaC = 'c'.repeat(40);
    const commits = [
        commit(shaA, 'Newest'),
        commit(shaB, 'Middle', [shaC]),
        commit(shaC, 'Oldest', []),
    ];

    test('locates index and prev/next within the list', () => {
        const result = resolveCommitNeighbors(OWNER, REPO, shaB, commits);

        expect(result.index).toBe(2);
        expect(result.prev?.path).toBe(`/${OWNER}/${REPO}/commit/${shaA}`);
        expect(result.next?.path).toBe(`/${OWNER}/${REPO}/commit/${shaC}`);
    });

    test('out-of-window commit falls back to parent as next', () => {
        const orphan = commit('d'.repeat(40), 'Old commit', [shaC]);
        const result = resolveCommitNeighbors(OWNER, REPO, orphan.sha, commits, orphan.parents);

        expect(result.index).toBeNull();
        expect(result.prev).toBeNull();
        expect(result.next?.path).toBe(`/${OWNER}/${REPO}/commit/${shaC}`);
        expect(result.next?.title).toBe('Parent commit');
    });

    /**
     * The listing is truncated at maxNeighborScan, so its last entry is usually a
     * window edge rather than the root commit. Walking to the parent keeps the
     * stepper usable instead of dead-ending mid-history.
     */
    test('last commit in a truncated window steps to its parent', () => {
        const shaD = 'd'.repeat(40);
        const window = [
            commit(shaA, 'Newest'),
            commit(shaB, 'Middle', [shaC]),
            commit(shaC, 'Window edge', [shaD]),
        ];

        const result = resolveCommitNeighbors(OWNER, REPO, shaC, window, [shaD]);

        expect(result.index).toBe(3);
        expect(result.prev?.path).toBe(`/${OWNER}/${REPO}/commit/${shaB}`);
        expect(result.next?.path).toBe(`/${OWNER}/${REPO}/commit/${shaD}`);
        expect(result.next?.title).toBe('Parent commit');
    });

    test('a true root commit still ends the walk', () => {
        const result = resolveCommitNeighbors(OWNER, REPO, shaC, commits, []);

        expect(result.index).toBe(3);
        expect(result.next).toBeNull();
    });

    test('merge commits follow the first parent', () => {
        const shaMerge = 'e'.repeat(40);
        const firstParent = 'f'.repeat(40);
        const secondParent = '9'.repeat(40);
        const window = [commit(shaMerge, 'Merge branch', [firstParent, secondParent])];

        const result = resolveCommitNeighbors(OWNER, REPO, shaMerge, window, [
            firstParent,
            secondParent,
        ]);

        expect(result.next?.path).toBe(`/${OWNER}/${REPO}/commit/${firstParent}`);
    });
});

describe('resolveBranchNeighbors', () => {
    const branches = [
        branch('main', 'a'.repeat(40), true),
        branch('feature-a', 'b'.repeat(40)),
        branch('feature-b', 'c'.repeat(40)),
    ];

    test('steps through branch comparisons', () => {
        const result = resolveBranchNeighbors(OWNER, REPO, 'main', 'feature-a', branches);

        expect(result.index).toBe(2);
        expect(result.prev?.path).toBe(`/${OWNER}/${REPO}/compare/main...main`);
        expect(result.next?.path).toBe(`/${OWNER}/${REPO}/compare/main...feature-b`);
    });

    test('first branch has no prev', () => {
        const result = resolveBranchNeighbors(OWNER, REPO, 'main', 'main', branches);
        expect(result.prev).toBeNull();
    });

    test('encodes slashes and spaces in branch comparison links', () => {
        const result = resolveBranchNeighbors(
            OWNER,
            REPO,
            'release/v1',
            'feature/current',
            [
                branch('feature/current', 'a'.repeat(40)),
                branch('feature/next step', 'b'.repeat(40)),
            ],
        );

        expect(result.next?.path).toBe(
            `/${OWNER}/${REPO}/compare/release/v1...feature/next%20step`,
        );
    });
});
