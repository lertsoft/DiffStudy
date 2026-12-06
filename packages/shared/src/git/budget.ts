import type { ParsedDiff } from './parser';

/** Default budgets, in rendered diff lines (context and headers included). */
export const DIFF_BUDGETS = {
    /** CLI `brief`, written to a file the agent reads. */
    brief: 1500,
    /** MCP tool results, prompts and resources (hosts cap tool output). */
    mcp: 800,
    /** Prompts sent to DiffStudy's own model. */
    model: 3000,
} as const;

/**
 * `too-large` and `file-limit` are untracked files DiffStudy listed without
 * reading (over the size limit, or past the number of untracked files read).
 */
export type OmitReason = 'budget' | 'generated' | 'binary' | 'too-large' | 'file-limit';

export interface OmittedFile {
    file: string;
    additions: number;
    deletions: number;
    reason: OmitReason;
    /** New and untracked: `git diff` shows nothing, so read the file itself. */
    untracked?: boolean;
}

export interface FittedDiffs {
    /** Same files and order as the input; omitted files keep their header but no hunks. */
    diffs: ParsedDiff[];
    omitted: OmittedFile[];
    /** Rendered lines of the files that were inlined. */
    usedLines: number;
}

const NEVER_INLINE = [
    /(?:^|\/)(?:bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|uv\.lock|flake\.lock)$/i,
    /\.(?:min\.(?:js|css)|map|snap|lock)$/i,
    /(?:^|\/)(?:dist|build|out|vendor|node_modules|\.next|coverage)\//i,
    /(?:\.generated\.|_pb\.|\.pb\.go$|\.g\.dart$)/i,
];

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|\.(?:test|spec)\.[a-z]+$|_test\.(?:go|py)$/i;
const DOC_OR_CONFIG = /\.(?:md|mdx|rst|txt|adoc|json|ya?ml|toml|ini|cfg|conf|env(?:\.\w+)?|svg|csv|xml)$|(?:^|\/)(?:LICENSE|CHANGELOG|README)[^/]*$|(?:^|\/)\.[^/]+$/i;

function fileOf(diff: ParsedDiff): string {
    return diff.newFile || diff.oldFile;
}

/** 0 = source, 1 = tests, 2 = docs and config. Lower tiers are inlined first. */
export function fileTier(file: string): 0 | 1 | 2 {
    if (TEST_FILE.test(file)) return 1;
    if (DOC_OR_CONFIG.test(file)) return 2;
    return 0;
}

export function isNeverInlined(diff: ParsedDiff): OmitReason | null {
    if (diff.contentOmitted) return diff.contentOmitted;
    if (diff.isBinary) return 'binary';
    const file = fileOf(diff);
    return NEVER_INLINE.some((pattern) => pattern.test(file)) ? 'generated' : null;
}

/** Lines this file takes when rendered as a unified diff. */
export function renderedLineCount(diff: ParsedDiff): number {
    return 2 + diff.hunks.reduce((sum, hunk) => sum + 1 + hunk.lines.length, 0);
}

/**
 * Inline files until the budget runs out, source before tests before docs.
 * Lockfiles, generated, vendored and binary files are never inlined. Output
 * keeps the input order so files read naturally. `maxLines <= 0` disables the
 * budget (generated and binary files are still left out).
 */
export function fitDiffsToBudget(diffs: ParsedDiff[], maxLines: number): FittedDiffs {
    const keep = new Set<number>();
    const reasons = new Map<number, OmitReason>();
    let used = 0;

    const order = diffs
        .map((diff, index) => ({ diff, index, tier: fileTier(fileOf(diff)) }))
        .sort((a, b) => a.tier - b.tier || a.index - b.index);

    for (const { diff, index } of order) {
        const never = isNeverInlined(diff);
        if (never) {
            reasons.set(index, never);
            continue;
        }
        const lines = renderedLineCount(diff);
        if (maxLines <= 0 || used + lines <= maxLines) {
            keep.add(index);
            used += lines;
        } else {
            reasons.set(index, 'budget');
        }
    }

    const omitted: OmittedFile[] = [];
    const fitted = diffs.map((diff, index) => {
        if (keep.has(index)) return diff;
        omitted.push({
            file: fileOf(diff),
            additions: diff.additions,
            deletions: diff.deletions,
            reason: reasons.get(index) ?? 'budget',
            ...(diff.untracked ? { untracked: true } : {}),
        });
        return { ...diff, hunks: [] };
    });

    return { diffs: fitted, omitted, usedLines: used };
}

const REASON_LABEL: Record<OmitReason, string> = {
    budget: '',
    generated: ' (generated or lockfile)',
    binary: ' (binary)',
    'too-large': ' (over 256 KB, contents not read)',
    'file-limit': ' (contents not read: too many untracked files)',
};

function omittedLine(entry: OmittedFile): string {
    const counts = entry.reason === 'too-large' || entry.reason === 'file-limit' ? '' : ` +${entry.additions} -${entry.deletions}`;
    return `- \`${entry.file}\`${entry.untracked ? ' new, untracked' : ''}${counts}${REASON_LABEL[entry.reason]}`;
}

/**
 * Markdown "Left out" section shared by briefs, MCP results and model prompts.
 * Returns `null` when nothing was left out.
 */
export function formatOmittedSection(
    omitted: OmittedFile[],
    options: { gitCommand?: string; repo?: string; maxListed?: number; heading?: string } = {},
): string | null {
    if (omitted.length === 0) return null;
    const maxListed = options.maxListed ?? 100;
    const where = options.repo ? ` in \`${options.repo}\`` : '';
    const untracked = omitted.filter((entry) => entry.untracked).length;
    const tracked = omitted.length - untracked;
    const how: string[] = [];
    if (tracked > 0) {
        how.push(options.gitCommand
            ? `Read ${untracked > 0 ? 'the tracked ones' : 'them'} with \`${options.gitCommand} -- <file>\`${where}.`
            : `Read ${untracked > 0 ? 'the tracked ones' : 'them'} from the working tree.`);
    }
    if (untracked > 0) {
        how.push(`Files marked "new, untracked" are not in git yet, so \`git diff\` shows nothing for them: read the file itself${where}; all of its lines are new.`);
    }
    const unread = omitted.filter((entry) => entry.reason === 'too-large' || entry.reason === 'file-limit').length;
    const lines = [
        `## ${options.heading ?? 'Files left out'}`,
        '',
        `${omitted.length} file(s) are listed without their changes${unread > 0 ? `; DiffStudy did not read ${unread} of them, so this input is incomplete` : ' to keep this short'}. ${how.join(' ')}`,
        '',
        ...omitted.slice(0, maxListed).map(omittedLine),
    ];
    if (omitted.length > maxListed) {
        const listCommands = [
            tracked > 0 && options.gitCommand ? `\`${options.gitCommand} --stat\`` : null,
            untracked > 0 ? '`git status --short`' : null,
        ].filter(Boolean);
        lines.push(`- ...and ${omitted.length - maxListed} more${listCommands.length ? ` (run ${listCommands.join(' and ')})` : ''}`);
    }
    return lines.join('\n');
}
