import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { existsSync, statSync } from 'fs';
import { join } from 'path';
import { loadConfig, setConfigFileSource } from '../src/config';

let fileContent = '';

describe('Config file loading', () => {
    const originalEnv = { ...process.env };

    // A fake config file, injected rather than mocked: a global `fs` mock would
    // break every other module in the process that touches the filesystem.
    beforeAll(() => setConfigFileSource({
        file: '/mock/home/.difflearn',
        exists: () => true,
        read: () => fileContent,
    }));

    afterAll(() => setConfigFileSource(null));

    beforeEach(() => {
        process.env = { ...originalEnv };
        delete process.env.DIFFLEARN_LLM_PROVIDER;
        delete process.env.OPENAI_API_KEY;
        delete process.env.DIFFLEARN_MODEL;
        delete process.env.DIFFLEARN_BASE_URL;
        delete process.env.DIFFLEARN_TEMPERATURE;
        delete process.env.DIFFLEARN_MAX_TOKENS;
        fileContent = '';
    });

    afterEach(() => {
        process.env = { ...originalEnv };
        fileContent = '';
    });

    test('loads values from ~/.difflearn', () => {
        fileContent = [
            '# DiffLearn config',
            'DIFFLEARN_LLM_PROVIDER=ollama',
            'DIFFLEARN_MODEL=llama3.2',
            'DIFFLEARN_BASE_URL=http://localhost:11434/v1',
            'DIFFLEARN_TEMPERATURE=0.6',
            'DIFFLEARN_MAX_TOKENS=8000',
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
        fileContent = 'DIFFLEARN_LLM_PROVIDER=ollama\nDIFFLEARN_MODEL=llama3.2\n';
        process.env.DIFFLEARN_LLM_PROVIDER = 'openai';
        process.env.OPENAI_API_KEY = 'test-key';
        process.env.DIFFLEARN_MODEL = 'gpt-4o-mini';

        const config = loadConfig();

        expect(config.provider).toBe('openai');
        expect(config.apiKey).toBe('test-key');
        expect(config.model).toBe('gpt-4o-mini');
    });

    // Guards against reintroducing `mock.module('fs', ...)`, which is
    // process-wide in Bun and made unrelated in-process tests fail with opaque
    // 500s once anything else started reading the filesystem.
    test('leaves the real fs module intact for other tests', () => {
        expect(existsSync(join(import.meta.dir, '..', 'package.json'))).toBe(true);
        expect(statSync(process.cwd()).isDirectory()).toBe(true);
    });
});
