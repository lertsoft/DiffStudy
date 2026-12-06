/**
 * Deterministic file importance ranking for hosted diffs.
 *
 * No LLM is involved here — this runs on every diff response so visitors get
 * useful ordering even when AI is disabled on the server.
 */

import type { ParsedDiff } from '@diffstudy/shared/git/parser';

export type FileCategory = 'source' | 'test' | 'docs' | 'config' | 'ci' | 'deps' | 'generated' | 'asset';

export interface RankedFile {
    /** Index into the original `files` array, so client anchors stay valid. */
    index: number;
    path: string;
    category: FileCategory;
    score: number;
    /** Short chips: "public API", "error handling", "new file". */
    reasons: string[];
}

export interface Highlights {
    headline: string;
    keyFiles: RankedFile[];
    /** Every file, ranked — used for the sort toggle and the AI budget order. */
    order: number[];
    categories: Partial<Record<FileCategory, number>>;
    flags: string[];
}

const MAX_SIGNAL_LINES = 200;

// Compared against a lower-cased basename, so every entry is lower-cased too.
// Mixed-case manifests (`Cargo.toml`, `Gemfile`) would otherwise never match and
// would be scored as ordinary source files.
const LOCKFILE_NAMES = new Set([
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lock',
    'bun.lockb',
    'go.sum',
    'cargo.lock',
    'gemfile.lock',
    'poetry.lock',
    'composer.lock',
]);

const MANIFEST_NAMES = new Set([
    'package.json',
    'go.mod',
    'cargo.toml',
    'pyproject.toml',
    'requirements.txt',
    'gemfile',
    'build.gradle',
    'pom.xml',
]);

const GENERATED_DIRS = ['dist/', 'build/', 'vendor/', 'node_modules/', '__generated__/'];
const GENERATED_SUFFIXES = ['.min.js', '.min.css', '.snap', '.snapshot'];

const TEST_PATTERNS = [
    /\.test\./,
    /\.spec\./,
    /_test\./,
    /\/test\//,
    /\/tests\//,
    /\/__tests__\//,
    /\/spec\//,
];

const DOCS_EXTENSIONS = ['.md', '.mdx', '.rst', '.txt', '.adoc'];
const ASSET_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.webp', '.woff', '.woff2', '.ttf', '.eot', '.mp4', '.mp3', '.pdf'];

const CI_PATHS = ['.github/workflows/', 'Dockerfile', 'docker-compose', 'fly.toml', '.circleci/', '.gitlab-ci', 'Jenkinsfile', '.travis.yml'];

const SECURITY_KEYWORDS = /\b(token|secret|password|credential|auth|permission|uid|gid|api[_-]?key|private[_-]?key|encrypt|decrypt|hash|salt|oauth|jwt|session)\b/i;
const ERROR_KEYWORDS = /\b(throw|panic|unwrap|Err\(|catch|raise|except|fatal|abort|assert)\b/;
const API_KEYWORDS = /\b(export\s+(?:default\s+)?(?:function|class|const|let|var|interface|type|enum)|pub\s+(?:fn|struct|enum|trait|mod)|public\s+(?:class|interface|enum|static|void|async)|def\s+\w+\(|func\s+\w+\()/;

const CATEGORY_MULTIPLIERS: Record<FileCategory, number> = {
    source: 1.0,
    config: 0.85,
    ci: 0.9,
    test: 0.6,
    docs: 0.4,
    deps: 0.05,
    generated: 0.02,
    asset: 0.1,
};

function classifyPath(path: string): FileCategory {
    const lower = path.toLowerCase();
    const basename = lower.split('/').pop() ?? lower;

    if (LOCKFILE_NAMES.has(basename) || basename.endsWith('.lock')) return 'deps';
    if (GENERATED_DIRS.some((dir) => lower.includes(dir))) return 'generated';
    if (GENERATED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return 'generated';
    if (ASSET_EXTENSIONS.some((ext) => lower.endsWith(ext))) return 'asset';
    if (TEST_PATTERNS.some((pattern) => pattern.test(lower))) return 'test';
    if (DOCS_EXTENSIONS.some((ext) => lower.endsWith(ext))) return 'docs';
    if (CI_PATHS.some((ci) => lower.includes(ci.toLowerCase()))) return 'ci';
    if (lower.includes('migration') || lower.endsWith('.sql')) return 'source';
    if (MANIFEST_NAMES.has(basename)) return 'config';
    if (basename.endsWith('.json') || basename.endsWith('.yaml') || basename.endsWith('.yml') || basename.endsWith('.toml')) return 'config';

    return 'source';
}

interface SignalResult {
    reasons: string[];
    bonus: number;
}

function detectSignals(file: ParsedDiff, category: FileCategory): SignalResult {
    const reasons: string[] = [];
    let bonus = 0;

    if (file.isNew) {
        reasons.push('new file');
        bonus += 2;
    }
    if (file.isDeleted) {
        reasons.push('deleted');
        bonus += 2;
    }
    if (file.isRenamed) {
        reasons.push('renamed');
        bonus += 1;
    }

    const path = file.newFile || file.oldFile;
    const lower = path.toLowerCase();

    if (CI_PATHS.some((ci) => lower.includes(ci.toLowerCase()))) {
        reasons.push('CI/deploy');
        bonus += 3;
    }
    if (lower.includes('migration') || lower.endsWith('.sql')) {
        reasons.push('migration');
        bonus += 4;
    }

    let scanned = 0;
    const addedLines: string[] = [];
    const deletedLines: string[] = [];

    for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
            if (line.type === 'context') continue;
            if (scanned >= MAX_SIGNAL_LINES) break;
            scanned++;
            if (line.type === 'add') addedLines.push(line.content);
            else if (line.type === 'delete') deletedLines.push(line.content);
        }
        if (scanned >= MAX_SIGNAL_LINES) break;
    }

    const allChanged = [...addedLines, ...deletedLines];
    const joined = allChanged.join('\n');

    if (SECURITY_KEYWORDS.test(joined)) {
        reasons.push('security-sensitive');
        bonus += 5;
    }
    if (ERROR_KEYWORDS.test(joined)) {
        reasons.push('error handling');
        bonus += 2;
    }
    if (API_KEYWORDS.test(joined)) {
        reasons.push('public API');
        bonus += 3;
    }

    // Signature change: a declaration removed and a similar one added.
    const deletedDecls = deletedLines.filter((line) => API_KEYWORDS.test(line));
    const addedDecls = addedLines.filter((line) => API_KEYWORDS.test(line));
    if (deletedDecls.length > 0 && addedDecls.length > 0) {
        reasons.push('signature change');
        bonus += 4;
    }

    if (category === 'config' && (/\bversion\b/i.test(joined) || /"dependencies"/.test(joined))) {
        reasons.push('dependency change');
        bonus += 2;
    }

    return { reasons: [...new Set(reasons)], bonus };
}

function scoreFile(file: ParsedDiff, index: number): RankedFile {
    const path = file.newFile || file.oldFile;
    const category = classifyPath(path);
    const multiplier = CATEGORY_MULTIPLIERS[category];

    const churn = Math.log1p(file.additions + file.deletions);
    const { reasons, bonus } = detectSignals(file, category);

    const score = (churn + bonus) * multiplier;

    return { index, path, category, score, reasons };
}

function buildHeadline(ranked: RankedFile[], categories: Partial<Record<FileCategory, number>>): string {
    if (ranked.length === 0) return 'No file changes to highlight.';

    const parts: string[] = [];
    const sourceCount = categories.source ?? 0;
    const testCount = categories.test ?? 0;
    const ciCount = categories.ci ?? 0;
    const depsCount = categories.deps ?? 0;
    const configCount = categories.config ?? 0;

    if (sourceCount > 0) parts.push(`${sourceCount} source file${sourceCount === 1 ? '' : 's'}`);
    if (testCount > 0) parts.push(`${testCount} test file${testCount === 1 ? '' : 's'}`);
    if (ciCount > 0) parts.push(`${ciCount} CI/deploy file${ciCount === 1 ? '' : 's'}`);
    if (configCount > 0) parts.push(`${configCount} config file${configCount === 1 ? '' : 's'}`);

    let headline = parts.length > 0
        ? `Changes span ${parts.join(', ')}.`
        : `Changes touch ${ranked.length} file${ranked.length === 1 ? '' : 's'}.`;

    if (depsCount > 0) {
        headline += ` ${depsCount} lockfile${depsCount === 1 ? '' : 's'} ranked lower.`;
    }

    const top = ranked.filter((f) => f.score > 0).slice(0, 3);
    if (top.length > 0) {
        const topNames = top.map((f) => f.path.split('/').pop()).join(', ');
        headline += ` Most important: ${topNames}.`;
    }

    return headline;
}

function buildFlags(ranked: RankedFile[], categories: Partial<Record<FileCategory, number>>): string[] {
    const flags: string[] = [];

    if ((categories.test ?? 0) === 0 && (categories.source ?? 0) > 0) {
        flags.push('No tests changed');
    }
    if ((categories.ci ?? 0) > 0) flags.push('Touches CI');
    if (ranked.some((f) => f.reasons.includes('migration'))) flags.push('Migration included');
    if (ranked.some((f) => f.reasons.includes('security-sensitive'))) flags.push('Security-sensitive');
    if (ranked.some((f) => f.reasons.includes('public API'))) flags.push('API surface changed');
    if (ranked.some((f) => f.reasons.includes('new file'))) flags.push('New files added');
    if (ranked.some((f) => f.reasons.includes('deleted'))) flags.push('Files removed');

    return flags;
}

/**
 * Rank all files in a diff by importance and produce a summary for the UI.
 */
export function rankFiles(files: ParsedDiff[]): Highlights {
    if (files.length === 0) {
        return {
            headline: 'No file changes to highlight.',
            keyFiles: [],
            order: [],
            categories: {},
            flags: [],
        };
    }

    const ranked = files.map((file, index) => scoreFile(file, index));
    ranked.sort((a, b) => b.score - a.score || a.index - b.index);

    const categories: Partial<Record<FileCategory, number>> = {};
    for (const file of ranked) {
        categories[file.category] = (categories[file.category] ?? 0) + 1;
    }

    const order = ranked.map((f) => f.index);
    const keyFiles = ranked.filter((f) => f.score > 0).slice(0, 5);
    const headline = buildHeadline(ranked, categories);
    const flags = buildFlags(ranked, categories);

    return { headline, keyFiles, order, categories, flags };
}
