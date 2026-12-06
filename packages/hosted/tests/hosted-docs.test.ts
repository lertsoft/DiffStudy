import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { guideHtml } from '@diffstudy/shared/docs';

let scriptRun = 0;

beforeAll(() => {
    GlobalRegistrator.register();
});

afterAll(async () => {
    await GlobalRegistrator.unregister();
});

describe('shared documentation integrity', () => {
    test('contains zero inline scripts or inline style attributes for strict CSP', () => {
        // Every script tag must be an external module without inline body.
        expect(guideHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
        expect(guideHtml).not.toMatch(/\sstyle=/i);
    });

    test('every internal fragment anchor resolves to an element id', () => {
        document.documentElement.innerHTML = guideHtml;
        const anchors = Array.from(document.querySelectorAll('a[href^="#"]'));
        expect(anchors.length).toBeGreaterThan(10);

        for (const anchor of anchors) {
            const href = anchor.getAttribute('href') ?? '';
            const id = href.slice(1);
            expect(document.getElementById(id), `Missing target for #${id}`).not.toBeNull();
        }
    });

    test('documents all CLI commands, MCP tools/resources, and key exported functions', () => {
        const requiredTerms = [
            // CLI commands
            'diffstudy local',
            'diffstudy commit',
            'diffstudy branch',
            'diffstudy explain',
            'diffstudy review',
            'diffstudy summary',
            'diffstudy export',
            'diffstudy history',
            'diffstudy web',
            'diffstudy config',
            'diffstudy serve --mcp',
            'diffstudy serve --mcp-http',
            'diffstudy serve --api',
            // MCP tools & resources
            'get_local_diff',
            'get_commit_diff',
            'get_branch_diff',
            'get_commit_history',
            'explain_diff',
            'review_diff',
            'ask_about_diff',
            'diff://local',
            'diff://staged',
            // Exported programmatic functions & classes
            'GitExtractor',
            'DiffParser',
            'DiffFormatter',
            'resolveRepoDir',
            'resolveAllowedRepoDir',
            'withRepoMutationLock',
            'LLMClient',
            'createExplainPrompt',
            'createReviewPrompt',
            'createSummaryPrompt',
            'createQuestionPrompt',
            'createLineQuestionPrompt',
            'createImpactPrompt',
            'createHighlightsPrompt',
            'loadConfig',
            'isLLMAvailable',
            'readEnv',
            'isOriginAllowed',
            'createAPIApp',
            'startAPIServer',
            'createMCPHandlers',
            'createMCPHttpApp',
            'checkForUpdates',
            'createHostedApp',
            'parseHostedPath',
            'resolveUserInput',
            'rankFiles',
            'resolvePullNeighbors',
            'selectDiffForModel',
        ];

        for (const term of requiredTerms) {
            expect(guideHtml, `Expected guide.html to document "${term}"`).toContain(term);
        }
    });
});

describe('interactive guide behavior', () => {
    beforeEach(async () => {
        localStorage.clear();
        document.documentElement.removeAttribute('data-theme');
        document.documentElement.innerHTML = guideHtml.replace('data-edition="local"', 'data-edition="hosted"');
        await import(`../../../go-source/web/docs/guide.js?testRun=${++scriptRun}`);
    });

    test('search filters topics, renders matching snippets, and resets on Escape', () => {
        const query = document.getElementById('query') as HTMLInputElement;
        const results = document.getElementById('search-results') as HTMLElement;
        const topics = document.getElementById('topics') as HTMLElement;
        const resultList = document.getElementById('result-list') as HTMLElement;

        query.value = 'withRepoMutationLock';
        query.dispatchEvent(new Event('input', { bubbles: true }));

        expect(results.hidden).toBe(false);
        expect(topics.hidden).toBe(true);
        expect(resultList.querySelectorAll('li').length).toBeGreaterThanOrEqual(1);
        expect(resultList.querySelector('.result-snippet')?.textContent?.length).toBeGreaterThan(10);

        query.focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(query.value).toBe('');
        expect(results.hidden).toBe(true);
        expect(topics.hidden).toBe(false);
    });

    test('prompt category filter toggles visible agent prompts', () => {
        const mcpFilter = document.querySelector('[data-prompt-filter="mcp"]') as HTMLButtonElement;
        const allFilter = document.querySelector('[data-prompt-filter="all"]') as HTMLButtonElement;
        const prompts = Array.from(document.querySelectorAll<HTMLElement>('#agent-prompts article[data-prompt-category]'));

        expect(prompts.length).toBe(11);

        mcpFilter.click();
        expect(mcpFilter.getAttribute('aria-pressed')).toBe('true');
        expect(allFilter.getAttribute('aria-pressed')).toBe('false');

        const visibleMcp = prompts.filter((node) => !node.hidden);
        expect(visibleMcp.length).toBe(2);
        expect(visibleMcp.every((node) => node.dataset.promptCategory === 'mcp')).toBe(true);

        allFilter.click();
        expect(prompts.every((node) => !node.hidden)).toBe(true);
    });

    test('theme toggle persists hosted theme preference', () => {
        const toggle = document.getElementById('guide-theme-toggle') as HTMLButtonElement;
        expect(toggle).not.toBeNull();

        toggle.click();
        expect(document.documentElement.dataset.theme).toBe('dark');
        expect(localStorage.getItem('diffstudy.theme')).toBe('dark');

        toggle.click();
        expect(document.documentElement.dataset.theme).toBe('light');
        expect(localStorage.getItem('diffstudy.theme')).toBe('light');
    });

    test('copy buttons attach to code blocks and prompt blockquotes', () => {
        const copyButtons = document.querySelectorAll('.copyable > button');
        expect(copyButtons.length).toBeGreaterThanOrEqual(15);
    });
});
