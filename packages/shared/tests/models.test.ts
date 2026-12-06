import { describe, expect, test } from 'bun:test';
import {
    listAPIModels,
    parseAgyModels,
    parseAnthropicModels,
    parseCodexModels,
    parseCursorModels,
    parseGoogleModels,
    parseOpenAIModels,
    parsePiModels,
    resolveDefaultModel,
} from '../src/harness/models';
import { effectiveModel, modelLabel } from '../src/config';

const answer = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('model lists from each CLI', () => {
    test('Cursor: "id - Name" lines with the default marked', () => {
        const out = 'Available models\n\nauto - Auto (default)\ncomposer-2.5 - Composer 2.5\ngrok-4.7-low-fast - Grok 4.7 Low Fast\u200B\u200B\n';
        expect(parseCursorModels(out)).toEqual([
            { id: 'auto', label: 'Auto', default: true },
            { id: 'composer-2.5', label: 'Composer 2.5' },
            { id: 'grok-4.7-low-fast', label: 'Grok 4.7 Low Fast' },
        ]);
    });

    test('Codex: JSON, hidden models dropped, sorted by priority, with thinking levels', () => {
        const out = JSON.stringify({
            models: [
                { slug: 'gpt-b', display_name: 'B', visibility: 'list', priority: 2, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
                { slug: 'hidden', visibility: 'hide', priority: 0 },
                { slug: 'gpt-a', display_name: 'A', visibility: 'list', priority: 1 },
            ],
        });
        expect(parseCodexModels(out)).toEqual([
            { id: 'gpt-a', label: 'A', default: true },
            { id: 'gpt-b', label: 'B', efforts: ['low', 'high'] },
        ]);
        expect(parseCodexModels(out, 'gpt-b').find((m) => m.default)?.id).toBe('gpt-b');
        expect(parseCodexModels('not json')).toEqual([]);
    });

    test('Pi: a provider and model table, ids as provider/model', () => {
        const out = 'provider   model                 context\nai-gw      anthropic/claude-x    1M\nlocal      glm-5                 1M\n';
        expect(parsePiModels(out, { provider: 'local', model: 'glm-5' })).toEqual([
            { id: 'ai-gw/anthropic/claude-x', label: 'anthropic/claude-x (ai-gw)' },
            { id: 'local/glm-5', label: 'glm-5 (local)', default: true },
        ]);
    });

    test('Antigravity: model lines, status lines skipped', () => {
        expect(parseAgyModels('Fetching available models...\n- gemini-4-neon - Gemini 4 Neon\ngemini-4-argon\n')).toEqual([
            { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
            { id: 'gemini-4-argon' },
        ]);
    });
});

describe('model lists from API keys and local servers', () => {
    test('OpenAI: chat models only, newest first', () => {
        const body = { data: [
            { id: 'gpt-4o', created: 100 },
            { id: 'text-embedding-3-large', created: 300 },
            { id: 'gpt-5.2', created: 200 },
            { id: 'gpt-5.2-pro', created: 250 },
            { id: 'whisper-1', created: 50 },
            { id: 'dall-e-3', created: 60 },
        ] };
        expect(parseOpenAIModels(body, 'openai')).toEqual([{ id: 'gpt-5.2' }, { id: 'gpt-4o' }]);
    });

    test('Ollama and LM Studio: the server order, embedding models dropped', () => {
        const body = { data: [{ id: 'qwen3:8b' }, { id: 'nomic-embed-text' }, { id: 'llama3.2' }] };
        expect(parseOpenAIModels(body, 'ollama')).toEqual([{ id: 'qwen3:8b' }, { id: 'llama3.2' }]);
    });

    test('Anthropic: the order the API gives, newest first', () => {
        const body = { data: [{ id: 'claude-opus-5', display_name: 'Claude Opus 5' }, { id: 'claude-sonnet-4' }] };
        expect(parseAnthropicModels(body)).toEqual([{ id: 'claude-opus-5', label: 'Claude Opus 5' }, { id: 'claude-sonnet-4' }]);
    });

    test('Google: Gemini models that generate content, previews last', () => {
        const body = { models: [
            { name: 'models/gemini-3-pro-preview', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
        ] };
        expect(parseGoogleModels(body)).toEqual([{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }, { id: 'gemini-3-pro-preview' }]);
    });

    test('the first listed model is the default', async () => {
        const list = await listAPIModels({ provider: 'ollama', apiKey: 'local', baseUrl: 'http://localhost:11434/v1' }, { fetch: answer({ data: [{ id: 'qwen3:8b' }, { id: 'llama3.2' }] }) });
        expect(list).toEqual({ models: [{ id: 'qwen3:8b', default: true }, { id: 'llama3.2' }], source: 'api' });
    });

    test('explains an empty server, a refused key, a missing key, and a stopped server', async () => {
        const ollama = { provider: 'ollama' as const, apiKey: 'local', baseUrl: 'http://localhost:11434/v1' };
        expect((await listAPIModels(ollama, { fetch: answer({ data: [] }) })).error).toContain('ollama pull');
        const refused = await listAPIModels({ provider: 'openai', apiKey: 'sk-bad' }, { fetch: answer({ error: { message: 'Incorrect API key' } }, 401) });
        expect(refused.error).toBe('OpenAI API answered 401 Incorrect API key.');
        expect((await listAPIModels({ provider: 'anthropic', apiKey: '' })).error).toContain('ANTHROPIC_API_KEY');
        const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
        expect((await listAPIModels(ollama, { fetch: down })).error).toBe('Ollama is not running at http://localhost:11434/v1.');
    });

    test('resolving the default remembers it for labels and provenance', async () => {
        const config = { provider: 'lmstudio' as const, model: '', apiKey: 'local', baseUrl: 'http://127.0.0.1:9/v1' };
        expect(modelLabel(config)).toBe('lmstudio');
        expect(await resolveDefaultModel(config, { fetch: answer({ data: [{ id: 'qwen3-coder' }] }) })).toBe('qwen3-coder');
        expect(effectiveModel(config)).toBe('qwen3-coder');
        expect(modelLabel(config)).toBe('lmstudio/qwen3-coder');
        expect(modelLabel({ ...config, model: 'chosen' })).toBe('lmstudio/chosen');
    });

    test('reloading the list moves the default that runs', async () => {
        const config = { provider: 'lmstudio' as const, model: '', apiKey: 'local', baseUrl: 'http://127.0.0.1:10/v1' };
        expect(await resolveDefaultModel(config, { fetch: answer({ data: [{ id: 'old-model' }] }) })).toBe('old-model');
        await listAPIModels(config, { fetch: answer({ data: [{ id: 'new-model' }] }) });
        expect(effectiveModel(config)).toBe('new-model');
        expect(await resolveDefaultModel(config, { fetch: answer({ data: [{ id: 'unused' }] }) })).toBe('new-model');
    });

    test('concurrent lookups share one request, failed or not', async () => {
        let calls = 0;
        const failing = (async () => { calls += 1; return new Response('{}', { status: 503 }); }) as unknown as typeof fetch;
        const config = { provider: 'lmstudio' as const, apiKey: 'local', baseUrl: 'http://127.0.0.1:11/v1' };
        const results = await Promise.allSettled([1, 2, 3].map(() => resolveDefaultModel(config, { fetch: failing })));
        expect(results.every((result) => result.status === 'rejected')).toBe(true);
        expect(calls).toBe(1);
        await expect(resolveDefaultModel(config, { fetch: failing })).rejects.toThrow('503');
        expect(calls).toBe(2);
    });

    test('no models available is an error that says how to fix it', async () => {
        const config = { provider: 'ollama' as const, apiKey: 'local', baseUrl: 'http://127.0.0.1:8/v1' };
        await expect(resolveDefaultModel(config, { fetch: answer({ data: [] }) })).rejects.toThrow('DIFFSTUDY_MODEL');
    });
});
