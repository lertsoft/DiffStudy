/**
 * Tests for bundled DiffStudy skills (`explain-diff` and `visualize-diff`),
 * skill prompts, HTML artifact helpers, MCP skill endpoints, and REST skill endpoints.
 */
import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    listSkills,
    loadSkill,
    loadSkillReference,
    parseSkillFrontmatter,
    extractHtmlDocument,
    buildArtifactFilename,
    saveSkillArtifact,
} from '@diffstudy/shared/skills';
import {
    createExplainDiffSkillPrompt,
    createVisualizeDiffSkillPrompt,
    createSocraticTutorSkillPrompt,
    createSecurityAuditSkillPrompt,
    createAuditStateMachinesSkillPrompt,
    createSkillPrompt,
} from '@diffstudy/shared/llm/prompts';
import { createMCPHandlers } from '../src/mcp/server';
import { createMCPHttpApp, MCP_PROTOCOL_VERSION } from '../src/mcp/http';
import { noticeFromSnapshots } from '@diffstudy/shared/llm/unavailable';
import type { Config } from '@diffstudy/shared/config';
import { createAPIApp } from '../src/api/server';
import type { ParsedDiff } from '@diffstudy/shared/git/parser';

const sampleDiff: ParsedDiff = {
    oldFile: 'src/cache.ts',
    newFile: 'src/cache.ts',
    isNew: false,
    isDeleted: false,
    isRenamed: false,
    additions: 2,
    deletions: 1,
    hunks: [
        {
            header: '@@ -1,4 +1,5 @@',
            oldStart: 1,
            oldLines: 4,
            newStart: 1,
            newLines: 5,
            lines: [
                { type: 'context', content: 'export function cacheKey(id: string) {', oldLineNumber: 1, newLineNumber: 1 },
                { type: 'delete', content: '    return id;', oldLineNumber: 2 },
                { type: 'add', content: '    return `v2:${id}`;', newLineNumber: 2 },
                { type: 'add', content: '    // avoids stale collisions', newLineNumber: 3 },
                { type: 'context', content: '}', oldLineNumber: 3, newLineNumber: 4 },
            ],
        },
    ],
};

describe('Skill loader', () => {
    test('parseSkillFrontmatter extracts metadata and body', () => {
        const raw = `---\nname: demo\ndescription: "A demo skill"\nmetadata:\n  nested: ignored\n---\n\n# Body\nHello`;
        const parsed = parseSkillFrontmatter(raw);

        expect(parsed.metadata.name).toBe('demo');
        expect(parsed.metadata.description).toBe('A demo skill');
        expect(parsed.body).toBe('# Body\nHello');
    });

    test('listSkills discovers all five bundled skills', () => {
        const skills = listSkills();
        const ids = skills.map((s) => s.id);

        expect(ids).toEqual([
            'audit-state-machines',
            'explain-diff',
            'security-audit',
            'socratic-tutor',
            'visualize-diff',
        ]);

        const stateMachines = skills.find((s) => s.id === 'audit-state-machines');
        expect(stateMachines?.scriptsDir).toBeDefined();
        expect(stateMachines?.references).toContain('tla-and-state-machine-patterns.md');
    });

    test('loadSkill loads SKILL.md content for all five bundled skills', () => {
        const explainDiff = loadSkill('explain-diff');
        expect(explainDiff.name).toBe('explain-diff');
        expect(explainDiff.body).toContain('Background');
        expect(explainDiff.body).toContain('Quiz');

        const visualize = loadSkill('visualize-diff');
        expect(visualize.name).toBe('visualize-diff');
        expect(visualize.body).toContain('Play out scenarios');
        expect(visualize.body).toContain('Before / After');

        const tutor = loadSkill('socratic-tutor');
        expect(tutor.name).toBe('socratic-tutor');
        expect(tutor.body).toContain('Skill map');

        const secAudit = loadSkill('security-audit');
        expect(secAudit.name).toBe('security-audit');
        expect(secAudit.body).toContain('Map the system');

        const stateAudit = loadSkill('audit-state-machines');
        expect(stateAudit.name).toBe('audit-state-machines');
        expect(stateAudit.body).toContain('verify_state_model.py');
    });

    test('loadSkill rejects path traversal and unknown skills', () => {
        expect(() => loadSkill('../package.json')).toThrow('Invalid skill name');
        expect(() => loadSkill('audit-state-machines/scripts')).toThrow('Invalid skill name');
        expect(() => loadSkill('nonexistent-skill')).toThrow('Unknown skill');
    });

    test('loadSkillReference reads skill reference docs safely', () => {
        const tlaPatterns = loadSkillReference('audit-state-machines', 'tla-and-state-machine-patterns.md');
        expect(tlaPatterns.length).toBeGreaterThan(100);

        const withoutExt = loadSkillReference('audit-state-machines', 'tla-and-state-machine-patterns');
        expect(withoutExt).toBe(tlaPatterns);

        expect(() => loadSkillReference('audit-state-machines', '../SKILL.md')).toThrow('Invalid reference name');
        expect(() => loadSkillReference('audit-state-machines', 'does-not-exist')).toThrow('not found');
    });
});

describe('Skill artifact helpers', () => {
    test('extractHtmlDocument extracts fenced and raw HTML documents', () => {
        const rawHtml = '<!DOCTYPE html><html><body><h1>Hi</h1></body></html>';
        expect(extractHtmlDocument(rawHtml)).toBe(rawHtml);

        const fenced = `Here is the page:\n\`\`\`html\n${rawHtml}\n\`\`\`\nEnjoy!`;
        expect(extractHtmlDocument(fenced)).toBe(rawHtml);

        expect(extractHtmlDocument('# Just markdown\nNo html here.')).toBeNull();
    });

    test('buildArtifactFilename follows skill naming conventions', () => {
        const fixedDate = new Date(2026, 11, 2); // 2026-12-02 local time
        expect(buildArtifactFilename('explain-diff', 'Commit abc1234', fixedDate))
            .toBe('2026-12-02-study-guide-commit-abc1234.html');
        expect(buildArtifactFilename('visualize-diff', 'feature/rate-limiter', fixedDate))
            .toBe('2026-12-02-diagram-feature-rate-limiter.html');
        expect(buildArtifactFilename('anatomy', 'feature/rate-limiter', fixedDate))
            .toBe('2026-12-02-diagram-feature-rate-limiter.html');
        expect(buildArtifactFilename('security-audit', 'Local Changes', fixedDate))
            .toBe('2026-12-02-security-check-local-changes.md');
        expect(buildArtifactFilename('audit-state-machines', 'Commit abc1234', fixedDate))
            .toBe('2026-12-02-state-check-commit-abc1234.md');
        expect(buildArtifactFilename('socratic-tutor', 'Commit abc1234', fixedDate))
            .toBe('2026-12-02-quiz-commit-abc1234.md');
        expect(buildArtifactFilename('check', 'api-main-head', fixedDate))
            .toBe('2026-12-02-check-api-main-head.md');
    });

    test('saveSkillArtifact writes HTML to the target path', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-artifact-'));
        const outPath = path.join(tmpDir, 'nested', 'out.html');
        try {
            const saved = saveSkillArtifact({
                skillId: 'explain-diff',
                html: '<!DOCTYPE html><html><body>ok</body></html>',
                outPath,
            });
            expect(saved).toBe(path.resolve(outPath));
            expect(fs.readFileSync(saved, 'utf-8')).toContain('<body>ok</body>');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Skill prompt builders', () => {
    test('createExplainDiffSkillPrompt embeds SKILL.md and diff content', () => {
        const built = createExplainDiffSkillPrompt([sampleDiff], {
            format: 'html',
            scope: 'Commit abc1234',
            focus: 'Why prefix with v2?',
        });

        expect(built.skill.id).toBe('explain-diff');
        expect(built.format).toBe('html');
        expect(built.systemPrompt).toContain('# Explain Diff');
        expect(built.userPrompt).toContain('Commit abc1234');
        expect(built.userPrompt).toContain('Why prefix with v2?');
        expect(built.userPrompt).toContain('src/cache.ts');
        expect(built.userPrompt).toContain('<!DOCTYPE html>');
    });

    test('createVisualizeDiffSkillPrompt asks for a diff-grounded diagram, not a metaphor', () => {
        const built = createVisualizeDiffSkillPrompt([sampleDiff], {
            theme: 'dark',
            scope: 'Local Changes',
            focus: 'the cache key',
        });

        expect(built.skill.id).toBe('visualize-diff');
        expect(built.format).toBe('html');
        expect(built.systemPrompt).toContain('# Visualize Diff');
        expect(built.systemPrompt).not.toContain('iso-kit');
        expect(built.userPrompt).toContain('Theme: dark');
        expect(built.userPrompt).toContain('Before / After');
        expect(built.userPrompt).toContain('scenarios');
        expect(built.userPrompt).toContain('the cache key');
        expect(built.userPrompt).toContain('src/cache.ts');
        expect(built.userPrompt).toContain('Return only the HTML document.');

        const markdown = createVisualizeDiffSkillPrompt([sampleDiff], { format: 'markdown' });
        expect(markdown.format).toBe('markdown');
        expect(markdown.userPrompt).toContain('Mermaid');

        const forAgent = createVisualizeDiffSkillPrompt([sampleDiff], { audience: 'agent' });
        expect(forAgent.userPrompt).not.toContain('Return only');
    });

    test('createSocraticTutorSkillPrompt, createSecurityAuditSkillPrompt, and createAuditStateMachinesSkillPrompt embed SKILL.md and diff', () => {
        const tutor = createSocraticTutorSkillPrompt([sampleDiff], { scope: 'Local Changes' });
        expect(tutor.skill.id).toBe('socratic-tutor');
        expect(tutor.format).toBe('markdown');
        expect(tutor.systemPrompt).toContain('# Socratic Tutor');
        expect(tutor.userPrompt).toContain('src/cache.ts');

        const sec = createSecurityAuditSkillPrompt([sampleDiff], { scope: 'Commit abc1234' });
        expect(sec.skill.id).toBe('security-audit');
        expect(sec.format).toBe('markdown');
        expect(sec.systemPrompt).toContain('# Security Audit');
        expect(sec.userPrompt).toContain('trust-boundary');

        const sm = createAuditStateMachinesSkillPrompt([sampleDiff], { scope: 'Branches main...feat' });
        expect(sm.skill.id).toBe('audit-state-machines');
        expect(sm.format).toBe('markdown');
        expect(sm.systemPrompt).toContain('# Audit State Machines');
        expect(sm.systemPrompt).toContain('verify_state_model.py');
        expect(sm.userPrompt).toContain('stateDiagram-v2');
    });

    test('createSkillPrompt dispatches by skill id', () => {
        const explainBuilt = createSkillPrompt('explain-diff', [sampleDiff], { format: 'markdown' });
        expect(explainBuilt.skill.id).toBe('explain-diff');
        expect(explainBuilt.format).toBe('markdown');

        expect(createSkillPrompt('visualize-diff', [sampleDiff], { theme: 'light' }).skill.id).toBe('visualize-diff');
        expect(createSkillPrompt('diagram', [sampleDiff]).skill.id).toBe('visualize-diff');
        expect(createSkillPrompt('anatomy', [sampleDiff]).skill.id).toBe('visualize-diff');

        expect(createSkillPrompt('socratic-tutor', [sampleDiff]).skill.id).toBe('socratic-tutor');
        expect(createSkillPrompt('security-audit', [sampleDiff]).skill.id).toBe('security-audit');
        expect(createSkillPrompt('audit-state-machines', [sampleDiff]).skill.id).toBe('audit-state-machines');
    });
});

describe('MCP skill integration', () => {
    const gitMock = {
        repoPath: '/work/demo',
        getLocalDiff: async () => [sampleDiff],
        getCommitDiff: async () => [sampleDiff],
        getBranchDiff: async () => [sampleDiff],
    } as any;
    const noProvider = {
        loadConfigFn: () => ({ provider: 'openai' as const, model: 'gpt-4o', apiKey: '', useCLI: false, providerSource: 'chosen' as const }),
        isLLMAvailableFn: () => false,
        buildNoticeFn: async (config?: Config) => noticeFromSnapshots([], config),
    };

    test('listTools exposes the skill tools under their new names only', async () => {
        const handlers = createMCPHandlers({ git: gitMock });
        const { tools } = await handlers.listTools();
        const names = tools.map((t) => t.name);

        for (const name of ['get_skill', 'get_skill_brief', 'run_skill', 'run_check', 'suggest_skills']) {
            expect(names).toContain(name);
        }
        for (const old of ['list_skills', 'brief_skill', 'explain_diff', 'anatomy_diff', 'socratic_tutor_diff', 'security_audit_diff', 'audit_state_machines_diff', 'check_diff', 'review_diff']) {
            expect(names).not.toContain(old);
        }
    });

    test('get_skill lists all five skills and reads instructions and references', async () => {
        const handlers = createMCPHandlers({ git: gitMock });

        const listRes = await handlers.callTool('get_skill', {});
        for (const label of ['Study guide', 'Visual diagram', 'Quiz me', 'Security check', 'State & workflow check']) {
            expect(listRes.content[0].text).toContain(label);
        }

        const skillRes = await handlers.callTool('get_skill', { skill: 'study' });
        expect(skillRes.content[0].text).toContain('# Explain Diff');

        const byId = await handlers.callTool('get_skill', { skill: 'explain-diff' });
        expect(byId.content[0].text).toContain('# Explain Diff');

        const diagram = await handlers.callTool('get_skill', { skill: 'diagram' });
        expect(diagram.content[0].text).toContain('# Visualize Diff');
        const legacy = await handlers.callTool('get_skill', { skill: 'anatomy' });
        expect(legacy.content[0].text).toContain('# Visualize Diff');

        const smRefRes = await handlers.callTool('get_skill', {
            skill: 'state-check',
            reference: 'tla-and-state-machine-patterns.md',
        });
        expect(smRefRes.content[0].text.length).toBeGreaterThan(100);
    });

    test('run_skill without a provider returns the notice, never the prompt or diff', async () => {
        const handlers = createMCPHandlers({ git: gitMock, ...noProvider });

        for (const skill of ['study', 'diagram', 'quiz', 'security-check', 'state-check']) {
            const res = await handlers.callTool('run_skill', { skill });
            expect(res.isError).toBe(true);
            expect(res.content[0].text).toContain('No AI provider is set up yet.');
            expect(res.content[0].text).toContain('openai is selected, but OPENAI_API_KEY is not set.');
            expect(res.content[0].text).toContain(`call get_skill_brief with {"skill":"${skill}"`);
            expect(res.content[0].text).not.toContain('src/cache.ts');
            expect(res.content[0].text).not.toContain('# Explain Diff');
        }
    });

    test('get_skill_brief embeds the skill instructions and the diff', async () => {
        const handlers = createMCPHandlers({ git: gitMock });
        const res = await handlers.callTool('get_skill_brief', { skill: 'state-check', commit: 'abc1234' });
        expect(res.content[0].text).toContain('# Audit State Machines');
        expect(res.content[0].text).toContain('verify_state_model.py');
        expect(res.content[0].text).toContain('src/cache.ts');
    });

    test('resources and prompts expose all five skills over MCP HTTP', async () => {
        const handlers = createMCPHandlers({ git: gitMock, transport: 'http' });
        const app = createMCPHttpApp({ handlers });

        const rpc = (method: string, params?: Record<string, unknown>) => {
            const nameHeader = method === 'resources/read'
                ? params?.uri as string | undefined
                : method === 'prompts/get' || method === 'tools/call'
                    ? params?.name as string | undefined
                    : undefined;
            return app.request('/mcp', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
                    'Mcp-Method': method,
                    ...(nameHeader ? { 'Mcp-Name': nameHeader } : {}),
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
            });
        };

        const promptsRes = await rpc('prompts/list');
        const promptsJson = await promptsRes.json();
        const promptNames = promptsJson.result.prompts.map((p: { name: string }) => p.name);
        expect(promptNames).toEqual(['check', 'diagram', 'quiz', 'security-check', 'state-check', 'study']);
        const study = promptsJson.result.prompts.find((p: { name: string }) => p.name === 'study');
        expect(study.title).toBe('Study guide');

        const getPromptRes = await rpc('prompts/get', { name: 'study', arguments: { format: 'markdown' } });
        const getPromptJson = await getPromptRes.json();
        expect(getPromptRes.status).toBe(200);
        expect(getPromptJson.result.messages[0].content.text).toContain('# Explain Diff');
        expect(getPromptJson.result.messages[0].content.text).toContain('# DiffStudy brief: Study guide');

        const skillResourceRes = await rpc('resources/read', { uri: 'skill://visualize-diff' });
        const skillResourceJson = await skillResourceRes.json();
        expect(skillResourceRes.status).toBe(200);
        expect(skillResourceJson.result.cacheScope).toBe('public');
        expect(skillResourceJson.result.contents[0].text).toContain('Play out scenarios');

        const smRefResourceRes = await rpc('resources/read', {
            uri: 'skill://audit-state-machines/references/tla-and-state-machine-patterns.md',
        });
        expect(smRefResourceRes.status).toBe(200);
        expect((await smRefResourceRes.json()).result.contents[0].text.length).toBeGreaterThan(100);
    });
});

describe('REST API skill endpoints', () => {
    const app = createAPIApp();

    test('GET /skills lists all five bundled skills', async () => {
        const res = await app.request('/skills');
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.success).toBe(true);
        const ids = json.data.map((s: { id: string }) => s.id);
        expect(ids).toEqual([
            'audit-state-machines',
            'explain-diff',
            'security-audit',
            'socratic-tutor',
            'visualize-diff',
        ]);
    });

    test('GET /skills/:id returns skill body and reference docs', async () => {
        const res = await app.request('/skills/explain-diff');
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.data.id).toBe('explain-diff');
        expect(json.data.body).toContain('# Explain Diff');

        const refRes = await app.request('/skills/state-check?reference=tla-and-state-machine-patterns.md');
        expect(refRes.status).toBe(200);
        const refJson = await refRes.json();
        expect(refJson.data.content.length).toBeGreaterThan(100);

        const legacyRes = await app.request('/skills/anatomy');
        expect(legacyRes.status).toBe(200);
        expect((await legacyRes.json()).data.id).toBe('visualize-diff');

        const missingRes = await app.request('/skills/does-not-exist');
        expect(missingRes.status).toBe(404);
    });

    test('POST /skills/:id/run validates unknown skills', async () => {
        const res = await app.request('/skills/unknown-skill/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
        });
        expect(res.status).toBe(404);
    });
});
