import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { VERSION } from '@diffstudy/shared/version';
import { createMCPHttpApp, MCP_PROTOCOL_VERSION } from '../src/mcp/http';

describe('local version reporting', () => {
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
