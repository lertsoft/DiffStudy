import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { getCLIAuthCommand, getDiffStudyHome, type SpawnLike } from '../config';
import { findOnHarnessPath, harnessProcessEnv, harnessWorkdir } from './path';
import { piDefaultProviderSelector } from './pi';
import {
    compareVersions,
    parseAgyUsage,
    parseClaudeAuth,
    parseCodexLogin,
    parseCursorStatus,
    parsePiAuth,
    parseVersion,
    type AuthProbe,
    type CommandOutput,
    type HarnessAuthMethod,
} from './probes';

export const HARNESS_IDS = ['claude-code', 'codex', 'cursor-cli', 'antigravity', 'pi'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export function isHarnessId(value: unknown): value is HarnessId {
    return typeof value === 'string' && (HARNESS_IDS as readonly string[]).includes(value);
}

/** What DiffStudy knows about one installed (or missing) harness. */
export interface HarnessSnapshot {
    id: HarnessId;
    displayName: string;
    /** The command DiffStudy runs, e.g. `claude`. */
    command: string;
    /** Absolute path that was found, or null when not installed. */
    binaryPath: string | null;
    installed: boolean;
    version: string | null;
    /** ready: usable now. warning: usable, but something to fix. error: not usable. */
    status: 'ready' | 'warning' | 'error';
    auth: {
        status: 'authenticated' | 'unauthenticated' | 'unknown';
        method?: HarnessAuthMethod;
        label?: string;
    };
    compatibility: 'supported' | 'outdated' | 'unknown';
    blockedReason?: string;
    /** One sentence for the user: what is wrong and the command that fixes it. */
    message?: string;
    checkedAt: string;
}

interface HarnessDefinition {
    id: HarnessId;
    displayName: string;
    command: string;
    /** Suffix for `DIFFSTUDY_<NAME>_PATH` and `DIFFSTUDY_<NAME>_PROBE_TIMEOUT_MS`. */
    envName: string;
    installUrl: string;
    /** Oldest version DiffStudy's flags are verified on; older ones get a warning. */
    knownGood: string;
    /** Arguments of the auth check, or why it cannot run. */
    authArgs: (env: NodeJS.ProcessEnv) => string[] | { unavailable: string };
    parseAuth: (output: CommandOutput, env: NodeJS.ProcessEnv) => AuthProbe;
}

const DEFINITIONS: Record<HarnessId, HarnessDefinition> = {
    'claude-code': {
        id: 'claude-code',
        displayName: 'Claude Code',
        command: 'claude',
        envName: 'CLAUDE',
        installUrl: 'https://code.claude.com/docs/en/setup',
        knownGood: '2.1.0',
        authArgs: () => ['auth', 'status', '--json'],
        parseAuth: parseClaudeAuth,
    },
    codex: {
        id: 'codex',
        displayName: 'Codex',
        command: 'codex',
        envName: 'CODEX',
        installUrl: 'https://developers.openai.com/codex/cli',
        knownGood: '0.172.0',
        authArgs: () => ['login', 'status'],
        parseAuth: parseCodexLogin,
    },
    'cursor-cli': {
        id: 'cursor-cli',
        displayName: 'Cursor',
        command: 'agent',
        envName: 'CURSOR',
        installUrl: 'https://cursor.com/docs/cli/overview',
        knownGood: '2026.11.0',
        authArgs: () => ['status', '--format', 'json'],
        parseAuth: parseCursorStatus,
    },
    antigravity: {
        id: 'antigravity',
        displayName: 'Antigravity',
        command: 'agy',
        envName: 'ANTIGRAVITY',
        installUrl: 'https://antigravity.google',
        knownGood: '1.5.0',
        authArgs: () => ['usage'],
        parseAuth: parseAgyUsage,
    },
    pi: {
        id: 'pi',
        displayName: 'Pi',
        command: 'pi',
        envName: 'PI',
        installUrl: 'https://pi.dev',
        knownGood: '1.7.0',
        authArgs: (env) => {
            const model = env.DIFFSTUDY_LLM_PROVIDER === 'pi' ? env.DIFFSTUDY_MODEL : undefined;
            const selector = model && model !== 'pi' ? ['--model', model] : piDefaultProviderSelector(env);
            return selector
                ? ['auth', 'check', ...selector, '--json', '--no-refresh']
                : { unavailable: 'pi has no default model, so its account cannot be checked. Pick one in pi with /model.' };
        },
        parseAuth: parsePiAuth,
    },
};

export function getHarnessDefinition(id: HarnessId): Readonly<HarnessDefinition> {
    return DEFINITIONS[id];
}

export const VERSION_PROBE_TIMEOUT_MS = 4_000;
export const AUTH_PROBE_TIMEOUT_MS = 10_000;
const PROBE_FORCE_KILL_MS = 1_000;
const MAX_PROBE_OUTPUT = 1024 * 1024;

export interface HarnessProbeDeps {
    spawner?: SpawnLike;
    env?: NodeJS.ProcessEnv;
    /** Absolute path of a command, or null. Defaults to the repaired harness PATH. */
    find?: (command: string) => string | null;
    realpath?: (file: string) => string;
    now?: () => Date;
    /** Replace the default step timeouts outright (tests). */
    timeoutsMs?: { version?: number; auth?: number };
}

/** Timeout for one probe step; `DIFFSTUDY_<NAME>_PROBE_TIMEOUT_MS` can only extend it. */
function probeTimeout(def: HarnessDefinition, fallback: number, env: NodeJS.ProcessEnv, exact?: number): number {
    if (exact !== undefined) return exact;
    const override = Number(env[`DIFFSTUDY_${def.envName}_PROBE_TIMEOUT_MS`]);
    return Number.isInteger(override) && override > fallback && override <= 2_147_483_647 ? override : fallback;
}

/**
 * Run one probe command in the harness scratch directory. Never rejects: a
 * missing binary, a timeout, and oversized output are all reported in the result.
 */
export function runProbeCommand(binary: string, args: string[], timeoutMs: number, deps: HarnessProbeDeps = {}): Promise<CommandOutput> {
    const env = deps.env ?? process.env;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (output: CommandOutput) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(output);
        };

        let stdout = '';
        let stderr = '';
        const append = (current: string, data: Buffer | string) =>
            current.length >= MAX_PROBE_OUTPUT ? current : (current + data.toString()).slice(0, MAX_PROBE_OUTPUT);

        let proc: ReturnType<SpawnLike>;
        try {
            proc = (deps.spawner ?? (spawn as unknown as SpawnLike))(binary, args, {
                stdio: ['pipe', 'pipe', 'pipe'],
                cwd: harnessWorkdir(),
                // A mise shim for a missing tool would otherwise start a download on every probe.
                env: { ...harnessProcessEnv(env), MISE_OFFLINE: '1' },
            });
        } catch {
            resolve({ code: null, stdout: '', stderr: '', timedOut: false, notFound: true });
            return;
        }

        const timer = setTimeout(() => {
            proc.kill?.('SIGTERM');
            setTimeout(() => proc.kill?.('SIGKILL'), PROBE_FORCE_KILL_MS).unref?.();
            finish({ code: null, stdout, stderr, timedOut: true });
        }, timeoutMs);

        proc.stdout.on('data', (data) => { stdout = append(stdout, data); });
        proc.stderr.on('data', (data) => { stderr = append(stderr, data); });
        proc.on('close', (code: unknown) => finish({ code: typeof code === 'number' ? code : null, stdout, stderr, timedOut: false }));
        proc.on('error', (error: unknown) => {
            const notFound = (error as NodeJS.ErrnoException)?.code === 'ENOENT';
            finish({ code: null, stdout, stderr: stderr || String((error as Error)?.message ?? error), timedOut: false, notFound });
        });
        proc.stdin.end();
    });
}

function defaultRealpath(file: string): string {
    try {
        return fs.realpathSync(file);
    } catch {
        return file;
    }
}

/**
 * Where the Cursor CLI is. `agent` is a generic name, so it only counts as
 * Cursor's when it resolves into a `cursor-agent` install; otherwise the
 * `cursor-agent` binary is used, and an unverified `agent` is checked later
 * from the shape of its status output.
 */
function resolveCursorBinary(env: NodeJS.ProcessEnv, find: (command: string) => string | null, realpath: (file: string) => string): { binary: string | null; verified: boolean } {
    const override = env.DIFFSTUDY_CURSOR_PATH?.trim();
    if (override) return { binary: find(override), verified: true };
    const agent = find('agent');
    if (agent && realpath(agent).includes('cursor-agent')) return { binary: agent, verified: true };
    const cursorAgent = find('cursor-agent');
    if (cursorAgent) return { binary: cursorAgent, verified: true };
    return { binary: agent, verified: false };
}

/**
 * The command DiffStudy should run for a harness: `DIFFSTUDY_<NAME>_PATH` when
 * set, otherwise the usual name (for Cursor, whichever of `agent` and
 * `cursor-agent` is the real Cursor CLI). Names resolve on the repaired PATH.
 */
export function harnessCommand(id: HarnessId, env: NodeJS.ProcessEnv = process.env): string {
    const def = DEFINITIONS[id];
    const override = env[`DIFFSTUDY_${def.envName}_PATH`]?.trim();
    if (override) return override;
    if (id === 'cursor-cli') {
        const agent = findOnHarnessPath('agent', env);
        if (agent && defaultRealpath(agent).includes('cursor-agent')) return 'agent';
        if (findOnHarnessPath('cursor-agent', env)) return 'cursor-agent';
    }
    return def.command;
}

function firstLine(text: string): string {
    return text.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
}

/** Check one harness: find it, read its version, then ask it whether it is signed in. */
export async function probeHarness(id: HarnessId, deps: HarnessProbeDeps = {}): Promise<HarnessSnapshot> {
    const def = DEFINITIONS[id];
    const env = deps.env ?? process.env;
    const find = deps.find ?? ((command: string) => findOnHarnessPath(command, env));
    const realpath = deps.realpath ?? defaultRealpath;
    const login = getCLIAuthCommand(id)?.join(' ') ?? def.command;
    const base: HarnessSnapshot = {
        id,
        displayName: def.displayName,
        command: def.command,
        binaryPath: null,
        installed: false,
        version: null,
        status: 'error',
        auth: { status: 'unknown' },
        compatibility: 'unknown',
        checkedAt: (deps.now ?? (() => new Date()))().toISOString(),
    };

    const override = env[`DIFFSTUDY_${def.envName}_PATH`]?.trim();
    let binary: string | null;
    let verified = true;
    if (id === 'cursor-cli') {
        ({ binary, verified } = resolveCursorBinary(env, find, realpath));
    } else {
        binary = find(override || def.command);
    }

    const notInstalled = (): HarnessSnapshot => ({
        ...base,
        message: override
            ? `DIFFSTUDY_${def.envName}_PATH is set to ${override}, which is not an executable.`
            : `\`${def.command}\` was not found on PATH. Install ${def.displayName}: ${def.installUrl}`,
    });
    if (!binary) return notInstalled();

    const located = { ...base, binaryPath: binary, command: id === 'cursor-cli' ? path.basename(binary) : def.command };
    const version = await runProbeCommand(binary, ['--version'], probeTimeout(def, VERSION_PROBE_TIMEOUT_MS, env, deps.timeoutsMs?.version), deps);
    if (version.notFound) return notInstalled();
    if (version.timedOut) {
        return { ...located, installed: true, message: `\`${located.command}\` is installed but timed out while running \`--version\`.` };
    }
    if (version.code !== 0) {
        const detail = firstLine(version.stderr || version.stdout);
        return { ...located, installed: true, message: `\`${located.command}\` is installed but failed to run${detail ? `: ${detail}` : '.'}` };
    }

    const parsedVersion = parseVersion(`${version.stdout}\n${version.stderr}`);
    const compatibility = parsedVersion ? (compareVersions(parsedVersion, def.knownGood) >= 0 ? 'supported' : 'outdated') : 'unknown';
    const installed: HarnessSnapshot = { ...located, installed: true, version: parsedVersion, compatibility };

    const authArgs = def.authArgs(env);
    let auth: AuthProbe;
    if (Array.isArray(authArgs)) {
        const output = await runProbeCommand(binary, authArgs, probeTimeout(def, AUTH_PROBE_TIMEOUT_MS, env, deps.timeoutsMs?.auth), deps);
        if (id === 'cursor-cli' && !verified) {
            const cursor = parseCursorStatus(output, env);
            if (!cursor.isCursor) {
                return { ...base, message: `The \`agent\` command on PATH (${binary}) is not the Cursor CLI. Install Cursor's CLI: ${def.installUrl}` };
            }
        }
        auth = output.timedOut
            ? { status: 'unknown', message: `Timed out checking whether ${def.displayName} is signed in.` }
            : def.parseAuth(output, env);
    } else {
        auth = { status: 'unknown', message: authArgs.unavailable };
    }

    const snapshot: HarnessSnapshot = {
        ...installed,
        auth: { status: auth.status, ...(auth.method ? { method: auth.method } : {}), ...(auth.label ? { label: auth.label } : {}) },
        ...(auth.blockedReason ? { blockedReason: auth.blockedReason } : {}),
    };

    if (auth.blockedReason) return { ...snapshot, status: 'error', message: auth.blockedReason };
    if (auth.status === 'unauthenticated') {
        const reason = auth.message ? `${auth.message} ` : '';
        return { ...snapshot, status: 'error', message: `${reason}Signed out: run \`${login}\` to sign in.` };
    }
    if (compatibility === 'outdated') {
        return { ...snapshot, status: 'warning', message: `Update ${def.displayName}: ${parsedVersion} found; DiffStudy is tested with ${def.knownGood} or newer.` };
    }
    if (auth.status === 'unknown') {
        return { ...snapshot, status: 'warning', message: auth.message ?? `Could not check whether ${def.displayName} is signed in.` };
    }
    if (auth.warning) return { ...snapshot, status: 'warning', message: auth.warning };
    return { ...snapshot, status: 'ready' };
}

/** Probe every harness in parallel; total time is about the slowest one. */
export function probeAllHarnesses(deps: HarnessProbeDeps = {}, ids: readonly HarnessId[] = HARNESS_IDS): Promise<HarnessSnapshot[]> {
    return Promise.all(ids.map((id) => probeHarness(id, deps)));
}

export function isHarnessUsable(snapshot: HarnessSnapshot): boolean {
    return snapshot.status !== 'error';
}

// ---------------------------------------------------------------------------
// Cache

const READY_FRESH_MS = 10 * 60_000;
const OTHER_FRESH_MS = 60_000;

export function harnessCacheFile(): string {
    return path.join(getDiffStudyHome(), 'cache', 'harnesses.json');
}

export function isSnapshotFresh(snapshot: HarnessSnapshot, now: Date = new Date()): boolean {
    const age = now.getTime() - Date.parse(snapshot.checkedAt);
    return Number.isFinite(age) && age >= 0 && age < (snapshot.status === 'ready' ? READY_FRESH_MS : OTHER_FRESH_MS);
}

type SnapshotMap = Partial<Record<HarnessId, HarnessSnapshot>>;

export function readHarnessCache(file: string = harnessCacheFile()): SnapshotMap {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { version?: number; snapshots?: unknown };
        if (parsed.version !== 1 || !Array.isArray(parsed.snapshots)) return {};
        const map: SnapshotMap = {};
        for (const entry of parsed.snapshots as HarnessSnapshot[]) {
            if (entry && isHarnessId(entry.id) && typeof entry.checkedAt === 'string') map[entry.id] = entry;
        }
        return map;
    } catch {
        return {};
    }
}

/** Write snapshots atomically. Snapshots never contain account details, only sign-in state. */
export function writeHarnessCache(map: SnapshotMap, file: string = harnessCacheFile()): void {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const snapshots = HARNESS_IDS.map((id) => map[id]).filter(Boolean);
        const temp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, `${JSON.stringify({ version: 1, snapshots }, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(temp, file);
    } catch {
        // The cache only saves time; a read-only home must not break DiffStudy.
    }
}

export function invalidateHarness(id: HarnessId, file: string = harnessCacheFile()): void {
    const map = readHarnessCache(file);
    if (!map[id]) return;
    delete map[id];
    writeHarnessCache(map, file);
}

export interface GetHarnessSnapshotsOptions {
    /** Probe everything now, ignoring the cache. */
    refresh?: boolean;
    /**
     * Return stale cached snapshots at once and refresh them in the background
     * (for long-running servers). Harnesses with no cached snapshot are probed now.
     */
    staleWhileRevalidate?: boolean;
    ids?: readonly HarnessId[];
    deps?: HarnessProbeDeps;
    cacheFile?: string;
}

const backgroundRefreshes = new Map<string, Promise<void>>();

/** Snapshots for every harness, from the cache when fresh, otherwise probed and cached. */
export async function getHarnessSnapshots(options: GetHarnessSnapshotsOptions = {}): Promise<HarnessSnapshot[]> {
    const ids = options.ids ?? HARNESS_IDS;
    const file = options.cacheFile ?? harnessCacheFile();
    const cached = options.refresh ? {} : readHarnessCache(file);
    const now = options.deps?.now?.() ?? new Date();

    const stale = ids.filter((id) => !cached[id] || !isSnapshotFresh(cached[id], now));
    const probeNow = options.staleWhileRevalidate ? stale.filter((id) => !cached[id]) : stale;
    const revalidate = options.staleWhileRevalidate ? stale.filter((id) => cached[id]) : [];

    const map: SnapshotMap = { ...cached };
    if (probeNow.length > 0) {
        for (const snapshot of await probeAllHarnesses(options.deps, probeNow)) map[snapshot.id] = snapshot;
        writeHarnessCache({ ...readHarnessCache(file), ...pick(map, probeNow) }, file);
    }

    if (revalidate.length > 0 && !backgroundRefreshes.has(file)) {
        const refresh = probeAllHarnesses(options.deps, revalidate)
            .then((snapshots) => {
                const latest = readHarnessCache(file);
                for (const snapshot of snapshots) latest[snapshot.id] = snapshot;
                writeHarnessCache(latest, file);
            })
            .catch(() => undefined)
            .finally(() => backgroundRefreshes.delete(file));
        backgroundRefreshes.set(file, refresh);
    }

    return ids.map((id) => map[id]!).filter(Boolean);
}

function pick(map: SnapshotMap, ids: readonly HarnessId[]): SnapshotMap {
    const result: SnapshotMap = {};
    for (const id of ids) if (map[id]) result[id] = map[id];
    return result;
}

// ---------------------------------------------------------------------------
// Messages

/** "signed in with ChatGPT", "signed out", ... for one snapshot. */
export function describeAuth(snapshot: HarnessSnapshot): string {
    if (!snapshot.installed) return 'not installed';
    if (snapshot.blockedReason) return 'blocked';
    switch (snapshot.auth.status) {
        case 'authenticated':
            return snapshot.auth.label ? `signed in (${snapshot.auth.label})` : 'signed in';
        case 'unauthenticated':
            return 'signed out';
        default:
            return 'sign-in unknown';
    }
}

/**
 * One line naming the harnesses found, for when no provider is configured, e.g.
 * "Found Codex (signed in with ChatGPT) and Claude Code (signed out). Run `diffstudy config` to use one."
 * Never selects one: choosing a subscription stays the user's decision.
 */
export async function describeFoundHarnesses(options: GetHarnessSnapshotsOptions = {}): Promise<string | null> {
    const found = (await getHarnessSnapshots(options)).filter((snapshot) => snapshot.installed);
    if (found.length === 0) return null;
    const phrase = (snapshot: HarnessSnapshot) =>
        snapshot.auth.status === 'authenticated' && !snapshot.blockedReason && snapshot.auth.label
            ? `signed in with ${snapshot.auth.label}`
            : describeAuth(snapshot);
    const parts = found.map((snapshot) => `${snapshot.displayName} (${phrase(snapshot)})`);
    const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
    return `Found ${list}. Run \`diffstudy config\` to use one.`;
}

const OLD_FLAG_ERROR = /unknown (?:option|argument|flag)|unrecognized (?:option|argument)|unexpected argument|invalid option/i;

/**
 * Explain a failed harness run: re-check the harness (refreshing its cached
 * snapshot) and return what is wrong, or '' when the check finds nothing.
 * `skipSignIn` avoids repeating a login hint the caller already printed.
 */
export async function diagnoseHarnessFailure(
    id: HarnessId,
    errorOutput: string,
    options: { deps?: HarnessProbeDeps; cacheFile?: string; skipSignIn?: boolean } = {},
): Promise<string> {
    const file = options.cacheFile ?? harnessCacheFile();
    invalidateHarness(id, file);
    const snapshot = await probeHarness(id, options.deps);
    writeHarnessCache({ ...readHarnessCache(file), [id]: snapshot }, file);

    const lines: string[] = [];
    if (OLD_FLAG_ERROR.test(errorOutput)) {
        lines.push(`${snapshot.displayName} may be too old for the flags DiffStudy uses (${snapshot.version ?? 'unknown version'} found). Update it and try again.`);
    }
    const signInHint = snapshot.installed && snapshot.auth.status === 'unauthenticated' && !snapshot.blockedReason;
    if (snapshot.status !== 'ready' && snapshot.message && !(signInHint && options.skipSignIn)) {
        lines.push(snapshot.message);
    }
    return lines.join('\n');
}
