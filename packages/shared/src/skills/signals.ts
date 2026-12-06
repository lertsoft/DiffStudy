import { isNeverInlined } from '../git/budget';
import type { ParsedDiff } from '../git/parser';
import type { BuiltinSkillId } from './loader';
import { getSkillEntry } from './registry';

export type SkillsBackgroundMode = 'off' | 'suggest' | 'auto';

export type DiffSignalKind = 'security' | 'state' | 'large';

export interface DiffSignal {
    kind: DiffSignalKind;
    skillId: BuiltinSkillId;
    /** Plain-language reason, e.g. "Touches request parsing and CORS". */
    reason: string;
    /** Up to three `path:line` locations that triggered the signal. */
    evidence: string[];
}

export interface SkillSuggestion extends DiffSignal {
    label: string;
    icon: string;
    /** Whether this suggestion may run in the background right now. */
    autoRun: boolean;
}

/** Diffs larger than this never auto-run, to keep background token use bounded. */
export const AUTO_RUN_MAX_CHANGED_LINES = 400;

const LARGE_DIFF_FILES = 6;
const LARGE_DIFF_LINES = 300;
const MAX_EVIDENCE = 3;

interface Topic {
    label: string;
    pattern: RegExp;
}

const SECURITY_PATH_TOPICS: Topic[] = [
    { label: 'authentication', pattern: /(?:^|[/_.-])(?:auth\w*|login|logout|session|oauth|jwt|sso)(?:[/_.-]|$)/i },
    { label: 'permissions', pattern: /(?:^|[/_.-])(?:permissions?|acl|rbac|roles?|policy|policies)(?:[/_.-]|$)/i },
    { label: 'secrets', pattern: /(?:^|[/_.-])(?:secrets?|credentials?|crypto|keys?)(?:[/_.-]|$)/i },
    { label: 'request handling', pattern: /(?:^|[/_.-])(?:middleware|cors|csrf|security)(?:[/_.-]|$)/i },
];

const SECURITY_LINE_TOPICS: Topic[] = [
    { label: 'shell execution', pattern: /\b(?:child_process|execSync|execFile|spawnSync|Bun\.spawn|spawn\(|exec\()/ },
    { label: 'dynamic code', pattern: /\b(?:eval\(|new Function\()/ },
    { label: 'HTML injection', pattern: /\b(?:innerHTML|outerHTML|dangerouslySetInnerHTML|srcdoc|document\.write)\b/ },
    { label: 'secrets', pattern: /\b(?:password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?token|bearer)\b/i },
    { label: 'authentication', pattern: /\b(?:jwt|oauth|bcrypt|argon2|authorization|authenticate|isAdmin|hasPermission)\b/i },
    { label: 'cryptography', pattern: /\b(?:createHash|createHmac|createCipher\w*|randomBytes|crypto\.subtle)\b/ },
    { label: 'CORS and origins', pattern: /\b(?:cors|Access-Control-Allow-\w+|allowedOrigins?|csrf)\b/i },
    { label: 'SQL', pattern: /\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b/i },
    { label: 'file paths', pattern: /\b(?:path\.(?:resolve|normalize)\(|\.\.\/|realpath)/ },
    { label: 'request parsing', pattern: /\b(?:req\.(?:body|query|params|headers)|c\.req\.(?:json|query|param|header)|searchParams)\b/ },
];

const STATE_LINE_PATTERNS: RegExp[] = [
    /\b(?:state|status|phase|stage|step)\s*(?:===?|!==?|:|=)\s*['"`]\w+/i,
    /\b(?:set(?:State|Status|Phase|Stage|Step)\w*|useReducer|createMachine|transition(?:To)?)\s*\(/,
    /\bswitch\s*\(\s*[\w.]*(?:state|status|phase|stage|step|mode)\b/i,
    /\b(?:enum|type)\s+\w*(?:State|Status|Phase|Stage)\b/,
    /['"`](?:pending|queued|running|in[_-]?progress|completed|succeeded|failed|cancel+ed|retrying)['"`]/i,
    /\b(?:retry|retries|mutex|lock|acquire|release|isLoading|inFlight)\b/,
];

const PROSE_FILE = /\.(?:md|mdx|rst|txt|adoc)$/i;

/** Lockfiles, generated files and prose mention "token" or "status" without being code that does it. */
function isSignalSource(diff: ParsedDiff): boolean {
    return !isNeverInlined(diff) && !PROSE_FILE.test(diff.newFile || diff.oldFile);
}

function changedLines(diff: ParsedDiff) {
    if (!isSignalSource(diff)) return [];
    return diff.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.type !== 'context'));
}

function location(diff: ParsedDiff, line?: { oldLineNumber?: number; newLineNumber?: number }) {
    const file = diff.newFile || diff.oldFile;
    const lineNumber = line?.newLineNumber ?? line?.oldLineNumber;
    return lineNumber ? `${file}:${lineNumber}` : file;
}

function joinTopics(topics: string[]): string {
    if (topics.length <= 1) return topics[0] || '';
    return `${topics.slice(0, -1).join(', ')} and ${topics[topics.length - 1]}`;
}

function detectSecurity(diffs: ParsedDiff[]): DiffSignal | null {
    const topics: string[] = [];
    const evidence: string[] = [];
    const addTopic = (label: string, where: string) => {
        if (!topics.includes(label)) topics.push(label);
        if (evidence.length < MAX_EVIDENCE && !evidence.includes(where)) evidence.push(where);
    };

    for (const diff of diffs) {
        const file = diff.newFile || diff.oldFile;
        if (!isSignalSource(diff)) continue;
        for (const topic of SECURITY_PATH_TOPICS) {
            if (topic.pattern.test(file)) addTopic(topic.label, file);
        }
        for (const line of changedLines(diff)) {
            for (const topic of SECURITY_LINE_TOPICS) {
                if (topic.pattern.test(line.content)) addTopic(topic.label, location(diff, line));
            }
        }
    }

    if (topics.length === 0) return null;
    return {
        kind: 'security',
        skillId: 'security-audit',
        reason: `Touches ${joinTopics(topics.slice(0, 3))}`,
        evidence,
    };
}

function detectState(diffs: ParsedDiff[]): DiffSignal | null {
    const evidence: string[] = [];
    let hits = 0;

    for (const diff of diffs) {
        for (const line of changedLines(diff)) {
            if (STATE_LINE_PATTERNS.some((pattern) => pattern.test(line.content))) {
                hits += 1;
                const where = location(diff, line);
                if (evidence.length < MAX_EVIDENCE && !evidence.includes(where)) evidence.push(where);
            }
        }
    }

    // A single status comparison is common noise; several changed lines suggest a workflow.
    if (hits < 2) return null;
    return {
        kind: 'state',
        skillId: 'audit-state-machines',
        reason: `Changes state or workflow logic in ${hits} lines`,
        evidence,
    };
}

export function countChangedLines(diffs: ParsedDiff[]): number {
    return diffs.reduce((sum, diff) => sum + diff.additions + diff.deletions, 0);
}

function detectLarge(diffs: ParsedDiff[]): DiffSignal | null {
    const lines = countChangedLines(diffs);
    if (diffs.length < LARGE_DIFF_FILES && lines < LARGE_DIFF_LINES) return null;
    return {
        kind: 'large',
        skillId: 'explain-diff',
        reason: `Large change (${diffs.length} files, ${lines} lines), a guided walkthrough may help`,
        evidence: diffs.slice(0, MAX_EVIDENCE).map((diff) => diff.newFile || diff.oldFile),
    };
}

/**
 * Inspect changed lines and file paths for signs that a skill would help.
 * Purely local and synchronous: no LLM calls.
 */
export function detectDiffSignals(diffs: ParsedDiff[]): DiffSignal[] {
    return [detectSecurity(diffs), detectState(diffs), detectLarge(diffs)]
        .filter((signal): signal is DiffSignal => signal !== null);
}

export function parseSkillsBackgroundMode(value: string | undefined): SkillsBackgroundMode {
    const normalized = (value || '').trim().toLowerCase();
    if (normalized === 'off' || normalized === 'auto') return normalized;
    return 'suggest';
}

/** Read `DIFFSTUDY_SKILLS_BACKGROUND` (`off`, `suggest` default, or `auto`). */
export function getSkillsBackgroundMode(env: NodeJS.ProcessEnv = process.env): SkillsBackgroundMode {
    return parseSkillsBackgroundMode(env.DIFFSTUDY_SKILLS_BACKGROUND);
}

/**
 * Turn diff signals into user-facing suggestions. `autoRun` is only true for
 * skills whose policy allows background runs, in `auto` mode, on small diffs.
 */
export function suggestSkills(
    diffs: ParsedDiff[],
    mode: SkillsBackgroundMode = getSkillsBackgroundMode(),
): SkillSuggestion[] {
    if (mode === 'off' || diffs.length === 0) return [];

    const smallEnough = countChangedLines(diffs) <= AUTO_RUN_MAX_CHANGED_LINES;

    return detectDiffSignals(diffs).flatMap((signal) => {
        const entry = getSkillEntry(signal.skillId);
        if (!entry || entry.background === 'explicit' || entry.background === 'on-request') return [];
        return [{
            ...signal,
            label: entry.label,
            icon: entry.icon,
            autoRun: mode === 'auto' && entry.background === 'auto' && smallEnough,
        }];
    });
}
