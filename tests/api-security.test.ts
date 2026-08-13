import { describe, test, expect } from 'bun:test';
import { createAPIApp } from '../src/api/server';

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
