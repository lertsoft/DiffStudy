import { Hono } from 'hono';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { cors } from 'hono/cors';
import { guideAssets, guideHtml } from '@diffstudy/shared/docs';
import {
    DiffFormatter,
    DiffStudyError,
    describeTarget,
    emptyDiffError,
    formatCliCommand,
    getGitExtractor,
    getTargetDiffs,
    listAllowedFolders,
    parseTarget,
    resolveAllowedRepoDir,
    resolveTargetRefs,
    toUserError,
    withRepoMutationLock,
    type DiffTarget,
    type GitExtractor,
    type ParsedDiff,
} from '@diffstudy/shared/git';
import {
    LLM_PROVIDERS,
    applySavedConfig,
    explicitEffort,
    formatShellOverrides,
    getConfigFilePath,
    getEffortLevels,
    getProviderDefaultModel,
    modelLabel,
    effectiveModel,
    getProviderKind,
    getProviderLabel,
    isCLIProvider,
    isLLMAvailable,
    isLLMProvider,
    isSafeModelName,
    loadConfig,
    modelCacheIdentity,
    shellOwnedKeys,
    updateConfigFile,
    type Config,
    type LLMProvider,
} from '@diffstudy/shared/config';
import { listProviderModels, type ModelList } from '@diffstudy/shared/harness/models';
import {
    LLMClient,
    type ChatMessage,
    createExplainPrompt,
    createReviewPrompt,
    createQuestionPrompt,
    createSummaryPrompt,
    type DiagramTheme,
} from '@diffstudy/shared/llm';
import { noticeFromSnapshots, serializeNotice } from '@diffstudy/shared/llm/unavailable';
import { formatProvenance, provenanceFrom } from '@diffstudy/shared/llm/provenance';
import {
    listSkills,
    loadSkill,
    loadSkillReference,
    getSkillEntry,
    resolveSkill,
    requireSkill,
    describeSkillEntry,
    getFollowUpSkills,
    routeQuestion,
    suggestSkills,
    getSkillsBackgroundMode,
    hashDiffs,
    SkillResultCache,
    buildArtifactLabel,
    saveSkillArtifact,
    isLibraryFile,
    listArtifacts,
    readArtifactMetadata,
    getDefaultArtifactDir,
    type ArtifactEntry,
    type QuestionRoute,
    type SkillEntry,
} from '@diffstudy/shared/skills';
import {
    CHECK_VERDICT_INSTRUCTION,
    defaultSkillCache,
    extractVerdict,
    formatCheckResult,
    listCachedResults,
    planCheck,
    checkParts,
    runCheck,
    runPromptOnDiffs,
    runSkillOnDiffs,
    type ChatCapable,
    type CheckResult,
    type CheckSection,
    type SkillRunResult,
} from '@diffstudy/shared/skills/runner';
import { buildSkillBrief, CHECK_BRIEF_ID, formatBriefCommand } from '@diffstudy/shared/harness/brief';
import { VERSION } from '@diffstudy/shared/version';
import { getHarnessSnapshots, type HarnessSnapshot } from '@diffstudy/shared/harness/registry';
import { DEFAULT_WEB_PORT, assertHarnessNotExposed, defaultAllowedOrigins, isLoopbackHostname, isOriginAllowed, parsePort, resolveBindHost } from '@diffstudy/shared/net';
import { join, dirname, resolve, extname, sep, basename } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import { constants as fsConstants, existsSync, promises as fs, realpathSync, statSync } from 'fs';

const formatter = new DiffFormatter();

type Body = Record<string, unknown>;

/** A failure with an HTTP status, shown to the user as is. */
class HttpError extends Error {
    constructor(readonly status: ContentfulStatusCode, message: string, readonly hint?: string, readonly code?: string) {
        super(message);
    }
}

interface TargetContext {
    git: GitExtractor;
    repoDir: string;
    /** Set when the caller chose the repository, so printed commands carry `-C`. */
    repoArg?: string;
    target: DiffTarget;
}

function str(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
}

function resolveTargetContext(input: Body): TargetContext {
    const repoParam = str(input.repo);
    const repoDir = resolveAllowedRepoDir(repoParam);
    const target = parseTarget(input, 'web');
    return { git: getGitExtractor(repoDir), repoDir, repoArg: repoParam ? repoDir : undefined, target };
}

async function readBody(c: Context): Promise<Body> {
    const body = await c.req.json().catch(() => ({}));
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Body : {};
}

function firstLine(message: string): string {
    return message.split('\n').map((line) => line.trim()).find(Boolean) ?? 'Unknown error';
}

type FailureBody = { success: false; error: string; hint?: string; code?: string };

/** The error envelope and status for a failed request. */
function failureBody(error: unknown, context: { target?: DiffTarget; repo?: string } = {}): { status: ContentfulStatusCode; body: FailureBody } {
    if (error instanceof HttpError) {
        return { status: error.status, body: { success: false, error: error.message, ...(error.hint ? { hint: error.hint } : {}), ...(error.code ? { code: error.code } : {}) } };
    }

    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('Repository path is not allowed')) {
        return { status: 403, body: { success: false, error: firstLine(message), code: 'repo-not-allowed' } };
    }
    if (message.startsWith('Unknown skill')) {
        return { status: 400, body: { success: false, error: firstLine(message), code: 'unknown-skill' } };
    }

    const userError = toUserError(error, { ...context, surface: 'web' });
    if (userError instanceof DiffStudyError) {
        const status = userError.code === 'ref-not-found' ? 404 : 400;
        return { status, body: { success: false, error: userError.message, ...(userError.hint ? { hint: userError.hint } : {}), code: userError.code } };
    }
    return { status: 500, body: { success: false, error: firstLine(userError.message) } };
}

function failure(c: Context, error: unknown, context: { target?: DiffTarget; repo?: string } = {}) {
    const { status, body } = failureBody(error, context);
    return c.json(body, status);
}

const NDJSON = 'application/x-ndjson';

/** The client asked for a Check as a stream of events (docs/specs/api.md). */
function wantsStream(c: Context): boolean {
    return (c.req.header('Accept') ?? '').includes(NDJSON);
}

/**
 * One JSON event per line. `run` sends progress events; the last line is always
 * `{ event: 'done', ...envelope }`, failures included. A client that leaves
 * stops getting events, but the run finishes (and is saved) anyway.
 */
function eventStream(run: (send: (event: object) => void) => Promise<object>): Response {
    const encoder = new TextEncoder();
    let open = true;
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            const send = (event: object) => {
                if (!open) return;
                try {
                    controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
                } catch {
                    open = false;
                }
            };
            try {
                send({ event: 'done', ...await run(send) });
            } catch (error) {
                send({ event: 'done', ...failureBody(error).body });
            }
            if (open) controller.close();
        },
        cancel() {
            open = false;
        },
    });
    return new Response(stream, {
        headers: { 'Content-Type': `${NDJSON}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
}

function sanitizeHistory(raw: unknown): ChatMessage[] {
    if (!Array.isArray(raw)) return [];
    return raw
        .filter((entry): entry is { role: 'user' | 'assistant'; content: string } =>
            typeof entry === 'object'
            && entry !== null
            && ((entry as { role?: unknown }).role === 'user' || (entry as { role?: unknown }).role === 'assistant')
            && typeof (entry as { content?: unknown }).content === 'string',
        )
        .slice(-40)
        .map((entry) => ({ role: entry.role, content: entry.content }));
}

function parseFormat(value: unknown): 'html' | 'markdown' | undefined {
    return value === 'html' || value === 'markdown' ? value : undefined;
}

/** Check's forced audits from ids, commands or labels; anything else is ignored. */
function parseInclude(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string').map((item) => resolveSkill(item)?.id ?? item)
        : [];
}

function parseTheme(value: unknown): DiagramTheme | undefined {
    return value === 'light' || value === 'dark' ? value : undefined;
}

function diffStats(diffs: ParsedDiff[]) {
    return {
        files: diffs.length,
        additions: diffs.reduce((sum, diff) => sum + diff.additions, 0),
        deletions: diffs.reduce((sum, diff) => sum + diff.deletions, 0),
    };
}

async function commitSubjectFor(context: TargetContext): Promise<string | undefined> {
    if (context.target.kind !== 'commit' || context.target.compare) return undefined;
    return await context.git.getCommitSubject(context.target.commit) ?? undefined;
}

function followUpOf(entry: SkillEntry) {
    return { id: entry.id, label: entry.label, icon: entry.icon, name: entry.name, summary: entry.summary };
}

function artifactUrl(name: string): string {
    return `/artifacts/${encodeURIComponent(name)}`;
}

function serializeArtifact(entry: ArtifactEntry) {
    return { ...entry, modifiedAt: entry.modifiedAt.toISOString(), url: artifactUrl(entry.name) };
}

function artifactInfo(path: string, skillId: string) {
    const name = basename(path);
    return { name, path, url: artifactUrl(name), label: skillId === CHECK_BRIEF_ID ? 'Check' : getSkillEntry(skillId)?.label ?? 'Saved result' };
}

const ARTIFACT_EXTENSIONS = new Set(['.html', '.md']);

/** A library file by name (or `latest`); nothing outside the library directory. */
function resolveLibraryFile(rawName: string): string {
    const name = rawName.trim();
    if (name === 'latest') {
        const latest = listArtifacts({ limit: 1 })[0];
        if (!latest) throw new HttpError(404, 'The library is empty.', 'Run a study guide or diagram and it is saved here automatically.', 'artifact-not-found');
        if (!isLibraryFile(latest.path, getDefaultArtifactDir())) {
            throw new HttpError(403, 'Forbidden', undefined, 'artifact-outside-library');
        }
        return latest.path;
    }
    if (!name || name.includes('/') || name.includes('\\') || name.includes('\0') || name.startsWith('.')
        || !ARTIFACT_EXTENSIONS.has(extname(name).toLowerCase())) {
        throw new HttpError(400, 'Invalid saved result name.', 'Use a name from GET /artifacts.', 'invalid-artifact-name');
    }

    const dir = resolve(getDefaultArtifactDir());
    const filePath = resolve(dir, name);
    if (dirname(filePath) !== dir || !existsSync(filePath) || !statSync(filePath).isFile()) {
        throw new HttpError(404, `No saved result named '${name}'.`, 'Use a name from GET /artifacts.', 'artifact-not-found');
    }
    if (!isLibraryFile(filePath, dir)) {
        throw new HttpError(403, 'Forbidden', undefined, 'artifact-outside-library');
    }
    return filePath;
}

// Saved results run their own scripts, but must not act as this origin: no
// same-origin access to the API, no network, no forms.
const ARTIFACT_CSP = [
    'sandbox allow-scripts',
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    'media-src data: blob:',
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
].join('; ');

const REVIEW_ID = 'review';

interface BriefRequest {
    /** Skill id, command or label, or `check`. */
    skill: string;
    focus?: string;
    format?: 'html' | 'markdown';
    theme?: DiagramTheme;
    /** Check only: audits the caller forced. */
    include?: string[];
}

// Get the directory of this file for serving static files
// This needs to work both in development and when installed globally
const __dirname = dirname(fileURLToPath(import.meta.url));

// Try multiple possible locations for web files
function findWebDir(): string {
    const possiblePaths = [
        join(__dirname, '../web'),
        join(__dirname, '../../src/web'),
        join(__dirname, '../src/web'),
        resolve(__dirname, '../../web'),
    ];

    for (const p of possiblePaths) {
        if (existsSync(join(p, 'index.html'))) {
            return p;
        }
    }

    console.warn('Warning: Could not find web directory. Tried:', possiblePaths);
    return possiblePaths[0];
}

const webDir = findWebDir();

const STATIC_MIME_TYPES: Record<string, string> = {
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.webm': 'video/webm',
    '.mp4': 'video/mp4',
    '.webp': 'image/webp',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
};

/** A file under `root` for a URL path, or a status when it is unsafe or missing. */
function resolveStaticFile(root: string, rawPath: string): string | 400 | 403 | 404 {
    let decodedPath: string;
    try {
        decodedPath = decodeURIComponent(rawPath);
    } catch {
        return 400;
    }
    if (!decodedPath || decodedPath.includes('\0') || decodedPath.includes('\\')) return 400;

    const rootDir = resolve(root);
    const targetPath = resolve(rootDir, decodedPath);
    if (targetPath === rootDir || !targetPath.startsWith(rootDir + sep)) return 403;
    if (!existsSync(targetPath) || !statSync(targetPath).isFile()) return 404;
    return targetPath;
}

export interface APIServerOptions {
    /**
     * Browser origins permitted to call this server, on top of loopback
     * origins which are always allowed. Defaults to
     * `$DIFFSTUDY_ALLOWED_ORIGINS`; use `['*']` to disable the check.
     */
    allowedOrigins?: string[];
    /** Address to bind. Defaults to `$DIFFSTUDY_HOST`, then loopback. */
    hostname?: string;
    /** Where `/harnesses` and the no-provider notice get snapshots. Defaults to the cached harness registry. */
    harnesses?: (refresh: boolean) => Promise<HarnessSnapshot[]>;
    /** Configuration source. Defaults to `loadConfig`. */
    config?: () => Config;
    /** Model client for a configuration. Defaults to `LLMClient`. */
    llm?: (config: Config) => ChatCapable;
    /** Where `/models` gets a provider's models. Defaults to asking the provider's CLI. */
    models?: (provider: LLMProvider) => Promise<ModelList>;
}

const SETTINGS_KEYS = ['DIFFSTUDY_LLM_PROVIDER', 'DIFFSTUDY_MODEL', 'DIFFSTUDY_EFFORT'];
const MODEL_LIST_FRESH_MS = 5 * 60_000;

function artifactScope(repo: string, config: Config): string {
    return createHash('sha256').update(repo).digest('hex') + '|' + modelCacheIdentity(config);
}

function defaultHarnessSource(refresh: boolean): Promise<HarnessSnapshot[]> {
    return getHarnessSnapshots(refresh ? { refresh: true } : { staleWhileRevalidate: true });
}

const MAX_REMEMBERED_ARTIFACTS = 200;

export function createAPIApp(options: APIServerOptions = {}) {
    const app = new Hono();
    const allowedOrigins = options.allowedOrigins ?? defaultAllowedOrigins();
    const harnessSource = options.harnesses ?? defaultHarnessSource;
    const getConfig = options.config ?? loadConfig;
    const createLLM = (config: Config): ChatCapable => {
        const client = options.llm?.(config) ?? new LLMClient(config);
        return { get cacheIdentity() { return modelCacheIdentity(config); }, chat: (messages) => client.chat(messages) };
    };
    const modelSource = options.models ?? ((provider: LLMProvider) => {
        // API keys saved only in the config file reach the environment through loadConfig.
        try { loadConfig(); } catch { /* Listing does not need a valid saved provider. */ }
        return listProviderModels(provider);
    });
    const modelLists = new Map<LLMProvider, { at?: number; list: Promise<ModelList> }>();
    // A server others can reach must not switch itself to a personal
    // subscription CLI (see assertHarnessNotExposed), so only loopback can save.
    const settingsEditable = isLoopbackHostname(resolveBindHost(options.hostname));
    const plainCache = new SkillResultCache<SkillRunResult>(50);
    // Library path per cached result, so a cache hit does not save a duplicate.
    const savedArtifacts = new Map<string, string>();

    const buildNotice = async (config: Config) => {
        const snapshots = await harnessSource(false).catch(() => [] as HarnessSnapshot[]);
        return noticeFromSnapshots(snapshots, config);
    };

    const provenance = (config: Config, result: { cached?: boolean; usage?: SkillRunResult['usage'] }, durationMs?: number) => {
        const value = provenanceFrom(config, result, durationMs);
        return { ...value, text: formatProvenance(value) };
    };

    const buildBrief = async (context: TargetContext, diffs: ParsedDiff[], request: BriefRequest) => {
        const isCheck = request.skill.trim().toLowerCase() === CHECK_BRIEF_ID;
        const entry = isCheck ? undefined : requireSkill(request.skill);
        const project = context.target.kind === 'project';
        if (isCheck && project) {
            throw new HttpError(400, 'Check needs a diff, not the whole project.', 'Pick local changes, Staged, a commit, or a branch.', 'project-needs-diff');
        }
        const brief = buildSkillBrief({
            skillId: entry?.id ?? CHECK_BRIEF_ID,
            repoDir: context.repoDir,
            target: await resolveTargetRefs(context.git, context.target).catch(() => context.target),
            diffs: project ? undefined : diffs,
            focus: request.focus,
            format: request.format,
            theme: request.theme,
            commitSubject: await commitSubjectFor(context),
            delivery: 'cli',
            reserve: false,
            include: request.include,
        });
        const command = formatBriefCommand(entry?.id ?? CHECK_BRIEF_ID, context.target, {
            repoArg: context.repoArg,
            focus: request.focus,
            format: request.format,
            theme: request.theme,
            include: brief.include,
        });
        return {
            skillId: brief.skillId,
            title: brief.title,
            text: brief.text,
            command,
            outputPath: brief.outputPath,
            omittedFiles: brief.omittedFiles,
        };
    };

    type RoutePayload = { kind: 'skill' | 'check'; skillId?: string; label: string; matched: string | null };

    const unavailable = async (
        config: Config,
        context: TargetContext,
        diffs: ParsedDiff[],
        brief: BriefRequest | null,
        route?: RoutePayload | null,
    ) => {
        const notice = await buildNotice(config);
        const briefPayload = brief ? await buildBrief(context, diffs, brief) : undefined;
        const matched = route && route.matched !== null ? `Matched ${route.label}, not run` : undefined;
        return {
            llmAvailable: false as const,
            notice: serializeNotice(notice, { matched, briefCommand: briefPayload?.command }),
            ...(route !== undefined ? { route } : {}),
            ...(matched ? { matched } : {}),
            ...(briefPayload ? { brief: { skillId: briefPayload.skillId, title: briefPayload.title, text: briefPayload.text, command: briefPayload.command } } : {}),
        };
    };

    interface ModelRequest {
        context: TargetContext;
        config: Config;
        available: boolean;
        diffs: ParsedDiff[];
    }

    /** Resolve target, diff and config for a model endpoint; empty diffs are errors. */
    const prepareModelRequest = async (body: Body): Promise<ModelRequest> => {
        const context = resolveTargetContext(body);
        const config = getConfig();
        const diffs = await getTargetDiffs(context.git, context.target, 'web');
        if (context.target.kind !== 'project' && diffs.length === 0) throw emptyDiffError(context.target, 'web');
        return { context, config, available: isLLMAvailable(config), diffs };
    };

    const assertRunnable = (request: ModelRequest) => {
        if (request.context.target.kind === 'project') {
            throw new HttpError(
                400,
                "DiffStudy's model works on a diff; a whole-project explainer is built by your AI app.",
                'Copy the brief for your AI app (POST /brief with project: true).',
                'project-needs-agent',
            );
        }
    };

    /**
     * Save a result to the shared library, once per distinct result: a cached
     * answer returns the artifact saved the first time instead of a copy.
     */
    const saveToLibrary = async (
        request: ModelRequest,
        skillId: string,
        body: { html: string } | { content: string },
        identity: { diffHash: string; focus?: string; extra?: string },
    ) => {
        const text = 'html' in body ? body.html : body.content;
        const key = [artifactScope(request.context.repoDir, request.config), skillId, identity.diffHash, identity.focus ?? '', identity.extra ?? '', createHash('sha256').update(text).digest('hex').slice(0, 16)].join('|');
        const known = savedArtifacts.get(key);
        if (known && existsSync(known)) return artifactInfo(known, skillId);

        const { context, config } = request;
        const description = describeTarget(await resolveTargetRefs(context.git, context.target).catch(() => context.target));
        const project = basename(context.repoDir);
        const path = saveSkillArtifact({
            skillId,
            ...('html' in body ? { html: body.html } : { content: body.content, extension: 'md' }),
            label: buildArtifactLabel(project, description.slug, identity.focus),
            metadata: {
                source: 'diffstudy',
                model: modelLabel(config),
                repo: context.repoDir,
                project,
                scope: description.scope,
                focus: identity.focus,
            },
        });
        savedArtifacts.set(key, path);
        while (savedArtifacts.size > MAX_REMEMBERED_ARTIFACTS) {
            const oldest = savedArtifacts.keys().next().value;
            if (oldest === undefined) break;
            savedArtifacts.delete(oldest);
        }
        return artifactInfo(path, skillId);
    };

    /**
     * Skill results go to the library like they do in the terminal UI: HTML
     * pages, and Markdown reports (security and state checks). Quiz turns are
     * a conversation, and an HTML skill that returned no page is not saved.
     */
    const saveSkillResult = async (request: ModelRequest, result: SkillRunResult, theme?: string) => {
        const identity = { diffHash: result.diffHash, focus: result.focus, extra: `${result.format}|${theme ?? ''}` };
        if (result.html) return saveToLibrary(request, result.skillId, { html: result.html }, identity);
        if (result.format === 'html' || result.skillId === 'socratic-tutor' || !result.content.trim()) return undefined;
        return saveToLibrary(request, result.skillId, { content: result.content }, identity);
    };

    const skillPayload = async (request: ModelRequest, result: SkillRunResult, theme?: string) => {
        const artifact = await saveSkillResult(request, result, theme);
        return {
            llmAvailable: true as const,
            skillId: result.skillId,
            label: result.label,
            content: result.content,
            ...(result.html ? { html: result.html } : {}),
            ...(artifact ? { artifact } : {}),
            cached: result.cached,
            provenance: provenance(request.config, result, result.durationMs),
            ...(result.skillId === 'socratic-tutor' ? { quiz: true } : {}),
        };
    };

    const checkPayload = (request: ModelRequest, include: string[], result: CheckResult, durationMs: number, artifact?: ReturnType<typeof artifactInfo>) => {
        const allCached = result.sections.every((section) => section.cached);
        return {
            llmAvailable: true as const,
            plan: planCheck(request.diffs, include),
            verdict: result.verdict ?? null,
            verdictLevel: result.verdictLevel ?? null,
            sections: result.sections,
            ...(artifact ? { artifact } : {}),
            provenance: provenance(request.config, { cached: allCached }, durationMs),
        };
    };

    const runCheckFor = async (request: ModelRequest, include: string[], refresh: boolean, onSectionDone?: (section: CheckSection, done: number, total: number) => void) => {
        const started = Date.now();
        const result = await runCheck(createLLM(request.config), request.diffs, {
            scope: describeTarget(request.context.target).scope,
            include,
            refresh,
            onSectionDone,
        });
        const durationMs = Date.now() - started;
        // A check where every part failed has nothing worth keeping.
        const artifact = result.sections.every((section) => section.error)
            ? undefined
            : await saveToLibrary(request, CHECK_BRIEF_ID, { content: formatCheckResult(result) }, { diffHash: result.diffHash });
        return { result, payload: checkPayload(request, include, result, durationMs, artifact) };
    };

    /**
     * Answer with a Check: one JSON reply, or, when the client asks for a
     * stream, the parts first, then each part as it finishes, then the reply.
     */
    const checkResponse = async (
        c: Context,
        request: ModelRequest,
        include: string[],
        refresh: boolean,
        shape: (result: CheckResult, payload: ReturnType<typeof checkPayload>) => object,
        start: object = {},
    ) => {
        if (!wantsStream(c)) {
            const { result, payload } = await runCheckFor(request, include, refresh);
            return c.json({ success: true, data: shape(result, payload) });
        }
        // Parts can take minutes, and Bun drops a response that sends nothing
        // for ten seconds. Lift that limit for this request only.
        (c.env as { timeout?: (request: Request, seconds: number) => void } | undefined)?.timeout?.(c.req.raw, 0);
        return eventStream(async (send) => {
            const plan = planCheck(request.diffs, include);
            send({ event: 'start', ...start, plan, parts: checkParts(plan) });
            const { result, payload } = await runCheckFor(request, include, refresh, (section, done, total) => send({ event: 'section', section, done, total }));
            return { success: true, data: shape(result, payload) };
        });
    };

    // This server reads local repositories and can switch branches, so a page
    // the user merely visits must not be able to drive it. Browsers always send
    // `Origin` cross-origin, so rejecting non-loopback origins blocks both
    // plain CSRF and DNS rebinding while leaving CLI clients unaffected.
    app.use('/*', async (c, next) => {
        const origin = c.req.header('Origin');
        if (!isOriginAllowed(origin, allowedOrigins)) {
            return c.json({ success: false, error: `Forbidden: origin '${origin}' is not allowed` }, 403);
        }
        return next();
    });

    app.use('/*', cors({
        origin: (origin) => (isOriginAllowed(origin, allowedOrigins) ? origin : null),
    }));

    const serveIndex = (c: Context) => {
        const filePath = join(webDir, 'index.html');
        if (!existsSync(filePath)) {
            return c.text(`Web UI not found. Looking in: ${webDir}\n\nMake sure you're running from the DiffStudy project directory, or the web files exist.`, 404);
        }
        return new Response(Bun.file(filePath), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    };

    app.get('/', serveIndex);
    app.get('/guide', serveIndex);
    app.get('/docs', (c) => c.html(guideHtml));
    app.get('/docs/', (c) => c.redirect('/docs', 301));
    for (const [name, asset] of guideAssets) {
        app.get(`/assets/${name}`, (c) => {
            c.header('Content-Type', asset.contentType);
            c.header('Cache-Control', 'public, max-age=300');
            return c.body(asset.body);
        });
    }

    app.get('/guide/*', async (c) => {
        const resolved = resolveStaticFile(join(webDir, 'guide'), c.req.path.slice('/guide/'.length));
        if (resolved === 400) return c.text('Invalid asset path', 400);
        if (resolved === 403) return c.text('Forbidden', 403);
        if (resolved === 404) return c.text('Guide asset not found', 404);

        const contentType = STATIC_MIME_TYPES[extname(resolved).toLowerCase()] || 'application/octet-stream';
        return new Response(Bun.file(resolved), {
            headers: {
                'Content-Type': contentType,
                'Cache-Control': 'public, max-age=300',
            },
        });
    });

    app.get('/status', async (c) => {
        try {
            const repoDir = resolveAllowedRepoDir(str(c.req.query('repo')));
            const config = getConfig();
            const available = isLLMAvailable(config);
            return c.json({
                success: true,
                data: {
                    version: VERSION,
                    repo: repoDir,
                    repoName: basename(repoDir),
                    llm: {
                        available,
                        provider: config.provider,
                        model: effectiveModel(config),
                        ...(config.effort ? { effort: config.effort } : {}),
                        providerSource: config.providerSource ?? 'default',
                    },
                    ...(available ? {} : { notice: serializeNotice(await buildNotice(config)) }),
                    skillsBackground: getSkillsBackgroundMode(),
                },
            });
        } catch (error) {
            return failure(c, error);
        }
    });

    // Installed coding-agent CLIs: version, sign-in state, and whether DiffStudy can
    // use them. Snapshots carry no account details (no emails, ids, or tokens).
    const harnessResponse = async (refresh: boolean) => {
        const config = (() => {
            try {
                return getConfig();
            } catch {
                return undefined;
            }
        })();
        return { success: true, data: { provider: config?.provider ?? null, harnesses: await harnessSource(refresh) } };
    };

    // Folder picker for the Repository dialog. It lists folders only inside the
    // roots `repo` already accepts, so it reveals nothing the user could not open.
    app.get('/folders', (c) => {
        try {
            return c.json({ success: true, data: listAllowedFolders(str(c.req.query('path'))) });
        } catch (error) {
            return failure(c, error);
        }
    });

    // DiffStudy's model settings for the AI status dialog: the provider (a CLI
    // harness, an API, or a local server), its model, and its thinking level.
    // With no config, `providerError` says why the saved provider cannot be used.
    const settingsData = (config: Config | undefined, providerError?: string) => ({
        provider: config?.provider ?? '',
        providerSource: config ? config.providerSource ?? 'default' : 'chosen',
        model: !config || config.model === getProviderDefaultModel(config.provider) ? '' : config.model,
        effort: config?.effort ?? '',
        ...(providerError ? { providerError } : {}),
        editable: settingsEditable,
        configFile: getConfigFilePath(),
        shellOverrides: shellOwnedKeys(SETTINGS_KEYS),
        providers: LLM_PROVIDERS.map((id) => ({
            id,
            label: getProviderLabel(id),
            kind: getProviderKind(id),
            efforts: getEffortLevels(id),
        })),
    });

    const loadModelList = async (provider: LLMProvider, refresh = false): Promise<ModelList> => {
        const cached = modelLists.get(provider);
        if (cached && (cached.at === undefined || (!refresh && Date.now() - cached.at < MODEL_LIST_FRESH_MS))) {
            return cached.list;
        }

        const entry: NonNullable<typeof cached> = {
            list: Promise.resolve().then(() => modelSource(provider)).catch((error: unknown): ModelList => ({
                models: [], source: 'none', error: error instanceof Error ? error.message : String(error),
            })),
        };
        modelLists.set(provider, entry);
        const list = await entry.list;
        if (list.error) modelLists.delete(provider);
        else entry.at = Date.now();
        return list;
    };

    // An unknown or removed saved provider must stay fixable from the dialog.
    const currentSettings = () => {
        let config: Config;
        try {
            config = getConfig();
        } catch (error) {
            return settingsData(undefined, error instanceof Error ? error.message : String(error));
        }
        return settingsData(config);
    };

    app.get('/settings', (c) => {
        try {
            return c.json({ success: true, data: currentSettings() });
        } catch (error) {
            return failure(c, error);
        }
    });

    app.post('/settings', async (c) => {
        if (!settingsEditable) {
            return c.json({ success: false, error: 'Settings can only be changed when DiffStudy serves on this machine only (a loopback address).', code: 'settings-locked' }, 403);
        }
        const body = await readBody(c);
        const provider = str(body.provider);
        if (!isLLMProvider(provider)) {
            return c.json({ success: false, error: `Unknown provider: ${provider ?? '(none)'}` }, 400);
        }
        const model = str(body.model) ?? '';
        if (model && model !== getProviderDefaultModel(provider) && !isSafeModelName(model)) {
            return c.json({ success: false, error: `Not a model id: ${model}` }, 400);
        }
        const effort = str(body.effort) ?? '';
        if (effort && !getEffortLevels(provider)?.includes(effort)) {
            const explicitModel = model && model !== getProviderDefaultModel(provider);
            const advertised = provider === 'codex' && explicitEffort({ provider, effort }) &&
                (await loadModelList(provider)).models.some((option) =>
                    (explicitModel ? option.id === model : option.default) && option.efforts?.includes(effort));
            if (!advertised) {
                return c.json({ success: false, error: `${getProviderLabel(provider)} has no thinking level '${effort}'.` }, 400);
            }
        }

        const set: Record<string, string> = { DIFFSTUDY_LLM_PROVIDER: provider };
        const remove: string[] = [];
        if (model && model !== getProviderDefaultModel(provider)) set.DIFFSTUDY_MODEL = model;
        else remove.push('DIFFSTUDY_MODEL');
        if (effort) set.DIFFSTUDY_EFFORT = effort;
        else remove.push('DIFFSTUDY_EFFORT');

        try {
            try { getConfig(); } catch { /* The submitted settings can repair an invalid saved provider. */ }
            updateConfigFile(set, remove);
            const overridden = applySavedConfig(set, remove);
            const warning = formatShellOverrides(overridden);
            return c.json({ success: true, data: { ...currentSettings(), ...(warning ? { warning } : {}) } });
        } catch (error) {
            return failure(c, error);
        }
    });

    app.get('/models', async (c) => {
        const provider = str(c.req.query('provider'));
        if (!isLLMProvider(provider)) {
            return c.json({ success: false, error: `Unknown provider: ${provider ?? '(none)'}` }, 400);
        }
        // Asking a subscription CLI runs the operator's own account; nobody else may.
        if (!settingsEditable && isCLIProvider(provider)) {
            return c.json({ success: false, error: 'Subscription CLI models can only be listed when DiffStudy serves on this machine only (a loopback address).', code: 'settings-locked' }, 403);
        }
        return c.json({ success: true, data: await loadModelList(provider, c.req.query('refresh') === '1') });
    });

    app.get('/harnesses', async (c) => c.json(await harnessResponse(false)));

    app.post('/harnesses/refresh', async (c) => c.json(await harnessResponse(true)));

    app.get('/diff', async (c) => {
        const query = c.req.query();
        let target: DiffTarget | undefined;
        try {
            const context = resolveTargetContext(query);
            target = context.target;
            const diffs = await getTargetDiffs(context.git, context.target, 'web');

            if (query.format === 'markdown') {
                return new Response(formatter.toMarkdown(diffs), { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
            }

            const commitSubject = await commitSubjectFor(context);
            return c.json({
                success: true,
                data: {
                    target: context.target,
                    scope: describeTarget(context.target).scope,
                    files: diffs,
                    stats: diffStats(diffs),
                    ...(commitSubject ? { commitSubject } : {}),
                },
            });
        } catch (error) {
            return failure(c, error, { target });
        }
    });

    app.get('/history', async (c) => {
        const parsed = parseInt(c.req.query('limit') || '20', 10);
        const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 200) : 20;
        let repo: string | undefined;

        try {
            repo = resolveAllowedRepoDir(str(c.req.query('repo')));
            const commits = await getGitExtractor(repo).getCommitHistory(limit);
            return c.json({ success: true, data: commits });
        } catch (error) {
            return failure(c, error, { repo });
        }
    });

    app.get('/branches', async (c) => {
        let repo: string | undefined;
        try {
            repo = resolveAllowedRepoDir(str(c.req.query('repo')));
            const git = getGitExtractor(repo);
            const [branches, currentBranch] = await Promise.all([
                git.getBranchesDetailed(),
                git.getCurrentBranch(),
            ]);
            return c.json({ success: true, data: { currentBranch, branches } });
        } catch (error) {
            return failure(c, error, { repo });
        }
    });

    // Switching can stash uncommitted work and fetch from a remote, so the
    // caller must see a preview first and confirm it explicitly.
    app.post('/branches/switch', async (c) => {
        const body = await readBody(c);
        const branch = str(body.branch);
        if (!branch) {
            return c.json({ success: false, error: 'branch is required' }, 400);
        }

        let repo: string | undefined;
        try {
            repo = resolveAllowedRepoDir(str(body.repo));
            const targetRepo = repo;
            const git = getGitExtractor(targetRepo);

            const buildSwitchPreview = async () => {
                const autoStash = body.autoStash !== false;
                const [branches, currentBranch, tree] = await Promise.all([
                    git.getBranchesDetailed(),
                    git.getCurrentBranch(),
                    readWorkingTree(targetRepo),
                ]);
                const entry = branches.find((candidate) => candidate.name === branch || candidate.ref === branch);
                if (!entry) throw new Error(`Branch not found: ${branch}`);

                const { changedFiles } = tree;
                const destination = entry.kind === 'remote' ? entry.localName : entry.name;
                const alreadyThere = destination === currentBranch;
                const willFetch = entry.kind === 'remote' && !alreadyThere;
                const wouldStash = changedFiles > 0 && autoStash && !alreadyThere;
                const steps = [
                    willFetch ? `fetch ${entry.name}` : null,
                    wouldStash ? `stash ${changedFiles} changed file${changedFiles === 1 ? '' : 's'} (restore them later with \`git stash pop\`)` : null,
                ].filter(Boolean);
                const message = alreadyThere
                    ? `Already on ${currentBranch}.`
                    : `Switching to ${destination} will ${steps.length > 0 ? `${steps.join(' and ')}, then ` : ''}check it out.`;
                // What the user agrees to: this branch, from this branch, with exactly
                // these uncommitted changes. Any difference at confirm time voids it.
                const token = createHash('sha256')
                    .update(JSON.stringify([targetRepo, entry.ref, entry.commit, destination, currentBranch, autoStash, tree.fingerprint]))
                    .digest('hex')
                    .slice(0, 32);
                const preview = { branch: destination, currentBranch, wouldStash, changedFiles, willFetch, message, token };
                return { autoStash, currentBranch, alreadyThere, message, token, preview };
            };

            if (body.confirm !== true) {
                const { message, preview } = await buildSwitchPreview();
                return c.json({
                    success: false,
                    error: message,
                    hint: 'Send the same request with confirm: true and expect: preview.token to switch.',
                    code: 'confirm-required',
                    preview,
                }, 409);
            }

            return await withRepoMutationLock(targetRepo, async () => {
                const { autoStash, currentBranch, alreadyThere, message, token, preview } = await buildSwitchPreview();
                if (str(body.expect) !== token) {
                    const changed = str(body.expect)
                        ? 'The branch or your uncommitted changes changed since the preview, so nothing was switched or stashed.'
                        : 'Confirming a switch needs the token from its preview, so nothing was switched or stashed.';
                    return c.json({
                        success: false,
                        error: changed,
                        hint: 'Read the new preview, then confirm again with its token.',
                        code: 'preview-changed',
                        preview,
                    }, 409);
                }

                if (alreadyThere) {
                    return c.json({ success: true, data: {
                        previousBranch: currentBranch, currentBranch, stashCreated: false, stashMessage: null,
                        localizedBranch: null, messages: [message],
                    } });
                }
                const result = await git.switchBranch(branch, { autoStash });
                return c.json({ success: true, data: result });
            });
        } catch (error) {
            return failure(c, error, { repo });
        }
    });

    app.get('/skills', (c) => {
        try {
            const skills = listSkills().map((skill) => {
                const entry = getSkillEntry(skill.id);
                return {
                    ...(entry ? describeSkillEntry(entry) : {}),
                    id: skill.id,
                    description: skill.description,
                    references: skill.references,
                };
            });
            return c.json({ success: true, data: skills, backgroundMode: getSkillsBackgroundMode() });
        } catch (error) {
            return failure(c, error);
        }
    });

    // Local, model-free hints about which skills would help with the selected diff.
    app.get('/skills/suggest', async (c) => {
        const query = c.req.query();
        let target: DiffTarget | undefined;
        try {
            const context = resolveTargetContext(query);
            target = context.target;
            const diffs = await getTargetDiffs(context.git, context.target, 'web');
            const mode = getSkillsBackgroundMode();
            const suggestions = suggestSkills(diffs, mode).map((suggestion) => {
                const entry = getSkillEntry(suggestion.skillId);
                const name = entry?.name ?? suggestion.skillId;
                return {
                    ...suggestion,
                    name,
                    command: formatCliCommand(name, context.target, context.repoArg),
                    briefCommand: formatCliCommand(`brief ${name}`, context.target, context.repoArg),
                };
            });
            return c.json({
                success: true,
                data: {
                    mode,
                    diffHash: diffs.length > 0 ? hashDiffs(diffs) : null,
                    llmAvailable: isLLMAvailable(getConfig()),
                    suggestions,
                },
            });
        } catch (error) {
            return failure(c, error, { target });
        }
    });

    // Results already generated for this diff, so the UI can show them as ready.
    app.get('/skills/cached', async (c) => {
        const query = c.req.query();
        let target: DiffTarget | undefined;
        try {
            const context = resolveTargetContext(query);
            target = context.target;
            const diffs = await getTargetDiffs(context.git, context.target, 'web');
            if (diffs.length === 0) {
                return c.json({ success: true, data: { diffHash: null, results: [] } });
            }
            const diffHash = hashDiffs(diffs);
            const config = getConfig();
            const results = listCachedResults(diffHash, defaultSkillCache, modelCacheIdentity(config))
                .filter((result) => getSkillEntry(result.skillId))
                .map((result) => {
                    const entry = getSkillEntry(result.skillId)!;
                    const prefix = `${artifactScope(context.repoDir, config)}|${result.skillId}|${diffHash}||${result.format}|`;
                    const suffix = `|${createHash('sha256').update(result.html ?? result.content).digest('hex').slice(0, 16)}`;
                    const saved = [...savedArtifacts.entries()]
                        .find(([key, path]) => key.startsWith(prefix) && key.endsWith(suffix) && existsSync(path));
                    return {
                        skillId: result.skillId,
                        label: entry.label,
                        icon: entry.icon,
                        name: entry.name,
                        format: result.format,
                        createdAt: new Date(result.createdAt).toISOString(),
                        ...(saved ? { artifact: artifactInfo(saved[1], result.skillId) } : { content: result.content }),
                        ...(result.html && !saved ? { html: result.html } : {}),
                    };
                });
            return c.json({ success: true, data: { diffHash, results } });
        } catch (error) {
            return failure(c, error, { target });
        }
    });

    app.get('/skills/:id', (c) => {
        const input = c.req.param('id');
        const id = resolveSkill(input)?.id ?? input;
        const reference = c.req.query('reference');

        try {
            if (reference) {
                return c.json({ success: true, data: { skill: id, reference, content: loadSkillReference(id, reference) } });
            }

            const skill = loadSkill(id);
            const entry = getSkillEntry(skill.id);
            return c.json({
                success: true,
                data: {
                    ...(entry ? describeSkillEntry(entry) : {}),
                    id: skill.id,
                    description: skill.description,
                    references: skill.references,
                    body: skill.body,
                },
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown error';
            const status = message.startsWith('Invalid ') ? 400 : message.includes('Unknown skill') || message.includes('not found') ? 404 : 500;
            return c.json({ success: false, error: firstLine(message) }, status);
        }
    });

    // Everything an AI app needs to build a result with its own model. No model call.
    app.post('/brief', async (c) => {
        const body = await readBody(c);
        const skill = str(body.skill);
        if (!skill) {
            return c.json({ success: false, error: 'skill is required', hint: 'Use a skill name such as study, diagram, quiz, security-check, state-check, or check.' }, 400);
        }
        let target: DiffTarget | undefined;
        try {
            const context = resolveTargetContext(body);
            target = context.target;
            const diffs = await getTargetDiffs(context.git, context.target, 'web');
            if (context.target.kind !== 'project' && diffs.length === 0) throw emptyDiffError(context.target, 'web');
            const brief = await buildBrief(context, diffs, {
                skill,
                focus: str(body.focus),
                format: parseFormat(body.format),
                theme: parseTheme(body.theme),
                include: parseInclude(body.include),
            });
            return c.json({ success: true, data: brief });
        } catch (error) {
            return failure(c, error, { target });
        }
    });

    app.post('/explain', async (c) => {
        const body = await readBody(c);
        try {
            const request = await prepareModelRequest(body);
            const focus = str(body.focus);
            if (!request.available) {
                return c.json({ success: true, data: await unavailable(request.config, request.context, request.diffs, { skill: 'explain-diff', focus }) });
            }
            assertRunnable(request);

            const result = await runPromptOnDiffs(createLLM(request.config), request.diffs, {
                id: 'explain',
                label: 'Explanation',
                prompt: (diffs) => createExplainPrompt(diffs) + (focus ? `\n\nFocus on: ${focus}` : ''),
                cache: plainCache,
                focus,
                refresh: body.refresh === true,
            });
            return c.json({
                success: true,
                data: {
                    llmAvailable: true,
                    content: result.content,
                    cached: result.cached,
                    provenance: provenance(request.config, result, result.durationMs),
                    followUps: getFollowUpSkills().map(followUpOf),
                },
            });
        } catch (error) {
            return failure(c, error);
        }
    });

    app.post('/run', async (c) => {
        const body = await readBody(c);
        const skill = str(body.skill);
        if (!skill) {
            return c.json({ success: false, error: 'skill is required', hint: 'Use one of: study, diagram, quiz, security-check, state-check.' }, 400);
        }
        try {
            const entry = requireSkill(skill);
            const request = await prepareModelRequest(body);
            const focus = str(body.focus);
            const format = parseFormat(body.format);
            const theme = parseTheme(body.theme);
            if (!request.available) {
                return c.json({ success: true, data: await unavailable(request.config, request.context, request.diffs, { skill: entry.id, focus, format, theme }) });
            }
            assertRunnable(request);

            const result = await runSkillOnDiffs(createLLM(request.config), entry.id, request.diffs, {
                format: format ?? (entry.output === 'html' ? 'html' : 'markdown'),
                theme,
                scope: describeTarget(request.context.target).scope,
                focus,
                refresh: body.refresh === true,
            });
            return c.json({ success: true, data: await skillPayload(request, result, theme) });
        } catch (error) {
            return failure(c, error);
        }
    });

    // Pre-merge check: code review plus whichever audits the diff calls for, in parallel.
    app.post('/check', async (c) => {
        const body = await readBody(c);
        try {
            const request = await prepareModelRequest(body);
            const include = parseInclude(body.include);
            if (request.context.target.kind === 'project') {
                throw new HttpError(400, 'Check needs a diff, not the whole project.', 'Pick local changes, Staged, a commit, or a branch.', 'project-needs-diff');
            }
            if (!request.available) {
                return c.json({
                    success: true,
                    data: {
                        ...await unavailable(request.config, request.context, request.diffs, { skill: CHECK_BRIEF_ID, include }),
                        plan: planCheck(request.diffs, include),
                    },
                });
            }

            return await checkResponse(c, request, include, body.refresh === true, (_result, payload) => payload);
        } catch (error) {
            return failure(c, error);
        }
    });

    app.post('/review', async (c) => {
        const body = await readBody(c);
        try {
            const request = await prepareModelRequest(body);
            if (request.context.target.kind === 'project') {
                throw new HttpError(400, 'Code review needs a diff, not the whole project.', 'Pick local changes, Staged, a commit, or a branch.', 'project-needs-diff');
            }
            if (!request.available) {
                return c.json({ success: true, data: await unavailable(request.config, request.context, request.diffs, { skill: CHECK_BRIEF_ID }) });
            }

            // Same cache entry as the review inside Check, so either one reuses the other.
            const result = await runPromptOnDiffs(createLLM(request.config), request.diffs, {
                id: REVIEW_ID,
                label: 'Code review',
                prompt: createReviewPrompt,
                suffix: CHECK_VERDICT_INSTRUCTION,
                cache: defaultSkillCache,
                refresh: body.refresh === true,
            });
            return c.json({
                success: true,
                data: {
                    llmAvailable: true,
                    skillId: REVIEW_ID,
                    label: result.label,
                    content: result.content,
                    verdict: extractVerdict(result.content) ?? null,
                    cached: result.cached,
                    provenance: provenance(request.config, result, result.durationMs),
                },
            });
        } catch (error) {
            return failure(c, error);
        }
    });

    app.post('/summary', async (c) => {
        const body = await readBody(c);
        try {
            const request = await prepareModelRequest(body);
            if (!request.available) {
                return c.json({ success: true, data: await unavailable(request.config, request.context, request.diffs, null) });
            }
            assertRunnable(request);

            const result = await runPromptOnDiffs(createLLM(request.config), request.diffs, {
                id: 'summary',
                label: 'Summary',
                prompt: createSummaryPrompt,
                cache: plainCache,
                refresh: body.refresh === true,
            });
            return c.json({
                success: true,
                data: {
                    llmAvailable: true,
                    skillId: 'summary',
                    label: result.label,
                    content: result.content,
                    cached: result.cached,
                    provenance: provenance(request.config, result, result.durationMs),
                },
            });
        } catch (error) {
            return failure(c, error);
        }
    });

    app.post('/ask', async (c) => {
        const body = await readBody(c);
        const question = str(body.question);
        if (!question) {
            return c.json({ success: false, error: 'Question is required', hint: 'Send { "question": "..." }.' }, 400);
        }

        try {
            const explicit = str(body.skill) ? requireSkill(str(body.skill)!) : undefined;
            const routed: QuestionRoute | null = explicit
                ? { kind: 'skill', skillId: explicit.id, entry: explicit, matched: '' }
                : body.route === false ? null : routeQuestion(question);
            const route: RoutePayload | null = !routed
                ? null
                : routed.kind === 'check'
                    ? { kind: 'check', label: routed.label, matched: routed.matched }
                    : { kind: 'skill', skillId: routed.skillId, label: routed.entry.label, matched: explicit ? null : routed.matched };
            const history = sanitizeHistory(body.history);
            const theme = parseTheme(body.theme);

            const request = await prepareModelRequest(body);
            if (!request.available) {
                const brief: BriefRequest = routed?.kind === 'check'
                    ? { skill: CHECK_BRIEF_ID }
                    : { skill: routed?.skillId ?? 'explain-diff', focus: history.length > 0 ? undefined : question };
                return c.json({ success: true, data: await unavailable(request.config, request.context, request.diffs, brief, route) });
            }
            assertRunnable(request);

            if (routed?.kind === 'check') {
                return await checkResponse(c, request, [], body.refresh === true, (result, payload) => ({
                    llmAvailable: true,
                    route,
                    content: formatCheckResult(result),
                    provenance: payload.provenance,
                    ...(payload.artifact ? { artifact: payload.artifact } : {}),
                    check: { plan: payload.plan, verdict: payload.verdict, verdictLevel: payload.verdictLevel, sections: payload.sections },
                }), { route });
            }

            if (routed?.kind === 'skill') {
                const isQuiz = routed.skillId === 'socratic-tutor';
                const continuing = isQuiz && history.length > 0;
                const result = await runSkillOnDiffs(createLLM(request.config), routed.skillId, request.diffs, {
                    format: routed.entry.output === 'html' ? 'html' : 'markdown',
                    theme,
                    scope: describeTarget(request.context.target).scope,
                    focus: continuing ? undefined : question,
                    history: continuing ? history : undefined,
                    message: continuing ? question : undefined,
                    refresh: body.refresh === true,
                });
                const payload = await skillPayload(request, result, theme);
                return c.json({ success: true, data: { ...payload, route } });
            }

            const result = await runPromptOnDiffs(createLLM(request.config), request.diffs, {
                id: 'ask',
                label: 'Answer',
                prompt: (diffs) => createQuestionPrompt(diffs, question),
                cache: plainCache,
                focus: question,
                history,
                refresh: body.refresh === true,
            });
            return c.json({
                success: true,
                data: {
                    llmAvailable: true,
                    route: null,
                    content: result.content,
                    cached: result.cached,
                    provenance: provenance(request.config, result, result.durationMs),
                },
            });
        } catch (error) {
            return failure(c, error);
        }
    });

    app.get('/artifacts', (c) => {
        try {
            const parsed = parseInt(c.req.query('limit') ?? '20', 10);
            const limit = Number.isFinite(parsed) && parsed >= 0 ? parsed : 20;
            const entries = listArtifacts({ limit, skill: str(c.req.query('skill')), project: str(c.req.query('project')) });
            return c.json({ success: true, data: entries.map(serializeArtifact) });
        } catch (error) {
            return failure(c, error);
        }
    });

    app.get('/artifacts/:name/meta', (c) => {
        try {
            const filePath = resolveLibraryFile(c.req.param('name'));
            const entry = listArtifacts({ limit: 0 }).find((candidate) => candidate.path === filePath);
            if (!entry) throw new HttpError(404, `No saved result named '${basename(filePath)}'.`, undefined, 'artifact-not-found');
            return c.json({ success: true, data: { ...serializeArtifact(entry), metadata: readArtifactMetadata(filePath) } });
        } catch (error) {
            return failure(c, error);
        }
    });

    app.get('/artifacts/:name', (c) => {
        try {
            const filePath = resolveLibraryFile(c.req.param('name'));
            const isHtml = extname(filePath).toLowerCase() === '.html';
            // Serve the canonical file that was just checked, not whatever the name points to later.
            return new Response(Bun.file(realpathSync(filePath)), {
                headers: {
                    'Content-Type': isHtml ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
                    'Content-Security-Policy': isHtml ? ARTIFACT_CSP : 'sandbox; default-src \'none\'',
                    'X-Content-Type-Options': 'nosniff',
                    'Cache-Control': 'no-store',
                },
            });
        } catch (error) {
            return failure(c, error);
        }
    });

    // Web UI assets (`/app.js`, `/styles.css`, and anything else under src/web).
    app.get('/*', (c) => {
        const resolved = resolveStaticFile(webDir, c.req.path.replace(/^\/+/, ''));
        if (typeof resolved === 'number') {
            return c.json({ success: false, error: 'Not found' }, resolved);
        }
        const contentType = STATIC_MIME_TYPES[extname(resolved).toLowerCase()];
        if (!contentType) return c.json({ success: false, error: 'Not found' }, 404);
        return new Response(Bun.file(resolved), { headers: { 'Content-Type': contentType } });
    });

    return app;
}

/** Hash the staged patch, unstaged patch and untracked contents independently. */
async function readWorkingTree(repoDir: string): Promise<{ changedFiles: number; fingerprint: string }> {
    const run = async (cwd: string, args: string[], consume: (stream: ReadableStream<Uint8Array>) => Promise<void>) => {
        const proc = Bun.spawn(['git', '--no-optional-locks', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
        const [, stderr, exitCode] = await Promise.all([consume(proc.stdout), new Response(proc.stderr).text(), proc.exited]);
        if (exitCode !== 0) throw new Error(firstLine(stderr) || 'Could not inspect the working tree');
    };
    const read = async (cwd: string, args: string[]) => {
        let output = '';
        await run(cwd, args, async (stream) => { output = await new Response(stream).text(); });
        return output;
    };
    const root = await fs.realpath((await read(repoDir, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, ''));
    // Paths stay raw bytes: Git can report names that are not valid UTF-8, and decoding them would
    // open the wrong file or make distinct names hash the same.
    let status = Buffer.alloc(0);
    await run(root, ['status', '--porcelain', '-z', '--untracked-files=all'], async (stream) => {
        status = Buffer.from(await new Response(stream).arrayBuffer());
    });
    const records: Buffer[] = [];
    for (let start = 0, end = status.indexOf(0); end !== -1; start = end + 1, end = status.indexOf(0, start)) {
        records.push(status.subarray(start, end));
    }
    const fingerprints = [createHash('sha256').update(status).digest('hex')];
    let changedFiles = 0;

    if (status.length) {
        const diff = ['diff', '--binary', '--no-ext-diff', '--no-textconv'];
        for (const args of [[...diff, '--cached'], diff]) {
            const digest = createHash('sha256');
            await run(root, args, async (stream) => { for await (const chunk of stream) digest.update(chunk); });
            fingerprints.push(digest.digest('hex'));
        }
    }

    const rootBytes = Buffer.from(root);
    const rootPrefix = Buffer.from(root.endsWith(sep) ? root : root + sep);
    for (let i = 0; i < records.length; i += 1) {
        const record = records[i];
        changedFiles += 1;
        const mode = record.subarray(0, 2).toString('latin1');
        if (/[RC]/.test(mode)) i += 1;
        if (mode !== '??') continue;

        const relative = record.subarray(3);
        const file = Buffer.concat([rootPrefix, relative]);
        const slash = relative.lastIndexOf(0x2f);
        const parent = await fs.realpath(slash < 0 ? rootBytes : Buffer.concat([rootPrefix, relative.subarray(0, slash)]), { encoding: 'buffer' });
        if (!parent.equals(rootBytes) && !(parent.length > rootPrefix.length && parent.subarray(0, rootPrefix.length).equals(rootPrefix))) {
            throw new Error('An untracked path moved outside the working tree while reading it.');
        }
        const stat = await fs.lstat(file);
        if (stat.isSymbolicLink()) {
            fingerprints.push(`link\0${(await fs.readlink(file, { encoding: 'buffer' })).toString('hex')}`);
        } else if (stat.isFile()) {
            const handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
            try {
                if (!(await handle.stat()).isFile()) throw new Error('An untracked file changed while reading the working tree.');
                const digest = createHash('sha256');
                for await (const chunk of handle.createReadStream({ autoClose: false })) digest.update(chunk);
                fingerprints.push(digest.digest('hex'));
            } finally {
                await handle.close();
            }
        }
    }
    return { changedFiles, fingerprint: createHash('sha256').update(JSON.stringify(fingerprints)).digest('hex') };
}

export async function startAPIServer(port: number = DEFAULT_WEB_PORT, options: APIServerOptions = {}) {
    const hostname = resolveBindHost(options.hostname);
    assertHarnessNotExposed(hostname, options.config ?? loadConfig);
    const app = createAPIApp(options);
    // Warm the harness cache so the web UI's provider panel opens instantly.
    if (!options.harnesses) void defaultHarnessSource(false).catch(() => undefined);

    let server;
    let currentPort = port;
    const maxRetries = 10;

    for (let i = 0; i < maxRetries; i++) {
        try {
            server = Bun.serve({
                port: currentPort,
                hostname,
                fetch: app.fetch,
            });
            break;
        } catch (error) {
            const err = error as { code?: string; message?: string };
            if (err.code === 'EADDRINUSE' || err.message?.includes('Address already in use')) {
                console.log(`Port ${currentPort} is in use, trying ${currentPort + 1}...`);
                currentPort++;
            } else {
                throw error;
            }
        }
    }

    if (!server) {
        throw new Error(`Could not find an open port after ${maxRetries} attempts.`);
    }

    console.log(`\n🔍 DiffStudy Web UI running at http://${hostname}:${currentPort}`);
    console.log(`   API available at http://${hostname}:${currentPort}/status\n`);

    return { port: currentPort, hostname };
}

if (import.meta.main) {
    startAPIServer(parsePort(process.env.PORT, DEFAULT_WEB_PORT)).catch(console.error);
}
