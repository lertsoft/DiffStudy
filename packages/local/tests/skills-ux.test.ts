/**
 * Tests for background skill UX: registry, question routing, diff signals,
 * result caching, the pre-merge check, and the terminal slash commands.
 */
import { describe, test, expect } from 'bun:test';
import {
    BUILTIN_SKILL_IDS,
    SKILL_REGISTRY,
    findSkillByCommand,
    getFollowUpSkills,
    routeQuestion,
    routeSkill,
    detectDiffSignals,
    suggestSkills,
    parseSkillsBackgroundMode,
    hashDiffs,
    SkillResultCache,
} from '@diffstudy/shared/skills';
import {
    listCachedResults,
    planCheck,
    runCheck,
    runSkillOnDiffs,
    formatCheckResult,
    type SkillRunResult,
} from '@diffstudy/shared/skills/runner';
import { getMatchingCommands, isKnownCommand, commandNeedsChanges } from '../src/cli/slashCommands';
import type { ParsedDiff } from '@diffstudy/shared/git/parser';
import type { ChatMessage } from '@diffstudy/shared/llm/client';

function makeDiff(file: string, added: string[], deleted: string[] = []): ParsedDiff {
    let newLine = 1;
    let oldLine = 1;
    return {
        oldFile: file,
        newFile: file,
        isBinary: false,
        isNew: false,
        isDeleted: false,
        isRenamed: false,
        additions: added.length,
        deletions: deleted.length,
        hunks: [{
            header: '@@ -1,1 +1,1 @@',
            oldStart: 1,
            oldLines: deleted.length,
            newStart: 1,
            newLines: added.length,
            lines: [
                ...deleted.map((content) => ({ type: 'delete' as const, content, oldLineNumber: oldLine++ })),
                ...added.map((content) => ({ type: 'add' as const, content, newLineNumber: newLine++ })),
            ],
        }],
    };
}

const plainDiff = makeDiff('src/format.ts', ['export const pad = (s: string) => s.padStart(2, "0");']);
const securityDiff = makeDiff('src/api/server.ts', [
    'const body = await c.req.json();',
    'Bun.spawn([body.cmd]);',
]);
const stateDiff = makeDiff('src/jobs.ts', [
    "if (job.status === 'running') {",
    "    job.status = 'completed';",
    '}',
]);

function fakeLLM(reply: (messages: ChatMessage[]) => string = () => 'ok') {
    const calls: ChatMessage[][] = [];
    return {
        calls,
        chat: async (messages: ChatMessage[]) => {
            calls.push(messages);
            return { content: reply(messages) };
        },
    };
}

describe('Skill registry', () => {
    test('covers every bundled skill exactly once with unique commands', () => {
        expect(SKILL_REGISTRY.map((e) => e.id).sort()).toEqual([...BUILTIN_SKILL_IDS].sort());
        const commands = SKILL_REGISTRY.map((e) => e.command);
        expect(new Set(commands).size).toBe(commands.length);
    });

    test('resolves slash commands', () => {
        expect(findSkillByCommand('/study')?.id).toBe('explain-diff');
        expect(findSkillByCommand('/QUIZ')?.id).toBe('socratic-tutor');
        expect(findSkillByCommand('/explain')).toBeUndefined();
    });

    test('follow-ups are the "understand" skills', () => {
        expect(getFollowUpSkills().map((e) => e.id)).toEqual(['explain-diff', 'visualize-diff', 'socratic-tutor']);
        expect(getFollowUpSkills('visualize-diff').map((e) => e.id)).not.toContain('visualize-diff');
    });
});

describe('routeQuestion', () => {
    const cases: Array<[string, string | null]> = [
        ['Is this safe?', 'security-audit'],
        ['Is this safe to merge?', 'check'],
        ['Any XSS vulnerability here?', 'security-audit'],
        ['Can this cause a race condition?', 'audit-state-machines'],
        ['What happens if the job gets stuck?', 'audit-state-machines'],
        ['Quiz me on this change', 'socratic-tutor'],
        ['Teach me how the cache works', 'socratic-tutor'],
        ['Quiz me on the security fix', 'socratic-tutor'],
        ['Draw how the request flows', 'visualize-diff'],
        ['Make a flowchart of the retry path', 'visualize-diff'],
        ['Walk me through this diff', 'explain-diff'],
        ['What does this change do?', null],
        ['Why was the auth header renamed?', null],
        ['/security-check', null],
        ['', null],
    ];

    for (const [question, expected] of cases) {
        test(`"${question}" -> ${expected ?? 'plain answer'}`, () => {
            const route = routeQuestion(question);
            expect(route ? (route.kind === 'check' ? 'check' : route.skillId) : null).toBe(expected);
        });
    }

    test('routeSkill only returns skill routes and reports the matched phrase', () => {
        expect(routeSkill('Is this safe?')?.matched.toLowerCase()).toBe('is this safe');
        expect(routeSkill('Is this safe to merge?')).toBeNull();
    });
});

describe('Diff signals and suggestions', () => {
    test('plain diffs produce no signals', () => {
        expect(detectDiffSignals([plainDiff])).toEqual([]);
    });

    test('security-sensitive lines produce a security signal with evidence', () => {
        const [signal] = detectDiffSignals([securityDiff]);
        expect(signal.skillId).toBe('security-audit');
        expect(signal.reason).toContain('shell execution');
        expect(signal.evidence[0]).toMatch(/^src\/api\/server\.ts:\d+$/);
    });

    test('several state transitions produce a state signal', () => {
        const signals = detectDiffSignals([stateDiff]);
        expect(signals.map((s) => s.skillId)).toContain('audit-state-machines');
    });

    test('large diffs suggest a study guide', () => {
        const files = Array.from({ length: 6 }, (_, i) => makeDiff(`src/file${i}.ts`, ['x']));
        expect(detectDiffSignals(files).map((s) => s.skillId)).toEqual(['explain-diff']);
    });

    test('suggestion modes control visibility and background runs', () => {
        expect(suggestSkills([securityDiff], 'off')).toEqual([]);
        expect(suggestSkills([securityDiff], 'suggest')[0].autoRun).toBe(false);
        expect(suggestSkills([securityDiff], 'auto')[0].autoRun).toBe(true);

        const bigSecurityDiff = makeDiff('src/auth/login.ts', Array.from({ length: 450 }, () => 'const token = 1;'));
        expect(suggestSkills([bigSecurityDiff], 'auto').find((s) => s.skillId === 'security-audit')?.autoRun).toBe(false);

        const files = Array.from({ length: 6 }, (_, i) => makeDiff(`src/file${i}.ts`, ['x']));
        expect(suggestSkills(files, 'auto')[0].autoRun).toBe(false);
    });

    test('parses the background mode setting', () => {
        expect(parseSkillsBackgroundMode(undefined)).toBe('suggest');
        expect(parseSkillsBackgroundMode('AUTO')).toBe('auto');
        expect(parseSkillsBackgroundMode('off')).toBe('off');
        expect(parseSkillsBackgroundMode('banana')).toBe('suggest');
    });
});

describe('Result cache', () => {
    test('hashDiffs is stable and content-sensitive', () => {
        expect(hashDiffs([plainDiff])).toBe(hashDiffs([makeDiff('src/format.ts', ['export const pad = (s: string) => s.padStart(2, "0");'])]));
        expect(hashDiffs([plainDiff])).not.toBe(hashDiffs([securityDiff]));
    });

    test('evicts the least recently used entry', () => {
        const cache = new SkillResultCache<number>(2);
        cache.set('a', 1);
        cache.set('b', 2);
        cache.get('a');
        cache.set('c', 3);
        expect(cache.has('a')).toBe(true);
        expect(cache.has('b')).toBe(false);
        expect(cache.size).toBe(2);
    });
});

describe('runSkillOnDiffs', () => {
    test('reuses the cached result for the same diff', async () => {
        const cache = new SkillResultCache<SkillRunResult>();
        const llm = fakeLLM(() => '## Findings');

        const first = await runSkillOnDiffs(llm, 'security-audit', [securityDiff], { cache });
        const second = await runSkillOnDiffs(llm, 'security-audit', [securityDiff], { cache });
        const refreshed = await runSkillOnDiffs(llm, 'security-audit', [securityDiff], { cache, refresh: true });

        expect(first.cached).toBe(false);
        expect(second.cached).toBe(true);
        expect(refreshed.cached).toBe(false);
        expect(llm.calls.length).toBe(2);
        expect(first.label).toBe('Security check');
    });

    test('never caches tutor conversations', async () => {
        const cache = new SkillResultCache<SkillRunResult>();
        const llm = fakeLLM(() => 'What does line 2 do?');

        await runSkillOnDiffs(llm, 'socratic-tutor', [plainDiff], { cache });
        await runSkillOnDiffs(llm, 'socratic-tutor', [plainDiff], { cache });
        expect(llm.calls.length).toBe(2);
        expect(cache.size).toBe(0);
    });

    test('sends tutor history and the latest message after the skill prompt', async () => {
        const llm = fakeLLM();
        await runSkillOnDiffs(llm, 'socratic-tutor', [plainDiff], {
            history: [{ role: 'assistant', content: 'Q1' }],
            message: 'A1',
        });
        const roles = llm.calls[0].map((m) => m.role);
        expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
        expect(llm.calls[0][3].content).toBe('A1');
    });

    test('extracts HTML for HTML skills', async () => {
        const llm = fakeLLM(() => '```html\n<!DOCTYPE html><html><body>Guide</body></html>\n```');
        const result = await runSkillOnDiffs(llm, 'explain-diff', [plainDiff], { format: 'html', cache: new SkillResultCache() });
        expect(result.html).toContain('<body>Guide</body>');
    });

    test('listCachedResults skips question-specific runs', async () => {
        const cache = new SkillResultCache<SkillRunResult>();
        const llm = fakeLLM();
        await runSkillOnDiffs(llm, 'security-audit', [securityDiff], { cache, focus: 'Is this safe?' });
        expect(listCachedResults(hashDiffs([securityDiff]), cache)).toEqual([]);

        await runSkillOnDiffs(llm, 'security-audit', [securityDiff], { cache });
        expect(listCachedResults(hashDiffs([securityDiff]), cache).map((r) => r.skillId)).toEqual(['security-audit']);
    });
});

describe('Pre-merge check', () => {
    test('plans only the audits the diff calls for', () => {
        expect(planCheck([plainDiff]).run).toEqual([]);
        expect(planCheck([securityDiff]).run).toEqual(['security-audit']);
        expect(planCheck([plainDiff], ['audit-state-machines']).run).toEqual(['audit-state-machines']);
        expect(planCheck([securityDiff]).skipped.map((s) => s.id)).toEqual(['audit-state-machines']);
    });

    test('runs review and audits in parallel and keeps going when one fails', async () => {
        const llm = {
            chat: async (messages: ChatMessage[]) => {
                if (messages[0].content.includes('security-audit')) throw new Error('rate limited');
                return { content: 'Looks fine' };
            },
        };
        const result = await runCheck(llm, [securityDiff], { cache: new SkillResultCache() });

        expect(result.sections.map((s) => s.id)).toEqual(['review', 'security-audit']);
        expect(result.sections[0].content).toBe('Looks fine');
        expect(result.sections[1].error).toBe(true);
        expect(result.sections[1].content).toContain('rate limited');
        expect(formatCheckResult(result)).toContain('Skipped: State & workflow check');
    });
});

describe('Terminal slash commands', () => {
    test('list /check and every registry command, and nothing else for skills', () => {
        const all = getMatchingCommands('/').map((c) => c.cmd);
        expect(all).toContain('/check');
        for (const entry of SKILL_REGISTRY) expect(all).toContain(entry.command);
        expect(getMatchingCommands('/quiz').map((c) => c.cmd)).toEqual(['/quiz']);
    });

    test('know which commands need a diff; removed aliases are unknown', () => {
        expect(isKnownCommand('/visual')).toBe(false);
        expect(isKnownCommand('/tutor-end')).toBe(false);
        expect(commandNeedsChanges('/check')).toBe(true);
        expect(commandNeedsChanges('/end')).toBe(false);
    });
});
