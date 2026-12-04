import { DIFF_BUDGETS, fitDiffsToBudget, formatOmittedSection } from '../git/budget';
import type { ParsedDiff } from '../git/parser';
import type { ChatMessage, LLMResponse } from '../llm/client';
import {
    SYSTEM_PROMPT,
    createReviewPrompt,
    createSkillPrompt,
    type ExplainDiffFormat,
    type SkillPromptOptions,
} from '../llm/prompts';
import { extractHtmlDocument } from './artifacts';
import { SkillResultCache, buildSkillCacheKey, hashDiffs } from './cache';
import type { BuiltinSkillId } from './loader';
import { getSkillEntry } from './registry';
import { detectDiffSignals } from './signals';

export interface ChatCapable {
    readonly cacheIdentity?: string;
    chat(messages: ChatMessage[]): Promise<LLMResponse>;
}

export interface SkillRunResult {
    skillId: string;
    label: string;
    format: ExplainDiffFormat;
    content: string;
    html: string | null;
    diffHash: string;
    focus?: string;
    cached: boolean;
    usage?: LLMResponse['usage'];
    /** Wall time of the model call; absent for cached results. */
    durationMs?: number;
    createdAt: number;
}

export interface RunSkillOptions extends SkillPromptOptions {
    history?: ChatMessage[];
    message?: string;
    cache?: SkillResultCache<SkillRunResult>;
    /** Ignore any cached result and run again. */
    refresh?: boolean;
    /** Rendered diff lines to send; defaults to the model budget. */
    maxDiffLines?: number;
    /** Appended to the user prompt; results are cached apart under `variant`. */
    suffix?: string;
    variant?: string;
}

/** Process-wide cache shared by the API server, MCP server, and terminal UI. */
export const defaultSkillCache = new SkillResultCache<SkillRunResult>(50);

const REVIEW_ID = 'review';

/** Last line every Check review ends with, on every surface. */
export const CHECK_VERDICT_INSTRUCTION = 'End with one line on its own, exactly one of: `Verdict: Ready to merge`, `Verdict: Merge after small fixes`, or `Verdict: Needs changes before merge`, followed by a short reason.';

/** Each audit inside Check ends with its own verdict, so a blocker it finds can block the merge. */
export const CHECK_AUDIT_VERDICT_INSTRUCTION = `This audit is one part of a pre-merge check. ${CHECK_VERDICT_INSTRUCTION} Judge only what this audit covers: any blocking finding means \`Verdict: Needs changes before merge\`.`;

/** Brief wording: one verdict over every part, as `combineCheckVerdict` decides it. */
export const CHECK_COMBINED_VERDICT_INSTRUCTION = `${CHECK_VERDICT_INSTRUCTION} The verdict covers every part: if any part needs changes, the verdict is Needs changes before merge; if a part could not be completed, say the check is incomplete instead of Ready to merge.`;

function isCacheable(skillId: string, options: RunSkillOptions): boolean {
    // Tutor sessions are conversations; replaying a cached turn would be wrong.
    return skillId !== 'socratic-tutor' && !options.history?.length && !options.message;
}

/** Return the cached result for this skill and diff without calling the LLM. */
export function peekSkillResult(
    skillId: string,
    diffs: ParsedDiff[],
    options: Pick<RunSkillOptions, 'format' | 'theme' | 'focus' | 'cache'> & { cacheIdentity?: string } = {},
): SkillRunResult | undefined {
    const cache = options.cache ?? defaultSkillCache;
    const entry = getSkillEntry(skillId);
    const format = options.format ?? (entry?.output === 'html' ? 'html' : 'markdown');
    const key = buildSkillCacheKey({ skillId, diffHash: hashDiffs(diffs), format, theme: options.theme, focus: options.focus, model: options.cacheIdentity });
    const hit = cache.get(key);
    return hit ? { ...hit, cached: true } : undefined;
}

/** Run a skill on a diff, reusing a cached result for the same diff when possible. */
export async function runSkillOnDiffs(
    llm: ChatCapable,
    skillId: string,
    diffs: ParsedDiff[],
    options: RunSkillOptions = {},
): Promise<SkillRunResult> {
    const fitted = fitDiffsToBudget(diffs, options.maxDiffLines ?? DIFF_BUDGETS.model);
    const built = createSkillPrompt(skillId, fitted.diffs, {
        ...options,
        omittedNote: options.omittedNote ?? formatOmittedSection(fitted.omitted, { heading: 'Files left out of this prompt' }),
    });
    const id = built.skill.id;
    const diffHash = hashDiffs(diffs);
    const cache = options.cache ?? defaultSkillCache;
    const cacheable = isCacheable(id, options);
    const key = () => buildSkillCacheKey({ skillId: id, diffHash, format: built.format, theme: options.theme, focus: options.focus, variant: options.variant, model: llm.cacheIdentity });

    if (cacheable && !options.refresh) {
        const hit = cache.get(key());
        if (hit) return { ...hit, cached: true };
    }

    const started = Date.now();
    const response = await llm.chat([
        { role: 'system', content: built.systemPrompt },
        { role: 'user', content: options.suffix ? `${built.userPrompt}\n\n${options.suffix}` : built.userPrompt },
        ...(options.history ?? []),
        ...(options.message ? [{ role: 'user' as const, content: options.message }] : []),
    ]);

    const result: SkillRunResult = {
        skillId: id,
        label: getSkillEntry(id)?.label ?? built.skill.name,
        format: built.format,
        content: response.content,
        html: built.format === 'html' ? extractHtmlDocument(response.content) : null,
        diffHash,
        focus: options.focus,
        cached: false,
        usage: response.usage,
        durationMs: Date.now() - started,
        createdAt: Date.now(),
    };

    if (cacheable) cache.set(key(), result);
    return result;
}

export interface PromptRun {
    /** Cache id: `explain`, `summary`, `question`... */
    id: string;
    label: string;
    prompt: (diffs: ParsedDiff[]) => string;
    /** Appended after the "left out" list, e.g. a focus line. */
    suffix?: string;
    cache?: SkillResultCache<SkillRunResult>;
    focus?: string;
    refresh?: boolean;
    history?: ChatMessage[];
    maxDiffLines?: number;
}

/**
 * Budgeted, cached model call for the plain prompts (explain, summary,
 * questions) that are not skills. Same budget and cache rules as skills.
 */
export async function runPromptOnDiffs(llm: ChatCapable, diffs: ParsedDiff[], run: PromptRun): Promise<SkillRunResult> {
    const cache = run.cache ?? defaultSkillCache;
    const diffHash = hashDiffs(diffs);
    const key = () => buildSkillCacheKey({ skillId: run.id, diffHash, focus: run.focus, model: llm.cacheIdentity });
    const cacheable = !run.history?.length;
    if (cacheable && !run.refresh) {
        const hit = cache.get(key());
        if (hit) return { ...hit, cached: true };
    }

    const fitted = fitDiffsToBudget(diffs, run.maxDiffLines ?? DIFF_BUDGETS.model);
    const omitted = formatOmittedSection(fitted.omitted, { heading: 'Files left out of this prompt' });
    const started = Date.now();
    const response = await llm.chat([
        { role: 'system', content: SYSTEM_PROMPT },
        ...(run.history ?? []),
        { role: 'user', content: [run.prompt(fitted.diffs), omitted, run.suffix].filter(Boolean).join('\n\n') },
    ]);
    const result: SkillRunResult = {
        skillId: run.id,
        label: run.label,
        format: 'markdown',
        content: response.content,
        html: null,
        diffHash,
        focus: run.focus,
        cached: false,
        usage: response.usage,
        durationMs: Date.now() - started,
        createdAt: Date.now(),
    };
    if (cacheable) cache.set(key(), result);
    return result;
}

/**
 * Latest cached result per skill for a diff, used to show "ready" results.
 * Answers to specific questions (runs with a `focus`) are left out because
 * re-running the skill without that question would not hit them.
 */
export function listCachedResults(
    diffHash: string,
    cache: SkillResultCache<SkillRunResult> = defaultSkillCache,
    cacheIdentity = '',
): SkillRunResult[] {
    const latest = new Map<string, SkillRunResult>();
    for (const result of cache.valuesMatching((key) => {
        const [model, , hash] = key.split('|', 3);
        return model === cacheIdentity && hash === diffHash;
    })) {
        if (!getSkillEntry(result.skillId) || result.focus) continue;
        const previous = latest.get(result.skillId);
        if (!previous || previous.createdAt <= result.createdAt) latest.set(result.skillId, result);
    }
    return [...latest.values()];
}

export interface CheckSection {
    id: string;
    label: string;
    icon: string;
    content: string;
    cached: boolean;
    error?: boolean;
    /** This section's own `Verdict:` line, when it gave one. */
    verdict?: string;
}

export interface CheckPlan {
    run: BuiltinSkillId[];
    skipped: Array<{ id: BuiltinSkillId; label: string; reason: string }>;
}

/** The audits Check can add to its code review. */
export const CHECK_SKILLS: BuiltinSkillId[] = ['security-audit', 'audit-state-machines'];

/**
 * Decide which audits a pre-merge check should run. Audits run when the diff
 * shows a matching signal or when the caller forces them with `include`.
 */
export function planCheck(diffs: ParsedDiff[], include: string[] = []): CheckPlan {
    const signalled = new Set(detectDiffSignals(diffs).map((signal) => signal.skillId));
    const plan: CheckPlan = { run: [], skipped: [] };

    for (const id of CHECK_SKILLS) {
        const label = getSkillEntry(id)?.label ?? id;
        if (signalled.has(id) || include.includes(id)) {
            plan.run.push(id);
        } else {
            plan.skipped.push({
                id,
                label,
                reason: id === 'security-audit'
                    ? 'No security-sensitive code detected'
                    : 'No state or workflow logic detected',
            });
        }
    }

    return plan;
}

export interface RunCheckOptions {
    scope?: string;
    include?: string[];
    cache?: SkillResultCache<SkillRunResult>;
    refresh?: boolean;
    maxDiffLines?: number;
    /** Called once per section as it finishes, for progress output. */
    onSectionDone?: (section: CheckSection, done: number, total: number) => void;
}

export type VerdictLevel = 'ready' | 'small-fixes' | 'needs-changes';

export interface CheckResult {
    diffHash: string;
    sections: CheckSection[];
    skipped: CheckPlan['skipped'];
    /**
     * One line over every section, e.g. "Ready to merge — tests cover it" or
     * "Incomplete: Security check failed, ...". See `combineCheckVerdict`.
     */
    verdict?: string;
    /** `incomplete` when a section failed or gave no verdict and nothing blocks the merge. */
    verdictLevel?: VerdictLevel | 'incomplete';
    /** Labels of sections that failed or gave no verdict. */
    incomplete?: string[];
}

async function runReview(
    llm: ChatCapable,
    diffs: ParsedDiff[],
    diffHash: string,
    cache: SkillResultCache<SkillRunResult>,
    refresh?: boolean,
    maxDiffLines?: number,
): Promise<SkillRunResult> {
    const key = () => buildSkillCacheKey({ skillId: REVIEW_ID, diffHash, model: llm.cacheIdentity });
    if (!refresh) {
        const hit = cache.get(key());
        if (hit) return { ...hit, cached: true };
    }

    const fitted = fitDiffsToBudget(diffs, maxDiffLines ?? DIFF_BUDGETS.model);
    const omitted = formatOmittedSection(fitted.omitted, { heading: 'Files left out of this prompt' });
    const started = Date.now();
    const response = await llm.chat([
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: [createReviewPrompt(fitted.diffs), omitted, CHECK_VERDICT_INSTRUCTION].filter(Boolean).join('\n\n') },
    ]);
    const result: SkillRunResult = {
        skillId: REVIEW_ID,
        label: 'Code review',
        format: 'markdown',
        content: response.content,
        html: null,
        diffHash,
        cached: false,
        usage: response.usage,
        durationMs: Date.now() - started,
        createdAt: Date.now(),
    };
    cache.set(key(), result);
    return result;
}

export interface CheckPart {
    id: string;
    label: string;
    icon: string;
}

/** The parts a Check runs, in order: the code review, then the planned audits. */
export function checkParts(plan: CheckPlan): CheckPart[] {
    return [
        { id: REVIEW_ID, label: 'Code review', icon: '📋' },
        ...plan.run.map((id) => {
            const entry = getSkillEntry(id);
            return { id, label: entry?.label ?? id, icon: entry?.icon ?? '🧩' };
        }),
    ];
}

/** Run a code review plus the relevant audits in parallel and combine them. */
export async function runCheck(
    llm: ChatCapable,
    diffs: ParsedDiff[],
    options: RunCheckOptions = {},
): Promise<CheckResult> {
    const cache = options.cache ?? defaultSkillCache;
    const diffHash = hashDiffs(diffs);
    const plan = planCheck(diffs, options.include);

    const jobs: Array<CheckPart & { run: () => Promise<SkillRunResult> }> = checkParts(plan).map((part) => ({
        ...part,
        run: part.id === REVIEW_ID
            ? () => runReview(llm, diffs, diffHash, cache, options.refresh, options.maxDiffLines)
            : () => runSkillOnDiffs(llm, part.id, diffs, {
                format: 'markdown',
                scope: options.scope,
                cache,
                refresh: options.refresh,
                maxDiffLines: options.maxDiffLines,
                suffix: CHECK_AUDIT_VERDICT_INSTRUCTION,
                variant: 'check',
            }),
    }));

    let done = 0;
    const toSection = (job: (typeof jobs)[number], outcome: PromiseSettledResult<SkillRunResult>): CheckSection => {
        if (outcome.status === 'fulfilled') {
            const verdict = extractVerdict(outcome.value.content);
            return { id: job.id, label: job.label, icon: job.icon, content: outcome.value.content, cached: outcome.value.cached, ...(verdict ? { verdict } : {}) };
        }
        const message = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        return { id: job.id, label: job.label, icon: job.icon, content: `Failed: ${message}`, cached: false, error: true };
    };
    const sections = await Promise.all(jobs.map(async (job) => {
        const [outcome] = await Promise.allSettled([job.run()]);
        const section = toSection(job, outcome);
        done += 1;
        options.onSectionDone?.(section, done, jobs.length);
        return section;
    }));

    return { diffHash, sections, skipped: plan.skipped, ...combineCheckVerdict(sections) };
}

const LEVEL_RANK: Record<VerdictLevel, number> = { ready: 0, 'small-fixes': 1, 'needs-changes': 2 };

/** The level of a `Verdict:` text, or undefined when it is not one of the three. */
export function verdictLevel(verdict: string | undefined): VerdictLevel | undefined {
    const text = (verdict ?? '').trim().toLowerCase();
    if (text.startsWith('ready to merge')) return 'ready';
    if (text.startsWith('merge after small fixes')) return 'small-fixes';
    if (text.startsWith('needs changes')) return 'needs-changes';
    return undefined;
}

function listLabels(labels: string[]): string {
    return labels.length <= 1 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/**
 * One verdict over every section of a check. The most severe section wins;
 * a section that failed or gave no verdict makes the check incomplete, so it
 * can never come out "Ready to merge" without every part agreeing.
 */
export function combineCheckVerdict(sections: CheckSection[]): Pick<CheckResult, 'verdict' | 'verdictLevel' | 'incomplete'> {
    const failed = sections.filter((section) => section.error).map((section) => section.label);
    const silent = sections.filter((section) => !section.error && !verdictLevel(section.verdict)).map((section) => section.label);
    const incomplete = [...failed, ...silent];

    let worst: { section: CheckSection; level: VerdictLevel } | undefined;
    for (const section of sections) {
        const level = section.error ? undefined : verdictLevel(section.verdict);
        if (level && (!worst || LEVEL_RANK[level] > LEVEL_RANK[worst.level])) worst = { section, level };
    }
    const fromText = (found: NonNullable<typeof worst>) => (found.section.id === REVIEW_ID
        ? found.section.verdict!
        : `${found.section.verdict} (${found.section.label})`);
    const missing = [
        failed.length ? `${listLabels(failed)} failed` : null,
        silent.length ? `${listLabels(silent)} gave no verdict` : null,
    ].filter(Boolean).join('; ');

    if (worst?.level === 'needs-changes') {
        return { verdict: `${fromText(worst)}${missing ? `. Also: ${missing}.` : ''}`, verdictLevel: 'needs-changes', incomplete };
    }
    if (incomplete.length > 0) {
        return {
            verdict: `Incomplete: ${missing}, so this check cannot call the change ready to merge. Read those sections, or run the check again.`,
            verdictLevel: 'incomplete',
            incomplete,
        };
    }
    return worst ? { verdict: fromText(worst), verdictLevel: worst.level, incomplete } : { incomplete };
}

/** "Ready to merge — tests cover the new path" from a review's `Verdict:` line. */
export function extractVerdict(content: string): string | undefined {
    const lines = content.trim().split('\n').reverse();
    for (const line of lines) {
        const match = line.replace(/[*_`]/g, '').match(/^\s*Verdict:\s*(.+?)\s*$/i);
        if (match) return match[1];
    }
    return undefined;
}

/** Plain-text rendering of a check result for terminals and MCP clients. */
export function formatCheckResult(result: CheckResult): string {
    const parts = result.sections.map((section) => `## ${section.icon} ${section.label}\n\n${section.content}`);
    if (result.verdict) parts.unshift(`**Verdict:** ${result.verdict}`);
    if (result.skipped.length > 0) {
        parts.push(`---\nSkipped: ${result.skipped.map((s) => `${s.label} (${s.reason.toLowerCase()})`).join('; ')}`);
    }
    return parts.join('\n\n');
}
