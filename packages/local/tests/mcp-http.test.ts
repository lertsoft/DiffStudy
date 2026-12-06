import { describe, test, expect, afterAll } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createMCPHttpApp, MCP_PROTOCOL_VERSION } from '../src/mcp/http';
import { createMCPHandlers } from '../src/mcp/server';
import { ParsedDiff } from '@diffstudy/shared/git/parser';
import { VERSION } from '@diffstudy/shared/version';

const tmpDirs: string[] = [];
function tmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-mcp-http-'));
    tmpDirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const sampleDiff: ParsedDiff = {
    oldFile: 'src/example.ts',
    newFile: 'src/example.ts',
    hunks: [],
    isBinary: false,
    isNew: false,
    isDeleted: false,
    isRenamed: false,
    additions: 0,
    deletions: 0,
};

function handlersFor(git: any) {
    return createMCPHandlers({ git, transport: 'http', artifactsDir: tmpDir() });
}

function buildApp(overrides: Parameters<typeof createMCPHttpApp>[0] = {}) {
    const git = {
        repoPath: '/work/demo',
        getLocalDiff: async () => [sampleDiff],
    } as any;
    return createMCPHttpApp({ handlers: handlersFor(git), ...overrides });
}

/** App whose git blows up, for exercising tool-failure reporting. */
function buildFailingApp() {
    const git = {
        repoPath: '/work/demo',
        getLocalDiff: async () => {
            throw new Error('git exploded');
        },
    } as any;
    return { app: createMCPHttpApp({ handlers: handlersFor(git) }), git };
}

async function rpc(app: ReturnType<typeof createMCPHttpApp>, body: unknown, headers: Record<string, string> = {}) {
    const request = typeof body === 'object' && body !== null && !Array.isArray(body)
        ? body as { method?: string; params?: { name?: string; uri?: string } }
        : {};
    const name = request.method === 'resources/read' ? request.params?.uri : request.params?.name;
    return app.request('/mcp', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
            ...(request.method ? { 'Mcp-Method': request.method } : {}),
            ...(name ? { 'Mcp-Name': name } : {}),
            ...headers,
        },
        body: JSON.stringify(body),
    });
}

describe('MCP stateless HTTP transport (2026-07-28)', () => {
    test('server/discover advertises the new protocol version without a handshake', async () => {
        const app = buildApp();
        const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'server/discover' });

        expect(res.status).toBe(200);
        expect(res.headers.get('MCP-Protocol-Version')).toBe(MCP_PROTOCOL_VERSION);

        const json = await res.json();
        expect(json.result.protocolVersion).toBe('2026-07-28');
        expect(json.result.serverInfo.name).toBe('diffstudy');
        // DiscoverResult must list every version a client may negotiate down to.
        expect(json.result.supportedVersions).toContain(MCP_PROTOCOL_VERSION);
    });

    test('results identify the server in _meta', async () => {
        const app = buildApp();
        const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'ping' });
        const json = await res.json();

        expect(json.result._meta['io.modelcontextprotocol/serverInfo']).toEqual({
            name: 'diffstudy',
            version: VERSION,
        });
    });

    test('tools/list is deterministically ordered and carries cache hints', async () => {
        const app = buildApp();
        const res = await rpc(app, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
        const json = await res.json();

        expect(json.result.cacheScope).toBe('public');
        expect(json.result.ttlMs).toBeGreaterThan(0);

        const names = json.result.tools.map((t: { name: string }) => t.name);
        const sorted = [...names].sort((a, b) => a.localeCompare(b));
        expect(names).toEqual(sorted);
    });

    // CacheableResult only defines "public" and "private"; anything else makes
    // schema-validating clients reject the whole response.
    test.each([
        ['tools/list', undefined],
        ['resources/list', undefined],
        ['prompts/list', undefined],
        ['server/discover', undefined],
        ['resources/read', 'diff://local'],
    ])('%s uses a spec-legal cacheScope', async (method, uri) => {
        const app = buildApp();
        const res = await rpc(app, {
            jsonrpc: '2.0',
            id: 1,
            method,
            ...(uri ? { params: { uri } } : {}),
        });
        const json = await res.json();

        expect(['public', 'private']).toContain(json.result.cacheScope);
        expect(Number.isInteger(json.result.ttlMs)).toBe(true);
        expect(json.result.ttlMs).toBeGreaterThanOrEqual(0);
    });

    test('tools/call routes through the shared handlers', async () => {
        const app = buildApp();
        const res = await rpc(app, {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'get_diff', arguments: { format: 'json' } },
        }, { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'get_diff' });

        const json = await res.json();
        expect(JSON.parse(json.result.content[0].text).summary.files).toBe(1);
        expect(json.result.structuredContent.scope).toBe('Local changes');
    });

    test('resources/read signals no caching for volatile diffs', async () => {
        const app = buildApp();
        const res = await rpc(app, {
            jsonrpc: '2.0',
            id: 4,
            method: 'resources/read',
            params: { uri: 'diff://local' },
        });
        const json = await res.json();

        expect(json.result.ttlMs).toBe(0);
        // Diffs are specific to one working tree, so shared caches must not
        // serve them to another caller.
        expect(json.result.cacheScope).toBe('private');
        expect(json.result.contents[0].text).toContain('# Local changes');
    });

    test('unknown methods return 404 with a method-not-found error', async () => {
        const app = buildApp();
        const res = await rpc(app, { jsonrpc: '2.0', id: 5, method: 'does/not/exist' });
        const json = await res.json();

        // 404 is what tells a client this is a modern server that lacks the
        // method, rather than a legacy server with no MCP endpoint at all.
        expect(res.status).toBe(404);
        expect(json.error.code).toBe(-32601);
    });

    test('tool failures come back as isError results worded exactly as on stdio', async () => {
        const { app, git } = buildFailingApp();
        const res = await rpc(app, {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name: 'get_diff', arguments: {} },
        });
        const json = await res.json();

        expect(res.status).toBe(200);
        expect(json.error).toBeUndefined();
        expect(json.result.isError).toBe(true);
        expect(json.result.content[0].text).toBe('git exploded');

        const stdio = await createMCPHandlers({ git }).callTool('get_diff', {});
        expect(stdio.content[0]).toEqual(json.result.content[0]);
    });

    test('unknown tools, resources and prompts are JSON-RPC errors with spec codes', async () => {
        const app = buildApp();
        const tool = await (await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_local_diff', arguments: {} } })).json();
        expect(tool.error.code).toBe(-32602);
        expect(tool.error.message).toContain('Unknown tool: get_local_diff');

        const resource = await (await rpc(app, { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'diff://nope' } })).json();
        expect(resource.error.code).toBe(-32002);
        expect(resource.error.message).toBe('Resource not found: diff://nope');

        const prompt = await (await rpc(app, { jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'explain-diff' } })).json();
        expect(prompt.error.code).toBe(-32602);
    });

    test('resources/templates/list is implemented', async () => {
        const json = await (await rpc(buildApp(), { jsonrpc: '2.0', id: 1, method: 'resources/templates/list' })).json();
        expect(json.result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toEqual([
            'artifact://{name}',
            'skill://{id}/references/{name}',
        ]);
        expect(['public', 'private']).toContain(json.result.cacheScope);
    });

    test('a repo outside the allowed roots tells the model to ask the user', async () => {
        const allowed = tmpDir();
        const outside = tmpDir();
        const app = createMCPHttpApp({ defaultRepo: allowed, allowedRepoRoots: [] });
        const json = await (await rpc(app, {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'get_diff', arguments: { repo: outside } },
        })).json();

        expect(json.result.isError).toBe(true);
        const [message, hint] = json.result.content[0].text.split('\n');
        expect(message).toBe(`This DiffStudy server is not allowed to read ${fs.realpathSync(outside)}.`);
        expect(hint).toBe(`Ask the user to add ${path.dirname(fs.realpathSync(outside))} to DIFFSTUDY_ALLOWED_REPO_ROOTS and restart the DiffStudy MCP server.`);
    });

    test('the default HTTP handlers run with the http transport', async () => {
        const repo = tmpDir();
        const app = createMCPHttpApp({ defaultRepo: repo, allowedRepoRoots: [] });
        const json = await (await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diffstudy_status', arguments: {} } })).json();
        expect(json.result.structuredContent.transport).toBe('http');
        expect(json.result.structuredContent.allowedRepoRoots).toEqual([path.resolve(repo)]);
    });

    test('notifications get a 202 with no body', async () => {
        const app = buildApp();
        const res = await rpc(app, { jsonrpc: '2.0', method: 'notifications/initialized' });

        expect(res.status).toBe(202);
        expect(await res.text()).toBe('');
    });

    test('malformed notifications still get no response body', async () => {
        const app = buildApp();
        // No `id`, so JSON-RPC forbids a response even though this is invalid.
        const res = await rpc(app, { jsonrpc: '1.0', method: 'tools/list' });

        expect(res.status).toBe(202);
        expect(await res.text()).toBe('');
    });

    test('malformed JSON returns a parse error', async () => {
        const app = buildApp();
        const res = await app.request('/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{ not json',
        });
        const json = await res.json();

        expect(res.status).toBe(400);
        expect(json.error.code).toBe(-32700);
    });

    test('rejects invalid JSON-RPC values without throwing', async () => {
        const app = buildApp();

        for (const body of [null, [], [null], { jsonrpc: '1.0', id: 1, method: 'ping' }]) {
            const res = await rpc(app, body);
            const json = await res.json();
            expect(res.status).toBe(400);
            expect(json.error.code).toBe(-32600);
        }
    });

    test('rejects missing or mismatched routing headers', async () => {
        const app = buildApp();
        const body = {
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/call',
            params: { name: 'get_diff', arguments: {} },
        };

        const missing = await app.request('/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        expect(missing.status).toBe(400);
        expect((await missing.json()).error.code).toBe(-32020);

        const mismatched = await rpc(app, body, { 'Mcp-Name': 'list_commits' });
        expect(mismatched.status).toBe(400);
        expect((await mismatched.json()).error.code).toBe(-32020);
    });

    test('GET /mcp is rejected (legacy SSE deprecated)', async () => {
        const app = buildApp();
        const res = await app.request('/mcp', { method: 'GET' });
        expect(res.status).toBe(405);
    });
});

describe('protocol version negotiation', () => {
    test('an unsupported version returns UnsupportedProtocolVersion, not HeaderMismatch', async () => {
        const app = buildApp();
        const res = await rpc(
            app,
            { jsonrpc: '2.0', id: 1, method: 'tools/list' },
            { 'MCP-Protocol-Version': '2025-06-18' },
        );
        const json = await res.json();

        expect(res.status).toBe(400);
        expect(json.error.code).toBe(-32022);
        // The client needs the list to pick a mutually supported version.
        expect(json.error.data.supported).toContain(MCP_PROTOCOL_VERSION);
        expect(json.error.data.requested).toBe('2025-06-18');
    });

    test('a missing version header is a header mismatch', async () => {
        const app = buildApp();
        const res = await app.request('/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Mcp-Method': 'tools/list' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        const json = await res.json();

        expect(res.status).toBe(400);
        expect(json.error.code).toBe(-32020);
    });

    test('the version header must agree with _meta', async () => {
        const app = buildApp();
        const res = await rpc(app, {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list',
            params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' } },
        });
        const json = await res.json();

        expect(res.status).toBe(400);
        expect(json.error.code).toBe(-32020);
    });

    test('a matching _meta version is accepted', async () => {
        const app = buildApp();
        const res = await rpc(app, {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list',
            params: {
                _meta: {
                    'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
                    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0' },
                },
            },
        });

        expect(res.status).toBe(200);
        expect((await res.json()).result.tools.length).toBeGreaterThan(0);
    });

    test('clients that omit _meta entirely are still served', async () => {
        const app = buildApp();
        const res = await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
        expect(res.status).toBe(200);
    });
});

describe('origin validation', () => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

    test('rejects a remote browser origin with 403', async () => {
        const app = buildApp();
        const res = await rpc(app, body, { Origin: 'https://evil.example' });

        expect(res.status).toBe(403);
        // Spec allows a JSON-RPC error body with no id on a rejected origin.
        expect((await res.json()).id).toBeNull();
    });

    test('rejects an origin that merely resolves to loopback via DNS rebinding', async () => {
        const app = buildApp();
        // The attacker's DNS points at 127.0.0.1, but the Origin is still theirs.
        const res = await rpc(app, body, { Origin: 'http://rebind.evil.example:3333' });
        expect(res.status).toBe(403);
    });

    test('rejects the opaque "null" origin from sandboxed pages', async () => {
        const app = buildApp();
        const res = await rpc(app, body, { Origin: 'null' });
        expect(res.status).toBe(403);
    });

    test.each([
        'http://localhost:3333',
        'http://127.0.0.1:5173',
        'http://[::1]:3333',
    ])('allows the loopback origin %s', async (origin) => {
        const app = buildApp();
        const res = await rpc(app, body, { Origin: origin });
        expect(res.status).toBe(200);
    });

    test('allows an explicitly configured origin', async () => {
        const app = buildApp({ allowedOrigins: ['https://trusted.example'] });
        const res = await rpc(app, body, { Origin: 'https://trusted.example' });
        expect(res.status).toBe(200);
    });

    test('a wildcard allowlist disables the check', async () => {
        const app = buildApp({ allowedOrigins: ['*'] });
        const res = await rpc(app, body, { Origin: 'https://evil.example' });
        expect(res.status).toBe(200);
    });

    test('does not echo CORS headers back to a rejected origin', async () => {
        const app = buildApp();
        const res = await rpc(app, body, { Origin: 'https://evil.example' });
        expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });

    test('guards the info endpoint too', async () => {
        const app = buildApp();
        const res = await app.request('/', { headers: { Origin: 'https://evil.example' } });
        expect(res.status).toBe(403);
    });
});
