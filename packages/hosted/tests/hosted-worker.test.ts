import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import worker, { resetWorkerApp } from '../src/worker';

const ENV_KEYS = [
    'NODE_ENV',
    'DIFFSTUDY_PUBLIC_HOST',
    'DIFFLEARN_PUBLIC_HOST',
    'DIFFSTUDY_PUBLIC_SCHEME',
    'DIFFLEARN_PUBLIC_SCHEME',
    'DIFFSTUDY_TRUST_PROXY',
    'DIFFSTUDY_CLIENT_IP_HEADERS',
    'DIFFSTUDY_LOG_LEVEL',
    'DIFFSTUDY_AUTH_ENABLED',
    'DIFFSTUDY_AI_ENABLED',
];

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
    }
    resetWorkerApp();
});

afterEach(() => {
    for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
    }
    resetWorkerApp();
});

describe('Cloudflare Worker entry point', () => {
    test('derives publicOrigin from the request URL when DIFFSTUDY_PUBLIC_HOST is unset', async () => {
        const res = await worker.fetch(
            new Request('https://diffstudy.example.workers.dev/api/v1/meta'),
            {
                NODE_ENV: 'production',
                DIFFSTUDY_AI_ENABLED: 'false',
                DIFFSTUDY_LOG_LEVEL: 'error',
                // Non-string bindings (e.g. KV, R2, Analytics) must be ignored cleanly.
                SOME_BINDING: { get: async () => null },
            },
        );

        expect(res.status).toBe(200);
        const body = await res.json() as { publicOrigin: string; ai: { enabled: boolean } };
        expect(body.publicOrigin).toBe('https://diffstudy.example.workers.dev');
        expect(body.ai.enabled).toBe(false);
    });

    test('honors explicit DIFFSTUDY_PUBLIC_HOST from Worker env bindings', async () => {
        const res = await worker.fetch(
            new Request('https://diffstudy.example.workers.dev/api/v1/meta'),
            {
                NODE_ENV: 'production',
                DIFFSTUDY_PUBLIC_HOST: 'diffstudy.dev',
                DIFFSTUDY_AI_ENABLED: 'false',
                DIFFSTUDY_LOG_LEVEL: 'error',
            },
        );

        expect(res.status).toBe(200);
        const body = await res.json() as { publicOrigin: string };
        expect(body.publicOrigin).toBe('https://diffstudy.dev');
    });

    test('serves landing HTML, guide docs, and embedded client assets without filesystem reads', async () => {
        const env = {
            NODE_ENV: 'production',
            DIFFSTUDY_AI_ENABLED: 'false',
            DIFFSTUDY_LOG_LEVEL: 'error',
        };

        const landing = await worker.fetch(new Request('https://diffstudy.dev/'), env);
        expect(landing.status).toBe(200);
        expect(landing.headers.get('content-type')).toContain('text/html');
        expect(await landing.text()).toContain('DiffStudy');

        const docs = await worker.fetch(new Request('https://diffstudy.dev/docs'), env);
        expect(docs.status).toBe(200);

        const script = await worker.fetch(new Request('https://diffstudy.dev/assets/app.js'), env);
        expect(script.status).toBe(200);
        expect(script.headers.get('content-type')).toContain('text/javascript');
    });
});
