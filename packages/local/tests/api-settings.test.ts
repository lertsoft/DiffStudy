/**
 * Model settings in the AI status dialog: GET/POST /settings and GET /models.
 * Runs against a throwaway DIFFSTUDY_HOME, so the real config file is untouched.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createAPIApp } from '../src/api/server';
import { saveProviderSelection, type LLMProvider } from '@diffstudy/shared/config';
import type { HarnessSnapshot } from '@diffstudy/shared/harness/registry';

const KEYS = ['DIFFSTUDY_HOME', 'DIFFSTUDY_LLM_PROVIDER', 'DIFFSTUDY_MODEL', 'DIFFSTUDY_EFFORT', 'DIFFSTUDY_HOST'];
const saved: Record<string, string | undefined> = {};
let home = '';

const harnesses = async (): Promise<HarnessSnapshot[]> => [];
const modelCalls: LLMProvider[] = [];
const models = async (provider: LLMProvider) => {
    modelCalls.push(provider);
    return { models: [{ id: 'composer-2.5', label: 'Composer 2.5', default: true }], source: 'cli' as const };
};

beforeAll(() => {
    for (const key of KEYS) {
        saved[key] = process.env[key];
        delete process.env[key];
    }
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-settings-'));
    process.env.DIFFSTUDY_HOME = home;
});

afterAll(() => {
    for (const key of KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
    }
    fs.rmSync(home, { recursive: true, force: true });
});

function post(app: ReturnType<typeof createAPIApp>, body: unknown) {
    return app.request('/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

describe('model settings', () => {
    test('GET /settings lists every provider with its thinking levels', async () => {
        const app = createAPIApp({ harnesses, models });
        const json = await (await app.request('/settings')).json();
        expect(json.success).toBe(true);
        expect(json.data.editable).toBe(true);
        const cursor = json.data.providers.find((p: { id: string }) => p.id === 'cursor-cli');
        expect(cursor).toMatchObject({ label: 'Cursor', kind: 'cli', efforts: null });
        expect(json.data.providers.find((p: { id: string }) => p.id === 'claude-code').efforts).toContain('max');
    });

    test('POST /settings saves the provider, model and thinking level and uses them at once', async () => {
        const app = createAPIApp({ harnesses, models });
        const res = await post(app, { provider: 'claude-code', model: 'opus', effort: 'high' });
        const json = await res.json();
        expect(res.status).toBe(200);
        expect(json.data).toMatchObject({ provider: 'claude-code', model: 'opus', effort: 'high' });

        const file = fs.readFileSync(path.join(home, 'config'), 'utf-8');
        expect(file).toContain('DIFFSTUDY_LLM_PROVIDER=claude-code');
        expect(file).toContain('DIFFSTUDY_MODEL=opus');
        expect(file).toContain('DIFFSTUDY_EFFORT=high');

        const status = await (await app.request('/status')).json();
        expect(status.data.llm).toMatchObject({ provider: 'claude-code', model: 'opus', effort: 'high' });
    });

    test('an empty model and thinking level go back to the defaults', async () => {
        const app = createAPIApp({ harnesses, models });
        const json = await (await post(app, { provider: 'cursor-cli', model: '', effort: '' })).json();
        expect(json.data).toMatchObject({ provider: 'cursor-cli', model: '', effort: '' });
        const file = fs.readFileSync(path.join(home, 'config'), 'utf-8');
        expect(file).not.toContain('DIFFSTUDY_MODEL');
        expect(file).not.toContain('DIFFSTUDY_EFFORT');
    });

    test('keeps saved model and thinking options paired with a shell-pinned provider', async () => {
        process.env.DIFFSTUDY_LLM_PROVIDER = 'codex';
        try {
            const app = createAPIApp({ harnesses, models });
            const save = await post(app, { provider: 'claude-code', model: 'opus', effort: 'max' });
            const data = (await save.json()).data;
            expect(data).toMatchObject({ provider: 'codex', model: '', effort: '' });
            expect(data.warning).toContain('DIFFSTUDY_LLM_PROVIDER');
            expect((await (await app.request('/settings')).json()).data).toMatchObject({ provider: 'codex', model: '', effort: '' });
            const file = fs.readFileSync(path.join(home, 'config'), 'utf-8');
            expect(file).toContain('DIFFSTUDY_MODEL=opus');
            expect(file).toContain('DIFFSTUDY_EFFORT=max');
        } finally {
            delete process.env.DIFFSTUDY_LLM_PROVIDER;
        }
        const app = createAPIApp({ harnesses, models });
        const save = await post(app, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' });
        expect((await save.json()).data).toMatchObject({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' });
    });

    test('accepts a Codex thinking level advertised for the selected model', async () => {
        const app = createAPIApp({ harnesses, models: async () => ({
            models: [{ id: 'catalog-model', default: true, efforts: ['high', 'extended'] }], source: 'cli',
        }) });
        const res = await post(app, { provider: 'codex', model: 'catalog-model', effort: 'extended' });
        expect(res.status).toBe(200);
        expect((await res.json()).data.effort).toBe('extended');
        expect((await post(app, { provider: 'codex', model: 'other-model', effort: 'extended' })).status).toBe(400);
    });

    test('coalesces overlapping model refreshes', async () => {
        let calls = 0;
        let finish = () => {};
        const pending = new Promise<void>((resolve) => { finish = resolve; });
        const app = createAPIApp({ harnesses, models: async () => {
            calls += 1;
            await pending;
            return { models: [], source: 'cli' };
        } });
        const requests = Array.from({ length: 3 }, () => app.request('/models?provider=codex&refresh=1'));
        await new Promise((resolve) => setTimeout(resolve, 0));
        finish();
        await Promise.all(requests);
        expect(calls).toBe(1);
    });

    test('keeps custom options when selecting the saved provider again', async () => {
        const app = createAPIApp({ harnesses, models });
        await post(app, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'ultra' });
        saveProviderSelection({ DIFFSTUDY_LLM_PROVIDER: 'codex' });
        const file = path.join(home, 'config');
        expect(fs.readFileSync(file, 'utf-8')).toContain('DIFFSTUDY_MODEL=gpt-6.2-sol');
        expect(fs.readFileSync(file, 'utf-8')).toContain('DIFFSTUDY_EFFORT=ultra');
        saveProviderSelection({ DIFFSTUDY_LLM_PROVIDER: 'claude-code' });
        expect(fs.readFileSync(file, 'utf-8')).not.toContain('DIFFSTUDY_MODEL=');
        expect(fs.readFileSync(file, 'utf-8')).not.toContain('DIFFSTUDY_EFFORT=');
    });

    test('rejects unknown providers, flag-like models and thinking levels the provider lacks', async () => {
        const app = createAPIApp({ harnesses, models });
        expect((await post(app, { provider: 'nope' })).status).toBe(400);
        expect((await post(app, { provider: 'codex', model: '--yolo' })).status).toBe(400);
        expect((await post(app, { provider: 'cursor-cli', effort: 'high' })).status).toBe(400);
    });

    test('a server reachable from other machines cannot change settings', async () => {
        const app = createAPIApp({ harnesses, models, hostname: '0.0.0.0' });
        const res = await post(app, { provider: 'claude-code' });
        expect(res.status).toBe(403);
        expect((await (await app.request('/settings')).json()).data.editable).toBe(false);
    });

    test('an unknown saved provider can still be replaced from the dialog', async () => {
        delete process.env.DIFFSTUDY_LLM_PROVIDER;
        fs.writeFileSync(path.join(home, 'config'), 'DIFFSTUDY_LLM_PROVIDER=typo-ai\n');
        const app = createAPIApp({ harnesses, models });
        const json = await (await app.request('/settings')).json();
        expect(json.success).toBe(true);
        expect(json.data).toMatchObject({ provider: '', editable: true });
        expect(json.data.providerError).toContain('Unknown LLM provider: typo-ai');
        expect(json.data.providers.length).toBeGreaterThan(0);

        const saved = (await (await post(app, { provider: 'cursor-cli' })).json()).data;
        expect(saved.provider).toBe('cursor-cli');
        expect(saved.providerError).toBeUndefined();
    });

    test('a server reachable from other machines does not list subscription CLI models', async () => {
        const app = createAPIApp({ harnesses, models, hostname: '0.0.0.0' });
        modelCalls.length = 0;
        expect((await app.request('/models?provider=cursor-cli')).status).toBe(403);
        expect(modelCalls).toEqual([]);
        expect((await app.request('/models?provider=ollama')).status).toBe(200);
        expect(modelCalls).toEqual(['ollama']);
    });

    test('the first GET /models uses an API key saved only in the config file', async () => {
        const saved = { key: process.env.OPENAI_API_KEY, base: process.env.OPENAI_BASE_URL };
        let auth: string | null = null;
        const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
            auth = req.headers.get('authorization');
            return Response.json({ data: [{ id: 'gpt-5.2', created: 1 }] });
        } });
        try {
            delete process.env.OPENAI_API_KEY;
            process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}`;
            fs.writeFileSync(path.join(home, 'config'), 'OPENAI_API_KEY=sk-from-file\n');
            const app = createAPIApp({ harnesses });
            const json = await (await app.request('/models?provider=openai')).json();
            expect(json.data).toMatchObject({ source: 'api', models: [{ id: 'gpt-5.2', default: true }] });
            expect(auth).toBe('Bearer sk-from-file');
        } finally {
            await server.stop(true);
            for (const [key, value] of [['OPENAI_API_KEY', saved.key], ['OPENAI_BASE_URL', saved.base]] as const) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });

    test('GET /models lists a provider\'s models and caches them', async () => {
        const app = createAPIApp({ harnesses, models });
        modelCalls.length = 0;
        const json = await (await app.request('/models?provider=cursor-cli')).json();
        expect(json.data.models[0]).toMatchObject({ id: 'composer-2.5', default: true });
        await app.request('/models?provider=cursor-cli');
        expect(modelCalls).toEqual(['cursor-cli']);
        await app.request('/models?provider=cursor-cli&refresh=1');
        expect(modelCalls).toEqual(['cursor-cli', 'cursor-cli']);
        expect((await app.request('/models?provider=nope')).status).toBe(400);
    });
});
