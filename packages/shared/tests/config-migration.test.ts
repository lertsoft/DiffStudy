import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
    CONFIG_FILE_NAME,
    LEGACY_CONFIG_FILE_NAME,
    configFilePaths,
    loadConfig,
    migrateLegacyConfigFile,
    needsConfigMigration,
    setConfigFileSource,
} from '../src/config';
import { resetLegacyEnvState, setLegacyNoticeSuppressed } from '../src/env';

/**
 * Upgrade behaviour for the DiffLearn -> DiffStudy rename.
 *
 * These use a real temporary home directory rather than an injected reader,
 * because migration copies a file and preserves its mode — neither of which a
 * stub would exercise.
 */
describe('config migration', () => {
    const MANAGED = [
        'DIFFSTUDY_LLM_PROVIDER',
        'DIFFLEARN_LLM_PROVIDER',
        'DIFFSTUDY_MODEL',
        'DIFFLEARN_MODEL',
        'DIFFSTUDY_BASE_URL',
        'DIFFLEARN_BASE_URL',
        'DIFFSTUDY_TEMPERATURE',
        'DIFFLEARN_TEMPERATURE',
        'DIFFSTUDY_MAX_TOKENS',
        'DIFFLEARN_MAX_TOKENS',
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GOOGLE_AI_API_KEY',
    ];

    let home: string;
    let current: string;
    let legacy: string;

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'diffstudy-home-'));
        current = join(home, CONFIG_FILE_NAME);
        legacy = join(home, LEGACY_CONFIG_FILE_NAME);

        setConfigFileSource({ file: current });
        for (const name of MANAGED) delete process.env[name];
        resetLegacyEnvState();
        setLegacyNoticeSuppressed(true);
    });

    afterEach(() => {
        setConfigFileSource(null);
        for (const name of MANAGED) delete process.env[name];
        resetLegacyEnvState();
        rmSync(home, { recursive: true, force: true });
    });

    test('a redirected config file gets a matching legacy path', () => {
        expect(configFilePaths()).toEqual({ file: current, legacyFile: legacy });
    });

    describe('file-only configuration', () => {
        test('reads the legacy file when the new one is absent', () => {
            writeFileSync(legacy, 'DIFFLEARN_LLM_PROVIDER=ollama\nDIFFLEARN_MODEL=llama3.2\n');

            const config = loadConfig();

            expect(config.provider).toBe('ollama');
            expect(config.model).toBe('llama3.2');
        });

        test('a legacy file may already use the new variable names', () => {
            writeFileSync(legacy, 'DIFFSTUDY_LLM_PROVIDER=lmstudio\n');
            expect(loadConfig().provider).toBe('lmstudio');
        });

        test('the new file wins over the legacy file', () => {
            writeFileSync(legacy, 'DIFFSTUDY_LLM_PROVIDER=ollama\n');
            writeFileSync(current, 'DIFFSTUDY_LLM_PROVIDER=lmstudio\n');
            expect(loadConfig().provider).toBe('lmstudio');
        });

        // A wizard run writes only what it asked about, so a user with both files
        // must not lose the keys that live only in the old one.
        test('settings only present in the legacy file survive', () => {
            writeFileSync(legacy, 'DIFFLEARN_MODEL=llama3.2\nDIFFLEARN_TEMPERATURE=0.9\n');
            writeFileSync(current, 'DIFFSTUDY_LLM_PROVIDER=ollama\n');

            const config = loadConfig();

            expect(config.provider).toBe('ollama');
            expect(config.model).toBe('llama3.2');
            expect(config.temperature).toBe(0.9);
        });
    });

    describe('environment-only configuration', () => {
        test('legacy variables configure every field', () => {
            process.env.DIFFLEARN_LLM_PROVIDER = 'ollama';
            process.env.DIFFLEARN_MODEL = 'codellama';
            process.env.DIFFLEARN_BASE_URL = 'http://localhost:9999/v1';
            process.env.DIFFLEARN_TEMPERATURE = '0.8';
            process.env.DIFFLEARN_MAX_TOKENS = '1234';

            const config = loadConfig();

            expect(config.provider).toBe('ollama');
            expect(config.model).toBe('codellama');
            expect(config.baseUrl).toBe('http://localhost:9999/v1');
            expect(config.temperature).toBe(0.8);
            expect(config.maxTokens).toBe(1234);
        });

        test('new variables win over legacy ones', () => {
            process.env.DIFFLEARN_LLM_PROVIDER = 'ollama';
            process.env.DIFFSTUDY_LLM_PROVIDER = 'lmstudio';
            expect(loadConfig().provider).toBe('lmstudio');
        });
    });

    describe('mixed configuration', () => {
        test('the environment overrides both config files', () => {
            writeFileSync(legacy, 'DIFFLEARN_LLM_PROVIDER=ollama\nDIFFLEARN_MODEL=llama3.2\n');
            process.env.DIFFSTUDY_MODEL = 'from-env';

            const config = loadConfig();

            expect(config.provider).toBe('ollama');
            expect(config.model).toBe('from-env');
        });

        test('a legacy file and a new environment variable combine', () => {
            writeFileSync(legacy, 'DIFFLEARN_MODEL=llama3.2\n');
            process.env.DIFFSTUDY_LLM_PROVIDER = 'ollama';

            const config = loadConfig();

            expect(config.provider).toBe('ollama');
            expect(config.model).toBe('llama3.2');
        });
    });

    describe('copying the legacy file', () => {
        test('reports when a migration is available', () => {
            expect(needsConfigMigration()).toBe(false);

            writeFileSync(legacy, 'DIFFLEARN_MODEL=llama3.2\n');
            expect(needsConfigMigration()).toBe(true);
        });

        test('copies the contents and leaves the original in place', () => {
            writeFileSync(legacy, 'DIFFLEARN_LLM_PROVIDER=ollama\n');

            const result = migrateLegacyConfigFile();

            expect(result.migrated).toBe(true);
            expect(result.from).toBe(legacy);
            expect(result.to).toBe(current);
            expect(readFileSync(current, 'utf-8')).toBe('DIFFLEARN_LLM_PROVIDER=ollama\n');
            expect(readFileSync(legacy, 'utf-8')).toBe('DIFFLEARN_LLM_PROVIDER=ollama\n');
        });

        // The file can hold API keys, so a copy that widens the mode would be a
        // credential leak introduced by an upgrade.
        test('preserves the file mode', () => {
            writeFileSync(legacy, 'OPENAI_API_KEY=sk-secret\n');
            chmodSync(legacy, 0o600);

            expect(migrateLegacyConfigFile().migrated).toBe(true);
            expect(statSync(current).mode & 0o777).toBe(0o600);
        });

        test('does nothing when there is no legacy file', () => {
            expect(migrateLegacyConfigFile()).toEqual({ migrated: false, reason: 'no_legacy_file' });
        });

        test('never overwrites an existing config file', () => {
            writeFileSync(legacy, 'DIFFSTUDY_LLM_PROVIDER=ollama\n');
            writeFileSync(current, 'DIFFSTUDY_LLM_PROVIDER=lmstudio\n');

            expect(migrateLegacyConfigFile()).toEqual({ migrated: false, reason: 'already_migrated' });
            expect(readFileSync(current, 'utf-8')).toBe('DIFFSTUDY_LLM_PROVIDER=lmstudio\n');
        });

        test('the migrated file is what gets loaded afterwards', () => {
            writeFileSync(legacy, 'DIFFLEARN_LLM_PROVIDER=ollama\nDIFFLEARN_MODEL=llama3.2\n');
            migrateLegacyConfigFile();
            rmSync(legacy);

            const config = loadConfig();

            expect(config.provider).toBe('ollama');
            expect(config.model).toBe('llama3.2');
        });
    });
});
