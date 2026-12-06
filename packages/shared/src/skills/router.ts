import type { BuiltinSkillId } from './loader';
import { getSkillEntry, type SkillEntry } from './registry';

export interface SkillRoute {
    skillId: BuiltinSkillId;
    entry: SkillEntry;
    /** The phrase in the question that selected this skill. */
    matched: string;
}

/** Where a free-form question goes: one skill, or the full pre-merge check. */
export type QuestionRoute =
    | ({ kind: 'skill' } & SkillRoute)
    | { kind: 'check'; label: 'Check'; matched: string };

interface RouteRule {
    target: BuiltinSkillId | 'check';
    patterns: RegExp[];
    /**
     * Topic words ("security", "state machine") only route when the question
     * also asks for an assessment; "explain the state machine change" is a
     * plain question, "any security issues here?" is a check.
     */
    topics?: RegExp[];
}

const ASSESSMENT_INTENT = /\b(?:check|audit|review|scan|find|look\s+for|any|is\s+there|are\s+there|risk\w*|safe|concern\w*|issues?|problems?|holes?|bugs?|wrong)\b/i;

// Ordered by precedence: a learner asking to be quizzed about a security fix
// wants the tutor, a merge-readiness question wants the whole check, and an
// explicit drawing request beats a generic "how".
const ROUTE_RULES: RouteRule[] = [
    {
        target: 'socratic-tutor',
        patterns: [
            /\b(?:teach|tutor|quiz|drill|test)\s+me\b/i,
            /\bhelp\s+me\s+(?:master|learn)\b/i,
            /\btest\s+my\s+(?:understanding|knowledge)\b/i,
        ],
    },
    {
        target: 'check',
        patterns: [
            /\b(?:safe|ready|ok|okay|good)\s+to\s+(?:merge|ship|land|deploy|release)\b/i,
            /\b(?:can|should)\s+(?:i|we)\s+(?:merge|ship|land)\b/i,
            /\breview\s+(?:my|this|the)\s+(?:pr|pull\s+request|branch|changes?)\b/i,
            /\bpre[-\s]?merge\b/i,
        ],
    },
    {
        target: 'visualize-diff',
        patterns: [
            /\b(?:draw|illustrate|visuali[sz]e|sketch)\b/i,
            /\b(?:flow\s*chart|sequence\s+diagram)\b/i,
            /\b(?:diagram|figure|picture)\s+(?:of|for|showing)\b/i,
            /\b(?:show|give|make)\s+me\s+(?:a\s+)?(?:diagram|picture|visual)\b/i,
        ],
    },
    {
        target: 'security-audit',
        patterns: [
            /\bis\s+(?:this|it|that)\s+(?:safe|secure)\b/i,
            /\b(?:insecure|unsafe)\b/i,
            /\b(?:leak\w*|expos\w*)\s+(?:secrets?|tokens?|credentials?|keys?|data)\b/i,
        ],
        topics: [
            /\b(?:security|vulnerab\w*|exploit\w*)\b/i,
            /\b(?:injection|xss|csrf|ssrf|rce|path\s+traversal)\b/i,
        ],
    },
    {
        target: 'audit-state-machines',
        patterns: [
            /\brace\s+conditions?\b/i,
            /\b(?:data\s+)?races?\b(?=[^a-z]*$)/i,
            /\b(?:can|could|will|might|is)\s+(?:this|it|that|there)\b[^?.!]{0,24}\brace\b/i,
            /\bracy\b/i,
            /\b(?:deadlock\w*|livelock\w*)\b/i,
            /\b(?:invalid|inconsistent|impossible)\s+states?\b/i,
            /\b(?:get|gets|getting|got)\s+stuck\b/i,
            /\b(?:double[-\s]submit|out\s+of\s+order)\b/i,
        ],
        topics: [
            /\bstate\s+(?:machine|transition)s?\b/i,
            /\b(?:concurren\w*|idempoten\w*)\b/i,
        ],
    },
    {
        target: 'explain-diff',
        patterns: [
            /\bwalk\s+me\s+through\b/i,
            /\bstudy\s+guide\b/i,
            /\bstep[-\s]by[-\s]step\b/i,
            /\bdeep[-\s]dive\b/i,
        ],
    },
];

function matchRule(rule: RouteRule, text: string): string | null {
    for (const pattern of rule.patterns) {
        const match = text.match(pattern);
        if (match) return match[0];
    }
    if (rule.topics && ASSESSMENT_INTENT.test(text)) {
        for (const pattern of rule.topics) {
            const match = text.match(pattern);
            if (match) return match[0];
        }
    }
    return null;
}

/**
 * Decide where a free-form question goes: a skill, the pre-merge check, or
 * `null` for a plain answer. Slash commands are never routed.
 */
export function routeQuestion(question: string): QuestionRoute | null {
    const text = question.trim();
    if (!text || text.startsWith('/')) return null;

    for (const rule of ROUTE_RULES) {
        const matched = matchRule(rule, text);
        if (!matched) continue;
        if (rule.target === 'check') return { kind: 'check', label: 'Check', matched };
        const entry = getSkillEntry(rule.target);
        if (entry) return { kind: 'skill', skillId: rule.target, entry, matched };
    }

    return null;
}

/** Like `routeQuestion`, but only skill routes (merge-readiness questions return `null`). */
export function routeSkill(question: string): SkillRoute | null {
    const route = routeQuestion(question);
    if (!route || route.kind !== 'skill') return null;
    return { skillId: route.skillId, entry: route.entry, matched: route.matched };
}

/**
 * Phrases the product advertises (Web starter chips, guide, README, agent
 * skill). Each must route to its skill; tests enforce it.
 */
export const ADVERTISED_ROUTES: ReadonlyArray<{ phrase: string; target: BuiltinSkillId | 'check' }> = [
    { phrase: 'Is this safe?', target: 'security-audit' },
    { phrase: 'Can this race?', target: 'audit-state-machines' },
    { phrase: 'Quiz me', target: 'socratic-tutor' },
    { phrase: 'Walk me through it', target: 'explain-diff' },
    { phrase: 'Draw how this works', target: 'visualize-diff' },
    { phrase: 'Is this branch safe to merge?', target: 'check' },
];
