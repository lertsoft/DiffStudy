import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { existsSync, statSync } from 'fs';
import { join } from 'path';
import { harnessEnv, loadConfig, setConfigFileSource } from '../src/config';

let fileContent = '';

describe('Config file loading', () => {
    const originalEnv = { ...process.env };

    // A fake config file, injected rather than mocked: a global `fs` mock would
    // break every other module in the process that touches the filesystem.
    beforeAll(() => setConfigFileSource({
        file: '/mock/home/.diffstudy',
        exists: () => true,
        read: () => fileContent,
    }));

    afterAll(() => setConfigFileSource(null));

    beforeEach(() => {
        process.env = { ...originalEnv };
        delete process.env.DIFFSTUDY_LLM_PROVIDER;
        delete process.env.OPENAI_API_KEY;
        delete process.env.DIFFSTUDY_MODEL;
        delete process.env.DIFFSTUDY_BASE_URL;
        delete process.env.DIFFSTUDY_TEMPERATURE;
        delete process.env.DIFFSTUDY_MAX_TOKENS;
        fileContent = '';
    });

    afterEach(() => {
        process.env = { ...originalEnv };
        fileContent = '';
    });

    test('loads values from ~/.diffstudy', () => {
        fileContent = [
            '# DiffStudy config',
            'DIFFSTUDY_LLM_PROVIDER=ollama',
            'DIFFSTUDY_MODEL=llama3.2',
            'DIFFSTUDY_BASE_URL=http://localhost:11434/v1',
            'DIFFSTUDY_TEMPERATURE=0.6',
            'DIFFSTUDY_MAX_TOKENS=8000',
            '',
        ].join('\n');

        const config = loadConfig();

        expect(config.provider).toBe('ollama');
        expect(config.model).toBe('llama3.2');
        expect(config.baseUrl).toBe('http://localhost:11434/v1');
        expect(config.temperature).toBe(0.6);
        expect(config.maxTokens).toBe(8000);
        expect(config.apiKey).toBe('local');
        expect(config.useCLI).toBe(false);
    });

    test('environment variables override file config', () => {
        fileContent = 'DIFFSTUDY_LLM_PROVIDER=ollama\nDIFFSTUDY_MODEL=llama3.2\n';
        process.env.DIFFSTUDY_LLM_PROVIDER = 'openai';
        process.env.OPENAI_API_KEY = 'test-key';
        process.env.DIFFSTUDY_MODEL = 'gpt-4o-mini';

        const config = loadConfig();

        expect(config.provider).toBe('openai');
        expect(config.apiKey).toBe('test-key');
        expect(config.model).toBe('gpt-4o-mini');
    });

    // `claude -p` bills ANTHROPIC_API_KEY over the user's plan whenever it is
    // set, so a key saved for the `anthropic` provider must not reach it.
    test('keeps API keys from ~/.diffstudy out of subscription harnesses', () => {
        delete process.env.ANTHROPIC_API_KEY;
        fileContent = 'DIFFSTUDY_LLM_PROVIDER=claude-code\nANTHROPIC_API_KEY=sk-from-file\n';

        const config = loadConfig();
        const env = harnessEnv();

        expect(config.provider).toBe('claude-code');
        expect(process.env.ANTHROPIC_API_KEY).toBe('sk-from-file');
        expect(env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(env.DIFFSTUDY_LLM_PROVIDER).toBe('claude-code');
    });

    test('passes through API keys the user exported in their shell', () => {
        process.env.OPENAI_API_KEY = 'sk-from-shell';
        fileContent = 'DIFFSTUDY_LLM_PROVIDER=codex\nOPENAI_API_KEY=sk-from-file\n';

        loadConfig();

        expect(harnessEnv().OPENAI_API_KEY).toBe('sk-from-shell');
    });

    // Guards against reintroducing `mock.module('fs', ...)`, which is
    // process-wide in Bun and made unrelated in-process tests fail with opaque
    // 500s once anything else started reading the filesystem.
    test('leaves the real fs module intact for other tests', () => {
        expect(existsSync(join(import.meta.dir, '..', 'package.json'))).toBe(true);
        expect(statSync(process.cwd()).isDirectory()).toBe(true);
    });
});
