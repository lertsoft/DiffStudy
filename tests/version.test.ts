import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { VERSION } from '../src/version';
import { createMCPHttpApp, MCP_PROTOCOL_VERSION } from '../src/mcp/http';

/**
 * The version used to be duplicated per entry point, which let the REST API
 * keep reporting 0.1.0 long after everything else moved on.
 */
describe('version reporting', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf-8'));

    test('src/version.ts matches package.json', () => {
        expect(VERSION).toBe(pkg.version);
    });

    test('no entry point hardcodes its own version string', () => {
        const sources = ['src/api/server.ts', 'src/cli/index.tsx', 'src/mcp/server.ts', 'src/mcp/http.ts'];

        for (const file of sources) {
            const contents = readFileSync(join(import.meta.dir, '..', file), 'utf-8');
            expect(contents).not.toMatch(/version: ?'\d+\.\d+\.\d+'/);
            expect(contents).not.toMatch(/\.version\('\d+\.\d+\.\d+'\)/);
        }
    });

    test('the MCP HTTP server reports the shared version', async () => {
        const app = createMCPHttpApp();
        const res = await app.request('/');
        const json = await res.json();

        expect(json.version).toBe(VERSION);
        expect(json.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    });
});
