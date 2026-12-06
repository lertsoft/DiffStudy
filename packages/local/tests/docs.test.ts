import { describe, expect, test } from 'bun:test';
import { createAPIApp } from '../src/api/server';

describe('local web UI documentation routes', () => {
    const app = createAPIApp();

    test('serves local web UI with Docs link and quick prompt bar', async () => {
        const response = await app.request('http://127.0.0.1:3000/', {
            headers: { Accept: 'text/html' },
        });
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain('href="/docs"');
        expect(html).toContain('id="chatPromptBar"');
        expect(html).toContain('/docs#agent-prompts');
    });

    test('serves the offline guide at /docs with local edition and functions reference', async () => {
        const response = await app.request('http://127.0.0.1:3000/docs');
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/html');
        const html = await response.text();
        expect(html).toContain('data-edition="local"');
        expect(html).toContain('id="functions-reference"');
        expect(html).toContain('id="agent-prompts"');
    });

    test('redirects /docs/ to /docs', async () => {
        const response = await app.request('http://127.0.0.1:3000/docs/');
        expect(response.status).toBe(301);
        expect(response.headers.get('location')).toBe('/docs');
    });

    test('serves guide stylesheet and script assets', async () => {
        for (const [asset, contentType] of [
            ['guide.css', 'text/css'],
            ['guide.js', 'text/javascript'],
        ]) {
            const response = await app.request(`http://127.0.0.1:3000/assets/${asset}`);
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toContain(contentType);
            expect((await response.text()).length).toBeGreaterThan(100);
        }
    });
});
