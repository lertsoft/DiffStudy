import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { createAPIApp } from '../src/api/server';
import { resetLegacyEnvState, setLegacyNoticeSuppressed } from '@diffstudy/shared/env';

/**
 * The API reads local repositories and can check out branches (stashing
 * uncommitted work on the way), so a page the user merely visits must not be
 * able to drive it. Browsers always attach `Origin` to cross-origin requests.
 */
describe('API origin validation', () => {
    const app = createAPIApp();

    test('rejects a remote origin on read endpoints', async () => {
        const res = await app.request('/history?limit=1', {
            headers: { Origin: 'https://evil.example' },
        });

        expect(res.status).toBe(403);
        expect((await res.json()).error).toContain('not allowed');
    });

    test('rejects a remote origin before a branch switch can run', async () => {
        const res = await app.request('/branch/switch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
            body: JSON.stringify({ branch: 'master' }),
        });

        // 403 means the guard ran ahead of the handler, so nothing was checked
        // out and no work was stashed.
        expect(res.status).toBe(403);
    });

    test('rejects an origin whose DNS points at loopback', async () => {
        const res = await app.request('/branches', {
            headers: { Origin: 'http://rebind.evil.example:3000' },
        });

        expect(res.status).toBe(403);
    });

    test('does not echo CORS headers back to a rejected origin', async () => {
        const res = await app.request('/branches', {
            headers: { Origin: 'https://evil.example' },
        });

        expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });

    test('allows the loopback origin the bundled web UI runs on', async () => {
        const res = await app.request('/history?limit=1', {
            headers: { Origin: 'http://localhost:3000' },
        });

        expect(res.status).toBe(200);
        expect((await res.json()).success).toBe(true);
    });

    test('allows clients that send no Origin, such as curl and the CLI', async () => {
        const res = await app.request('/history?limit=1');

        expect(res.status).toBe(200);
    });

    test('honors an explicit origin allowlist', async () => {
        const permissive = createAPIApp({ allowedOrigins: ['https://trusted.example'] });
        const res = await permissive.request('/history?limit=1', {
            headers: { Origin: 'https://trusted.example' },
        });

        expect(res.status).toBe(200);
    });
});

/**
 * A server started from a pre-rename environment must keep serving the origins
 * and repositories it served before the upgrade. Silently narrowing back to the
 * defaults would look like the deployment breaking itself.
 */
describe('a server started with pre-rename variables', () => {
    const MANAGED = [
        'DIFFSTUDY_ALLOWED_ORIGINS',
        'DIFFLEARN_ALLOWED_ORIGINS',
        'DIFFSTUDY_REPO',
        'DIFFLEARN_REPO',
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

    test('DIFFLEARN_ALLOWED_ORIGINS still admits its origins', async () => {
        process.env.DIFFLEARN_ALLOWED_ORIGINS = 'https://legacy-ui.example';
        const app = createAPIApp();

        const allowed = await app.request('/history?limit=1', {
            headers: { Origin: 'https://legacy-ui.example' },
        });
        expect(allowed.status).toBe(200);
        expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://legacy-ui.example');
    });

    // The fallback restores the old configuration; it does not widen it.
    test('an origin outside the legacy allowlist is still refused', async () => {
        process.env.DIFFLEARN_ALLOWED_ORIGINS = 'https://legacy-ui.example';
        const app = createAPIApp();

        const res = await app.request('/history?limit=1', {
            headers: { Origin: 'https://evil.example' },
        });
        expect(res.status).toBe(403);
    });

    test('DIFFSTUDY_ALLOWED_ORIGINS wins when both are set', async () => {
        process.env.DIFFLEARN_ALLOWED_ORIGINS = 'https://legacy-ui.example';
        process.env.DIFFSTUDY_ALLOWED_ORIGINS = 'https://current-ui.example';
        const app = createAPIApp();

        expect((await app.request('/history?limit=1', {
            headers: { Origin: 'https://current-ui.example' },
        })).status).toBe(200);
        expect((await app.request('/history?limit=1', {
            headers: { Origin: 'https://legacy-ui.example' },
        })).status).toBe(403);
    });

    test('DIFFLEARN_REPO still selects the repository being served', async () => {
        process.env.DIFFLEARN_REPO = process.cwd();
        const app = createAPIApp();

        const res = await app.request('/history?limit=1');
        expect(res.status).toBe(200);
        expect((await res.json()).success).toBe(true);
    });
});
