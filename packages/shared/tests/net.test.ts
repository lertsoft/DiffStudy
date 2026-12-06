import { describe, test, expect, afterEach, beforeEach } from 'bun:test';
import {
    assertHarnessNotExposed,
    DEFAULT_BIND_HOST,
    defaultAllowedOrigins,
    isLoopbackHostname,
    isOriginAllowed,
    parseAllowedOrigins,
    parsePort,
    resolveBindHost,
} from '../src/net';
import { resetLegacyEnvState, setLegacyNoticeSuppressed } from '../src/env';

describe('parsePort', () => {
    test('falls back when no port is given', () => {
        expect(parsePort(undefined, 3000)).toBe(3000);
        expect(parsePort('', 3333)).toBe(3333);
        expect(parsePort(null, 8080)).toBe(8080);
    });

    test('accepts valid ports as strings or numbers', () => {
        expect(parsePort('3000', 1)).toBe(3000);
        expect(parsePort(' 8080 ', 1)).toBe(8080);
        expect(parsePort(65535, 1)).toBe(65535);
    });

    // Bun.serve silently listens on a random port when handed NaN, which makes
    // a typo look like a working server on an unexpected port.
    test.each(['abc', '80abc', '3000.5', '-1', '0', '65536', 'NaN', 'Infinity'])(
        'rejects %p instead of yielding NaN',
        (value) => {
            expect(() => parsePort(value, 3000)).toThrow('Invalid port');
        },
    );
});

describe('isLoopbackHostname', () => {
    test.each(['localhost', 'LOCALHOST', 'app.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]'])(
        'treats %s as loopback',
        (host) => {
            expect(isLoopbackHostname(host)).toBe(true);
        },
    );

    test.each(['example.com', 'notlocalhost', 'localhost.evil.com', '128.0.0.1', '10.0.0.1', ''])(
        'treats %p as remote',
        (host) => {
            expect(isLoopbackHostname(host)).toBe(false);
        },
    );
});

describe('isOriginAllowed', () => {
    test('allows requests with no Origin, as sent by curl and MCP clients', () => {
        expect(isOriginAllowed(undefined)).toBe(true);
        expect(isOriginAllowed('')).toBe(true);
    });

    test('allows loopback origins so the bundled web UI keeps working', () => {
        expect(isOriginAllowed('http://localhost:3000')).toBe(true);
        expect(isOriginAllowed('http://127.0.0.1:3000')).toBe(true);
    });

    test('rejects remote origins even when their DNS points at loopback', () => {
        expect(isOriginAllowed('https://evil.example')).toBe(false);
        expect(isOriginAllowed('http://rebind.evil.example:3000')).toBe(false);
    });

    test('rejects the opaque null origin and unparseable values', () => {
        expect(isOriginAllowed('null')).toBe(false);
        expect(isOriginAllowed('not a url')).toBe(false);
    });

    test('honors an explicit allowlist and the wildcard', () => {
        expect(isOriginAllowed('https://trusted.example', ['https://trusted.example'])).toBe(true);
        expect(isOriginAllowed('https://evil.example', ['https://trusted.example'])).toBe(false);
        expect(isOriginAllowed('https://evil.example', ['*'])).toBe(true);
    });

    test('matches allowlist entries exactly, not by prefix', () => {
        expect(isOriginAllowed('https://trusted.example.evil.com', ['https://trusted.example'])).toBe(false);
    });
});

describe('parseAllowedOrigins', () => {
    test('splits and trims a comma-separated list', () => {
        expect(parseAllowedOrigins('https://a.example, https://b.example')).toEqual([
            'https://a.example',
            'https://b.example',
        ]);
    });

    test('returns an empty list for missing or blank input', () => {
        expect(parseAllowedOrigins()).toEqual([]);
        expect(parseAllowedOrigins('  ,  ')).toEqual([]);
    });
});

describe('assertHarnessNotExposed', () => {
    const subscription = () => ({ provider: 'claude-code' as const, useCLI: true });
    const apiKey = () => ({ provider: 'anthropic' as const, useCLI: false });

    test('allows subscription harnesses on loopback', () => {
        expect(() => assertHarnessNotExposed('127.0.0.1', subscription)).not.toThrow();
        expect(() => assertHarnessNotExposed('localhost', subscription)).not.toThrow();
    });

    test('refuses to serve a subscription harness on the network', () => {
        expect(() => assertHarnessNotExposed('0.0.0.0', subscription)).toThrow('Refusing to bind 0.0.0.0');
        expect(() => assertHarnessNotExposed('192.168.1.20', subscription)).toThrow("'claude-code'");
    });

    test('leaves API-key providers free to bind wider', () => {
        expect(() => assertHarnessNotExposed('0.0.0.0', apiKey)).not.toThrow();
    });

    test('does not load config for loopback binds', () => {
        let loaded = false;
        assertHarnessNotExposed('127.0.0.1', () => {
            loaded = true;
            return subscription();
        });
        expect(loaded).toBe(false);
    });
});

describe('resolveBindHost', () => {
    const original = process.env.DIFFSTUDY_HOST;

    afterEach(() => {
        if (original === undefined) {
            delete process.env.DIFFSTUDY_HOST;
        } else {
            process.env.DIFFSTUDY_HOST = original;
        }
    });

    test('defaults to loopback so servers are not network-visible', () => {
        delete process.env.DIFFSTUDY_HOST;
        expect(resolveBindHost()).toBe(DEFAULT_BIND_HOST);
        expect(DEFAULT_BIND_HOST).toBe('127.0.0.1');
    });

    test('honors DIFFSTUDY_HOST, and an explicit argument over it', () => {
        process.env.DIFFSTUDY_HOST = '0.0.0.0';
        expect(resolveBindHost()).toBe('0.0.0.0');
        expect(resolveBindHost('127.0.0.1')).toBe('127.0.0.1');
    });
});

/**
 * An upgrade must not silently narrow a deployment. Losing DIFFLEARN_HOST would
 * pull a network-visible server back to loopback, and losing the origin
 * allowlist would start rejecting browsers that previously worked.
 */
describe('deprecated DiffLearn server variables', () => {
    const MANAGED = [
        'DIFFSTUDY_HOST',
        'DIFFLEARN_HOST',
        'DIFFSTUDY_ALLOWED_ORIGINS',
        'DIFFLEARN_ALLOWED_ORIGINS',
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

    test('DIFFLEARN_HOST still widens the bind address', () => {
        process.env.DIFFLEARN_HOST = '0.0.0.0';
        expect(resolveBindHost()).toBe('0.0.0.0');
    });

    test('DIFFSTUDY_HOST wins when both are set', () => {
        process.env.DIFFLEARN_HOST = '0.0.0.0';
        process.env.DIFFSTUDY_HOST = '127.0.0.1';
        expect(resolveBindHost()).toBe('127.0.0.1');
    });

    test('DIFFLEARN_ALLOWED_ORIGINS still allows its origins', () => {
        process.env.DIFFLEARN_ALLOWED_ORIGINS = 'https://studio.example, https://other.example';
        const allowed = defaultAllowedOrigins();

        expect(allowed).toEqual(['https://studio.example', 'https://other.example']);
        expect(isOriginAllowed('https://studio.example', allowed)).toBe(true);
        expect(isOriginAllowed('https://attacker.example', allowed)).toBe(false);
    });

    test('DIFFSTUDY_ALLOWED_ORIGINS wins when both are set', () => {
        process.env.DIFFLEARN_ALLOWED_ORIGINS = 'https://old.example';
        process.env.DIFFSTUDY_ALLOWED_ORIGINS = 'https://new.example';
        expect(defaultAllowedOrigins()).toEqual(['https://new.example']);
    });
});
