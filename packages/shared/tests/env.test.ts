import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import {
    legacyEnvName,
    legacySettingsUsed,
    readEnv,
    resetLegacyEnvState,
    setLegacyNoticeSuppressed,
} from '../src/env';

/**
 * The rename compatibility layer is the only thing standing between an upgrade
 * and a server that silently narrows its bind address or origin allowlist, so
 * precedence and the "new name always wins" rule are pinned here.
 */
describe('legacy environment aliases', () => {
    const MANAGED = [
        'DIFFSTUDY_HOST',
        'DIFFLEARN_HOST',
        'DIFFSTUDY_ALLOWED_ORIGINS',
        'DIFFLEARN_ALLOWED_ORIGINS',
        'PLAIN_NAME',
    ];

    beforeEach(() => {
        for (const name of MANAGED) delete process.env[name];
        resetLegacyEnvState();
        setLegacyNoticeSuppressed(true);
    });

    afterEach(() => {
        for (const name of MANAGED) delete process.env[name];
        resetLegacyEnvState();
    });

    test('derives the legacy name only for prefixed variables', () => {
        expect(legacyEnvName('DIFFSTUDY_HOST')).toBe('DIFFLEARN_HOST');
        expect(legacyEnvName('PLAIN_NAME')).toBeNull();
    });

    test('reads the current name when it is set', () => {
        process.env.DIFFSTUDY_HOST = '0.0.0.0';
        expect(readEnv('DIFFSTUDY_HOST')).toBe('0.0.0.0');
        expect(legacySettingsUsed()).toEqual([]);
    });

    test('falls back to the legacy name', () => {
        process.env.DIFFLEARN_HOST = '0.0.0.0';
        expect(readEnv('DIFFSTUDY_HOST')).toBe('0.0.0.0');
        expect(legacySettingsUsed()).toEqual(['DIFFLEARN_HOST']);
    });

    test('the current name wins when both are set', () => {
        process.env.DIFFSTUDY_HOST = '10.0.0.1';
        process.env.DIFFLEARN_HOST = '0.0.0.0';
        expect(readEnv('DIFFSTUDY_HOST')).toBe('10.0.0.1');
        expect(legacySettingsUsed()).toEqual([]);
    });

    // An explicitly emptied new variable should not resurrect the old value's
    // absence: empty means unset on both sides.
    test('an empty current value falls through to the legacy name', () => {
        process.env.DIFFSTUDY_HOST = '';
        process.env.DIFFLEARN_HOST = '0.0.0.0';
        expect(readEnv('DIFFSTUDY_HOST')).toBe('0.0.0.0');
    });

    test('an empty legacy value is treated as unset', () => {
        process.env.DIFFLEARN_HOST = '';
        expect(readEnv('DIFFSTUDY_HOST')).toBeUndefined();
        expect(legacySettingsUsed()).toEqual([]);
    });

    test('returns undefined when neither name is set', () => {
        expect(readEnv('DIFFSTUDY_HOST')).toBeUndefined();
    });

    test('reports every legacy name that was used', () => {
        process.env.DIFFLEARN_HOST = '0.0.0.0';
        process.env.DIFFLEARN_ALLOWED_ORIGINS = 'https://example.test';
        readEnv('DIFFSTUDY_HOST');
        readEnv('DIFFSTUDY_ALLOWED_ORIGINS');
        expect(legacySettingsUsed()).toEqual(['DIFFLEARN_ALLOWED_ORIGINS', 'DIFFLEARN_HOST']);
    });

    // One notice, however many legacy settings are involved: a wall of warnings
    // on every command is noise people learn to skip.
    test('the deprecation notice is emitted once per process', () => {
        setLegacyNoticeSuppressed(false);
        const warnings: unknown[][] = [];
        const originalWarn = console.warn;
        console.warn = (...args: unknown[]) => { warnings.push(args); };

        try {
            process.env.DIFFLEARN_HOST = '0.0.0.0';
            process.env.DIFFLEARN_ALLOWED_ORIGINS = 'https://example.test';
            readEnv('DIFFSTUDY_HOST');
            readEnv('DIFFSTUDY_ALLOWED_ORIGINS');
            readEnv('DIFFSTUDY_HOST');
        } finally {
            console.warn = originalWarn;
        }

        expect(warnings.length).toBe(1);
        expect(String(warnings[0][0])).toContain('DIFFLEARN_');
    });

    test('the notice can be suppressed for structured-logging callers', () => {
        const warnings: unknown[][] = [];
        const originalWarn = console.warn;
        console.warn = (...args: unknown[]) => { warnings.push(args); };

        try {
            process.env.DIFFLEARN_HOST = '0.0.0.0';
            readEnv('DIFFSTUDY_HOST');
        } finally {
            console.warn = originalWarn;
        }

        expect(warnings.length).toBe(0);
    });
});
