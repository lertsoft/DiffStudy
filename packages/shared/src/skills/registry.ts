import type { BuiltinSkillId } from './loader';

/** What the user is trying to do when they reach for a skill. */
export type SkillGoal = 'understand' | 'check';

/** Primary output of a skill run. */
export type SkillOutput = 'html' | 'markdown';

/** Rough token/latency cost of one run. */
export type SkillCost = 'low' | 'medium' | 'high';

/**
 * When a skill may run without the user typing its command:
 * - `auto`: may run in the background when `DIFFSTUDY_SKILLS_BACKGROUND=auto`.
 * - `suggest`: may be suggested from diff signals, but only runs on click.
 * - `on-request`: only offered as a follow-up, or when the user asks for it in words.
 * - `explicit`: only when the user clearly asks for it (never suggested from diff signals).
 */
export type SkillBackgroundPolicy = 'auto' | 'suggest' | 'on-request' | 'explicit';

export interface SkillEntry {
    id: BuiltinSkillId;
    /** Short, user-facing name (no skill jargon). */
    label: string;
    icon: string;
    /** One-line description of the outcome the user gets. */
    summary: string;
    /** The word people type: the CLI command and, with a leading `/`, the slash command. */
    name: string;
    /** Slash command (`/` + name). */
    command: string;
    /** Library file kind; `null` for skills that only run in chat. */
    artifactKind: string | null;
    goal: SkillGoal;
    output: SkillOutput;
    cost: SkillCost;
    background: SkillBackgroundPolicy;
}

export const SKILL_REGISTRY: readonly SkillEntry[] = [
    {
        id: 'explain-diff',
        label: 'Study guide',
        icon: '📖',
        summary: 'Guided walkthrough with examples, diagrams, and a short quiz',
        name: 'study',
        command: '/study',
        artifactKind: 'study-guide',
        goal: 'understand',
        output: 'html',
        cost: 'high',
        background: 'suggest',
    },
    {
        id: 'visualize-diff',
        label: 'Visual diagram',
        icon: '⚙️',
        summary: 'Interactive diagram of what changed and how it plays out, scenario by scenario',
        name: 'diagram',
        command: '/diagram',
        artifactKind: 'diagram',
        goal: 'understand',
        output: 'html',
        cost: 'high',
        background: 'on-request',
    },
    {
        id: 'socratic-tutor',
        label: 'Quiz me',
        icon: '🎓',
        summary: 'Tutoring session that asks one question at a time until you master the change',
        name: 'quiz',
        command: '/quiz',
        artifactKind: null,
        goal: 'understand',
        output: 'markdown',
        cost: 'medium',
        background: 'explicit',
    },
    {
        id: 'security-audit',
        label: 'Security check',
        icon: '🛡️',
        summary: 'Read-only security review with evidence, fixes, and regression tests',
        name: 'security-check',
        command: '/security-check',
        artifactKind: 'security-check',
        goal: 'check',
        output: 'markdown',
        cost: 'medium',
        background: 'auto',
    },
    {
        id: 'audit-state-machines',
        label: 'State & workflow check',
        icon: '🔄',
        summary: 'Finds invalid states, missing transitions, and race conditions',
        name: 'state-check',
        command: '/state-check',
        artifactKind: 'state-check',
        goal: 'check',
        output: 'markdown',
        cost: 'medium',
        background: 'auto',
    },
] as const;

/** Ids from older releases, still accepted from saved results, scripts and agents. */
const LEGACY_SKILL_IDS: Record<string, BuiltinSkillId> = {
    anatomy: 'visualize-diff',
};

export function getSkillEntry(id: string): SkillEntry | undefined {
    const current = LEGACY_SKILL_IDS[id] ?? id;
    return SKILL_REGISTRY.find((entry) => entry.id === current);
}

/**
 * Resolve anything a person or agent might call a skill: its id
 * (`security-audit`), its command with or without `/` (`security-check`,
 * `/study`), its label (`Quiz me`), or an id from an older release
 * (`anatomy`). Case-insensitive.
 */
export function resolveSkill(input: string | undefined | null): SkillEntry | undefined {
    if (!input) return undefined;
    const normalized = input.trim().toLowerCase().replace(/^\//, '');
    if (!normalized) return undefined;
    const current = LEGACY_SKILL_IDS[normalized] ?? normalized;
    return SKILL_REGISTRY.find((entry) =>
        entry.id === current
        || entry.name === current
        || entry.label.toLowerCase() === current);
}

/** Resolve a slash command (e.g. `/study`, `/quiz`) to its skill. */
export function findSkillByCommand(command: string): SkillEntry | undefined {
    return command.trim().startsWith('/') ? resolveSkill(command) : undefined;
}

/** Every slash command that runs a skill. */
export function listSkillCommands(): string[] {
    return SKILL_REGISTRY.map((entry) => entry.command);
}

/** "study, diagram, quiz, security-check, state-check" for error messages. */
export function describeSkillNames(): string {
    return SKILL_REGISTRY.map((entry) => entry.name).join(', ');
}

/** Error for a skill name nobody recognises, listing what is accepted. */
export function unknownSkillError(input: string): Error {
    return new Error(`Unknown skill '${input}'. Use one of: ${describeSkillNames()}.`);
}

/** Resolve a skill or throw an error that lists the accepted names. */
export function requireSkill(input: string): SkillEntry {
    const entry = resolveSkill(input);
    if (!entry) throw unknownSkillError(input);
    return entry;
}

/** Skills offered as "go deeper" follow-ups after an explanation, in order. */
export function getFollowUpSkills(excludeId?: string): SkillEntry[] {
    return SKILL_REGISTRY.filter((entry) => entry.goal === 'understand' && entry.id !== excludeId);
}

/** Serializable registry metadata for API and web clients. */
export function describeSkillEntry(entry: SkillEntry) {
    return {
        id: entry.id,
        label: entry.label,
        icon: entry.icon,
        summary: entry.summary,
        name: entry.name,
        command: entry.command,
        artifactKind: entry.artifactKind,
        goal: entry.goal,
        output: entry.output,
        cost: entry.cost,
        background: entry.background,
    };
}
