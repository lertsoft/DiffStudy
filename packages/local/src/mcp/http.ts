import { Hono } from 'hono';
import { cors } from 'hono/cors';
import * as path from 'path';
import { createMCPHandlers, MCP_SERVER_INSTRUCTIONS, type MCPHandlers } from './server';
import { ProtocolError, ToolError } from './results';
import { getGitExtractor, resolveAllowedRepoDir, type GitExtractor } from '@diffstudy/shared/git';
import { VERSION } from '@diffstudy/shared/version';
import { loadConfig } from '@diffstudy/shared/config';
import { assertHarnessNotExposed, defaultAllowedOrigins, isOriginAllowed, parsePort, resolveBindHost } from '@diffstudy/shared/net';

/**
 * DiffStudy MCP over stateless Streamable HTTP, following the 2026-07-28 spec
 * (https://blog.modelcontextprotocol.io/posts/2026-07-28/):
 *
 *   - No `initialize`/`initialized` handshake and no `Mcp-Session-Id`. Every
 *     request is self-describing and can land on any instance behind a plain
 *     round-robin load balancer.
 *   - Capability discovery via the `server/discover` RPC.
 *   - Header-based routing: `Mcp-Method` / `Mcp-Name` accompany each request,
 *     and must agree with the body.
 *   - List/read results carry `ttlMs` + `cacheScope` cache hints and are
 *     returned in a deterministic order so clients can cache tool catalogs.
 *
 * The stable @modelcontextprotocol/sdk does not implement this transport yet,
 * so it is a small, dependency-free implementation over Hono.
 */
export const MCP_PROTOCOL_VERSION = '2026-07-28';

/** Versions this server can serve. Reported by `server/discover` and `-32022`. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [MCP_PROTOCOL_VERSION];

const SERVER_INFO = { name: 'diffstudy', version: VERSION } as const;

const SERVER_CAPABILITIES = {
    tools: { listChanged: false },
    resources: { listChanged: false },
    prompts: { listChanged: false },
} as const;

// Tool/resource catalogs are static, so they can be cached aggressively.
const CATALOG_TTL_MS = 5 * 60 * 1000;
const NOT_CACHEABLE = { ttlMs: 0, cacheScope: 'private' } as const;

// Spec-defined JSON-RPC error codes (see basic/index#error-codes).
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

const PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo';

type JsonRpcRequest = {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
};

type JsonRpcResponse = {
    jsonrpc: '2.0';
    id: string | number | null;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
};

type HttpStatus = 200 | 202 | 400 | 403 | 404 | 405;

type Handlers = MCPHandlers;

export interface MCPHttpOptions {
    defaultRepo?: string;
    allowedRepoRoots?: string[];
    /**
     * Browser origins permitted to call this server, in addition to loopback
     * origins which are always allowed. Defaults to
     * `$DIFFSTUDY_ALLOWED_ORIGINS`; use `['*']` to disable the check.
     */
    allowedOrigins?: string[];
    /** Address to bind. Defaults to `$DIFFSTUDY_HOST`, then loopback. */
    hostname?: string;
    handlers?: Handlers;
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
    return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function rpcResult(id: string | number | null, result: Record<string, unknown>): JsonRpcResponse {
    // Servers SHOULD identify themselves in every result's `_meta` now that
    // there is no handshake to carry it.
    return { jsonrpc: '2.0', id, result: { ...result, _meta: { [SERVER_INFO_META]: SERVER_INFO } } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requestId(value: unknown): string | number | null {
    if (!isRecord(value)) return null;
    return typeof value.id === 'string' || typeof value.id === 'number' || value.id === null
        ? value.id
        : null;
}

/**
 * JSON-RPC notifications omit `id` entirely and MUST NOT receive a response,
 * so they are detected before validation can produce an error body.
 */
function isNotification(value: unknown): boolean {
    return isRecord(value) && value.id === undefined;
}

function validateJsonRpcRequest(value: unknown): JsonRpcResponse | null {
    const id = requestId(value);
    if (!isRecord(value)) {
        return rpcError(id, INVALID_REQUEST, 'Invalid Request: expected a JSON object');
    }
    if (value.jsonrpc !== '2.0') {
        return rpcError(id, INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
    }
    if (typeof value.method !== 'string' || value.method.length === 0) {
        return rpcError(id, INVALID_REQUEST, 'Invalid Request: method must be a non-empty string');
    }
    if (value.params !== undefined && !isRecord(value.params)) {
        return rpcError(id, INVALID_REQUEST, 'Invalid Request: params must be an object');
    }
    if (
        value.id !== undefined
        && value.id !== null
        && typeof value.id !== 'string'
        && typeof value.id !== 'number'
    ) {
        return rpcError(null, INVALID_REQUEST, 'Invalid Request: id must be a string, number, or null');
    }
    return null;
}

function decodeMcpName(value: string): string | null {
    if (!value.startsWith('=?base64?')) return value;
    if (!value.endsWith('?=')) return null;

    try {
        const encoded = value.slice('=?base64?'.length, -2);
        const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return null;
    }
}

/**
 * Validate the `MCP-Protocol-Version` header, which must be present, must
 * agree with `params._meta` when the client sends it there too, and must name a
 * version this server implements.
 *
 * Clients that omit the `_meta` fields are still served: the spec calls them
 * malformed, but rejecting them would lock out every client and hand-rolled
 * curl call that has not caught up to the stateless revision yet.
 */
function validateProtocolVersion(header: string | undefined, req: JsonRpcRequest): JsonRpcResponse | null {
    const id = req.id ?? null;

    if (!header) {
        return rpcError(id, HEADER_MISMATCH, 'Header mismatch: MCP-Protocol-Version header is required');
    }

    const meta = isRecord(req.params?._meta) ? req.params._meta : undefined;
    const metaVersion = meta?.[PROTOCOL_VERSION_META];
    if (typeof metaVersion === 'string' && metaVersion !== header) {
        return rpcError(
            id,
            HEADER_MISMATCH,
            `Header mismatch: MCP-Protocol-Version header '${header}' does not match _meta value '${metaVersion}'`,
        );
    }

    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(header)) {
        return rpcError(id, UNSUPPORTED_PROTOCOL_VERSION, 'Unsupported protocol version', {
            supported: [...SUPPORTED_PROTOCOL_VERSIONS],
            requested: header,
        });
    }

    return null;
}

function validateRoutingHeaders(
    methodHeader: string | undefined,
    nameHeader: string | undefined,
    req: JsonRpcRequest,
): JsonRpcResponse | null {
    const id = req.id ?? null;
    if (!methodHeader || methodHeader !== req.method) {
        return rpcError(id, HEADER_MISMATCH, 'Header mismatch: Mcp-Method must match the JSON-RPC method');
    }

    const nameField = req.method === 'resources/read' ? 'uri' : 'name';
    const requiresName = req.method === 'tools/call' || req.method === 'resources/read' || req.method === 'prompts/get';
    if (requiresName) {
        const expectedName = req.params?.[nameField];
        const decodedName = nameHeader ? decodeMcpName(nameHeader) : null;
        if (typeof expectedName !== 'string' || decodedName === null || decodedName !== expectedName) {
            return rpcError(id, HEADER_MISMATCH, `Header mismatch: Mcp-Name must match params.${nameField}`);
        }
    }

    return null;
}

async function dispatch(
    handlers: Handlers,
    req: JsonRpcRequest,
): Promise<{ response: JsonRpcResponse; status: HttpStatus }> {
    const id = req.id ?? null;
    const method = req.method;
    const params = req.params ?? {};

    const ok = (result: Record<string, unknown>) => ({ response: rpcResult(id, result), status: 200 as const });
    const failed = (code: number, message: string, status: HttpStatus, data?: unknown) =>
        ({ response: rpcError(id, code, message, data), status });

    try {
        switch (method) {
            case 'ping':
                return ok({});

            // `initialize` was retired by the stateless spec; answered like
            // `server/discover` so older clients still get a usable reply.
            case 'initialize':
            case 'server/discover':
                return ok({
                    protocolVersion: MCP_PROTOCOL_VERSION,
                    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
                    serverInfo: SERVER_INFO,
                    capabilities: SERVER_CAPABILITIES,
                    instructions: MCP_SERVER_INSTRUCTIONS,
                    ttlMs: CATALOG_TTL_MS,
                    cacheScope: 'public',
                });

            case 'tools/list': {
                const { tools } = await handlers.listTools();
                return ok({
                    tools: [...tools].sort((a, b) => a.name.localeCompare(b.name)),
                    ttlMs: CATALOG_TTL_MS,
                    cacheScope: 'public',
                });
            }

            case 'tools/call': {
                const name = params.name as string | undefined;
                if (!name) return failed(INVALID_PARAMS, 'Invalid params: tool name is required', 400);
                // Tool failures already come back as `isError` results, worded
                // exactly as on stdio; only an unknown tool throws.
                const result = await handlers.callTool(name, params.arguments);
                return ok(result);
            }

            case 'resources/list': {
                const { resources } = await handlers.listResources();
                // The list includes the user's saved results, so it is neither
                // static nor shareable.
                return ok({
                    resources: [...resources].sort((a, b) => a.uri.localeCompare(b.uri)),
                    ...NOT_CACHEABLE,
                });
            }

            case 'resources/templates/list': {
                const { resourceTemplates } = await handlers.listResourceTemplates();
                return ok({
                    resourceTemplates: [...resourceTemplates].sort((a, b) => a.uriTemplate.localeCompare(b.uriTemplate)),
                    ttlMs: CATALOG_TTL_MS,
                    cacheScope: 'public',
                });
            }

            case 'resources/read': {
                const uri = params.uri as string | undefined;
                if (!uri) return failed(INVALID_PARAMS, 'Invalid params: resource uri is required', 400);
                const result = await handlers.readResource(uri);
                // Skill definitions are static and shareable; diffs and saved
                // results change and belong to one user.
                if (uri.startsWith('skill://')) {
                    return ok({ ...result, ttlMs: CATALOG_TTL_MS, cacheScope: 'public' });
                }
                return ok({ ...result, ...NOT_CACHEABLE });
            }

            case 'prompts/list': {
                const { prompts } = await handlers.listPrompts();
                return ok({
                    prompts: [...prompts].sort((a, b) => a.name.localeCompare(b.name)),
                    ttlMs: CATALOG_TTL_MS,
                    cacheScope: 'public',
                });
            }

            case 'prompts/get': {
                const name = params.name as string | undefined;
                if (!name) return failed(INVALID_PARAMS, 'Invalid params: prompt name is required', 400);
                const promptArgs = isRecord(params.arguments)
                    ? Object.fromEntries(
                        Object.entries(params.arguments).map(([k, v]) => [k, String(v)]),
                    )
                    : undefined;
                const result = await handlers.getPrompt(name, promptArgs);
                return ok({ ...result, ...NOT_CACHEABLE });
            }

            default:
                // The spec requires 404 here so clients can tell this apart
                // from a legacy HTTP+SSE server that has no MCP endpoint.
                return failed(METHOD_NOT_FOUND, `Method not found: ${method}`, 404);
        }
    } catch (error) {
        if (error instanceof ProtocolError) return failed(error.code, error.message, 200);
        const message = error instanceof Error ? error.message : 'Unknown error';
        return failed(INTERNAL_ERROR, message, 200);
    }
}

/**
 * Resolve a caller's repo inside the allowed roots. A refusal tells the model
 * to involve the user, since only they can widen the allowlist.
 */
function allowedRepoResolver(defaultRepo?: string, allowedRepoRoots?: string[]) {
    return (repo?: string): GitExtractor => {
        try {
            return getGitExtractor(resolveAllowedRepoDir(repo, defaultRepo, allowedRepoRoots));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const refused = message.match(/^Repository path is not allowed: (.+?)\. Add its parent/);
            if (refused) {
                throw new ToolError(
                    `This DiffStudy server is not allowed to read ${refused[1]}.`,
                    `Ask the user to add ${path.dirname(refused[1])} to DIFFSTUDY_ALLOWED_REPO_ROOTS and restart the DiffStudy MCP server.`,
                );
            }
            throw error;
        }
    };
}

export function createMCPHttpApp(options: MCPHttpOptions = {}): Hono {
    const handlers = options.handlers || createMCPHandlers({
        defaultRepo: options.defaultRepo,
        transport: 'http',
        allowedRepoRoots: options.allowedRepoRoots,
        resolveGitFn: allowedRepoResolver(options.defaultRepo, options.allowedRepoRoots),
    });
    const allowedOrigins = options.allowedOrigins ?? defaultAllowedOrigins();
    const app = new Hono();

    // Origin validation is mandatory for Streamable HTTP: without it any page
    // the user visits could reach this server via DNS rebinding and read every
    // repo it can see. Runs before CORS so rejected origins never get headers.
    app.use('/*', async (c, next) => {
        const origin = c.req.header('Origin');
        if (!isOriginAllowed(origin, allowedOrigins)) {
            return c.json(
                rpcError(null, INVALID_REQUEST, `Forbidden: origin '${origin}' is not allowed`),
                403,
            );
        }
        return next();
    });

    app.use('/*', cors({
        origin: (origin) => (isOriginAllowed(origin, allowedOrigins) ? origin : null),
        allowMethods: ['POST', 'GET', 'OPTIONS'],
        allowHeaders: ['Content-Type', 'MCP-Protocol-Version', 'Mcp-Method', 'Mcp-Name', 'Authorization'],
        exposeHeaders: ['MCP-Protocol-Version'],
    }));

    app.get('/', (c) =>
        c.json({
            name: SERVER_INFO.name,
            version: SERVER_INFO.version,
            protocolVersion: MCP_PROTOCOL_VERSION,
            transport: 'streamable-http (stateless)',
            endpoint: '/mcp',
        }),
    );

    // Legacy HTTP+SSE GET stream is deprecated in the stateless spec.
    app.get('/mcp', (c) =>
        c.json(
            rpcError(null, INVALID_REQUEST, 'This is a stateless MCP endpoint. Send JSON-RPC requests via POST /mcp.'),
            405,
        ),
    );

    app.post('/mcp', async (c) => {
        c.header('MCP-Protocol-Version', MCP_PROTOCOL_VERSION);

        let body: unknown;
        try {
            body = await c.req.json();
        } catch {
            return c.json(rpcError(null, PARSE_ERROR, 'Parse error: invalid JSON'), 400);
        }

        if (Array.isArray(body)) {
            return c.json(rpcError(null, INVALID_REQUEST, 'Invalid Request: JSON-RPC batches are not supported'), 400);
        }

        if (isNotification(body)) {
            return c.body(null, 202);
        }

        const requestError = validateJsonRpcRequest(body);
        if (requestError) {
            return c.json(requestError, 400);
        }

        const request = body as JsonRpcRequest;

        const versionError = validateProtocolVersion(c.req.header('MCP-Protocol-Version'), request);
        if (versionError) {
            return c.json(versionError, 400);
        }

        const headerError = validateRoutingHeaders(
            c.req.header('Mcp-Method'),
            c.req.header('Mcp-Name'),
            request,
        );
        if (headerError) {
            return c.json(headerError, 400);
        }

        const { response, status } = await dispatch(handlers, request);
        return c.json(response, status);
    });

    return app;
}

export async function startMCPHttpServer(port: number = 3333, options: MCPHttpOptions = {}) {
    const hostname = resolveBindHost(options.hostname);
    assertHarnessNotExposed(hostname, loadConfig);
    const app = createMCPHttpApp(options);

    let server;
    let currentPort = port;
    const maxRetries = 10;

    for (let i = 0; i < maxRetries; i++) {
        try {
            server = Bun.serve({ port: currentPort, hostname, fetch: app.fetch });
            break;
        } catch (error) {
            const err = error as { code?: string; message?: string };
            if (err.code === 'EADDRINUSE' || err.message?.includes('Address already in use')) {
                console.error(`Port ${currentPort} is in use, trying ${currentPort + 1}...`);
                currentPort++;
            } else {
                throw error;
            }
        }
    }

    if (!server) {
        throw new Error(`Could not find an open port after ${maxRetries} attempts.`);
    }

    console.error(`DiffStudy MCP (stateless HTTP, spec ${MCP_PROTOCOL_VERSION}) running at http://${hostname}:${currentPort}/mcp`);
    return { port: currentPort, hostname };
}

if (import.meta.main) {
    startMCPHttpServer(parsePort(process.env.PORT, 3333), {
        defaultRepo: process.env.DIFFSTUDY_REPO,
    }).catch(console.error);
}
