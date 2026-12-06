import { describe, test, expect, mock } from 'bun:test';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getDiffStudyHome, updateConfigFile, getConfigFilePath, type SpawnLike } from '@diffstudy/shared/config';
import { fallbackCliDirs, harnessPath, mergePathValues } from '@diffstudy/shared/harness/path';
import {
    compareVersions,
    parseAgyUsage,
    parseClaudeAuth,
    parseCodexLogin,
    parseCursorStatus,
    parsePiAuth,
    parseVersion,
    type CommandOutput,
} from '@diffstudy/shared/harness/probes';
import {
    describeFoundHarnesses,
    diagnoseHarnessFailure,
    getHarnessSnapshots,
    isSnapshotFresh,
    probeHarness,
    readHarnessCache,
    writeHarnessCache,
    type HarnessId,
    type HarnessProbeDeps,
    type HarnessSnapshot,
} from '@diffstudy/shared/harness/registry';
import { createAPIApp } from '../src/api/server';

const out = (stdout: string, code: number | null = 0, stderr = ''): CommandOutput => ({ code, stdout, stderr, timedOut: false });

// Recorded on a developer machine; personal fields replaced.
const CLAUDE_SIGNED_OUT = JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty', configDirectory: '/home/u/.claude' });
const CLAUDE_API_KEY = JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' });
const CLAUDE_SUBSCRIPTION = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' });
const CURSOR_SIGNED_IN = JSON.stringify({
    status: 'authenticated',
    isAuthenticated: true,
    hasAccessToken: true,
    userInfo: { email: 'person@example.com', userId: 1, firstName: 'A', lastName: 'B', teamId: 2, teamName: 'Team' },
});

describe('harness output parsers', () => {
    test('reads versions from each CLI', () => {
        expect(parseVersion('2.1.332 (Claude Code)')).toBe('2.1.332');
        expect(parseVersion('codex-cli 0.172.0')).toBe('0.172.0');
        expect(parseVersion('2026.11.22-e9042b2')).toBe('2026.11.22');
        expect(parseVersion('1.5.23')).toBe('1.5.23');
        expect(parseVersion('v1.7.0')).toBe('1.7.0');
        expect(parseVersion('no version here')).toBeNull();
    });

    test('compares versions numerically', () => {
        expect(compareVersions('2.1.332', '2.1.0')).toBeGreaterThan(0);
        expect(compareVersions('0.99.0', '0.172.0')).toBeLessThan(0);
        expect(compareVersions('2026.11.22', '2026.11.0')).toBeGreaterThan(0);
        expect(compareVersions('1.7.0', '1.7.0')).toBe(0);
    });

    test('claude auth status', () => {
        expect(parseClaudeAuth(out(CLAUDE_SIGNED_OUT, 1)).status).toBe('unauthenticated');
        expect(parseClaudeAuth(out(CLAUDE_SUBSCRIPTION))).toMatchObject({ status: 'authenticated', method: 'subscription' });
        const apiKey = parseClaudeAuth(out(CLAUDE_API_KEY));
        expect(apiKey).toMatchObject({ status: 'authenticated', method: 'api_key' });
        expect(apiKey.warning).toContain('ANTHROPIC_API_KEY');
        expect(parseClaudeAuth(out(JSON.stringify({ loggedIn: true, apiProvider: 'bedrock' }))).method).toBe('custom_endpoint');
        expect(parseClaudeAuth(out('garbage')).status).toBe('unknown');
    });

    test('codex login status', () => {
        expect(parseCodexLogin(out('Logged in using ChatGPT\n'))).toMatchObject({ status: 'authenticated', method: 'subscription', label: 'ChatGPT' });
        expect(parseCodexLogin(out('Logged in using an API key - sk-***\n'))).toMatchObject({ method: 'api_key' });
        expect(parseCodexLogin(out('Not logged in\n', 1)).status).toBe('unauthenticated');
    });

    test('cursor status keeps no account details and recognizes other agents', () => {
        const signedIn = parseCursorStatus(out(CURSOR_SIGNED_IN), {});
        expect(signedIn).toMatchObject({ isCursor: true, status: 'authenticated', method: 'subscription' });
        expect(JSON.stringify(signedIn)).not.toContain('person@example.com');
        expect(parseCursorStatus(out(JSON.stringify({ isAuthenticated: false })), {}).status).toBe('unauthenticated');
        expect(parseCursorStatus(out(CURSOR_SIGNED_IN), { CURSOR_API_KEY: 'k' }).method).toBe('api_key');
        expect(parseCursorStatus(out('some other agent v1'), {}).isCursor).toBe(false);
    });

    test('agy usage', () => {
        expect(parseAgyUsage(out('', 1, 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.')).status).toBe('unauthenticated');
        expect(parseAgyUsage(out('Quota: 40% used'))).toMatchObject({ status: 'authenticated', method: 'subscription' });
        expect(parseAgyUsage(out('', 2, 'boom')).status).toBe('unknown');
    });

    test('pi auth check, including the terms check', () => {
        expect(parsePiAuth(out('{"status":"ready","provider":"ai-gw-logical","authType":"api_key"}'), {}))
            .toMatchObject({ status: 'authenticated', method: 'api_key', label: 'ai-gw-logical API key' });
        expect(parsePiAuth(out('{"status":"not_ready","provider":"openai","reason":"credentials_not_configured"}', 1), {}).status).toBe('unauthenticated');
        expect(parsePiAuth(out('{"status":"ready","provider":"anthropic","authType":"oauth"}'), {}).blockedReason).toContain('Claude subscription');
    });
});

type Reply = { code?: number; stdout?: string; stderr?: string; hang?: boolean };

/** A spawner that answers `<binary> <args>` from a table; unknown commands exit 127. */
function fakeSpawner(replies: Record<string, Reply>) {
    return mock((command: string, args: string[]) => {
        const proc: any = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.stdin = { write: mock(), end: mock() };
        proc.kill = mock();
        const reply = replies[`${path.basename(command)} ${args.join(' ')}`] ?? { code: 127, stderr: 'not found' };
        if (!reply.hang) {
            setTimeout(() => {
                if (reply.stdout) proc.stdout.emit('data', Buffer.from(reply.stdout));
                if (reply.stderr) proc.stderr.emit('data', Buffer.from(reply.stderr));
                proc.emit('close', reply.code ?? 0);
            }, 1);
        }
        return proc;
    });
}

function deps(replies: Record<string, Reply>, installed: Record<string, string> = {}, extra: Partial<HarnessProbeDeps> = {}): HarnessProbeDeps {
    return {
        spawner: fakeSpawner(replies),
        env: {},
        find: (command) => installed[command] ?? null,
        realpath: (file) => file,
        timeoutsMs: { version: 50, auth: 50 },
        ...extra,
    };
}

describe('probeHarness', () => {
    test('reports a missing binary with where to install it', async () => {
        const snapshot = await probeHarness('claude-code', deps({}));
        expect(snapshot).toMatchObject({ installed: false, status: 'error', binaryPath: null });
        expect(snapshot.message).toContain('code.claude.com');
    });

    test('a binary that exists but fails or hangs is installed, with an error', async () => {
        const failing = await probeHarness('codex', deps({ 'codex --version': { code: 1, stderr: 'segfault\nmore' } }, { codex: '/bin/codex' }));
        expect(failing).toMatchObject({ installed: true, status: 'error' });
        expect(failing.message).toContain('segfault');

        const hanging = await probeHarness('codex', deps({ 'codex --version': { hang: true } }, { codex: '/bin/codex' }));
        expect(hanging).toMatchObject({ installed: true, status: 'error' });
        expect(hanging.message).toContain('timed out');
    });

    test('signed out is an error that names the login command', async () => {
        const snapshot = await probeHarness('claude-code', deps({
            'claude --version': { stdout: '2.1.332 (Claude Code)' },
            'claude auth status --json': { code: 1, stdout: CLAUDE_SIGNED_OUT },
        }, { claude: '/bin/claude' }));
        expect(snapshot).toMatchObject({ installed: true, version: '2.1.332', status: 'error', auth: { status: 'unauthenticated' } });
        expect(snapshot.message).toContain('claude auth login');
    });

    test('ready when installed, recent, and signed in', async () => {
        const snapshot = await probeHarness('codex', deps({
            'codex --version': { stdout: 'codex-cli 0.172.0' },
            'codex login status': { stdout: 'Logged in using ChatGPT' },
        }, { codex: '/bin/codex' }));
        expect(snapshot).toMatchObject({ status: 'ready', compatibility: 'supported', auth: { status: 'authenticated', label: 'ChatGPT' } });
        expect(snapshot.message).toBeUndefined();
    });

    test('an old version is a warning, not a block', async () => {
        const snapshot = await probeHarness('codex', deps({
            'codex --version': { stdout: 'codex-cli 0.90.0' },
            'codex login status': { stdout: 'Logged in using ChatGPT' },
        }, { codex: '/bin/codex' }));
        expect(snapshot).toMatchObject({ status: 'warning', compatibility: 'outdated' });
        expect(snapshot.message).toContain('0.172.0');
    });

    test('an auth check that times out leaves sign-in unknown', async () => {
        const snapshot = await probeHarness('antigravity', deps({
            'agy --version': { stdout: '1.5.23' },
            'agy usage': { hang: true },
        }, { agy: '/bin/agy' }));
        expect(snapshot).toMatchObject({ installed: true, status: 'warning', auth: { status: 'unknown' } });
    });

    test('pi on a Claude subscription login is blocked', async () => {
        const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-'));
        fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'anthropic' }));
        const snapshot = await probeHarness('pi', deps({
            'pi --version': { stdout: '1.7.0' },
            'pi auth check --provider anthropic --json --no-refresh': { stdout: '{"status":"ready","provider":"anthropic","authType":"oauth"}' },
        }, { pi: '/bin/pi' }, { env: { PI_CODING_AGENT_DIR: agentDir } }));
        expect(snapshot.status).toBe('error');
        expect(snapshot.blockedReason).toContain('Claude subscription');
        fs.rmSync(agentDir, { recursive: true, force: true });
    });

    test('pi with no default model reports sign-in as unknown', async () => {
        const snapshot = await probeHarness('pi', deps({ 'pi --version': { stdout: '1.7.0' } }, { pi: '/bin/pi' }, { env: { PI_CODING_AGENT_DIR: '/nonexistent' } }));
        expect(snapshot).toMatchObject({ status: 'warning', auth: { status: 'unknown' } });
        expect(snapshot.message).toContain('/model');
    });

    test('a binary override that does not exist is reported by name', async () => {
        const snapshot = await probeHarness('claude-code', deps({}, {}, { env: { DIFFSTUDY_CLAUDE_PATH: '/opt/nope/claude' } }));
        expect(snapshot.message).toContain('DIFFSTUDY_CLAUDE_PATH');
    });
});

describe('Cursor identity', () => {
    const replies = {
        'agent --version': { stdout: '2026.11.22-e9042b2' },
        'agent status --format json': { stdout: CURSOR_SIGNED_IN },
        'cursor-agent --version': { stdout: '2026.11.22-e9042b2' },
        'cursor-agent status --format json': { stdout: CURSOR_SIGNED_IN },
    };

    test('accepts `agent` when it resolves into a cursor-agent install, whatever --version prints', async () => {
        const snapshot = await probeHarness('cursor-cli', deps(replies, { agent: '/home/u/.local/bin/agent' }, {
            realpath: () => '/home/u/.local/share/cursor-agent/versions/2026.11.22/cursor-agent',
        }));
        expect(snapshot).toMatchObject({ installed: true, status: 'ready', version: '2026.11.22', command: 'agent' });
        expect(JSON.stringify(snapshot)).not.toContain('person@example.com');
    });

    test('falls back to the cursor-agent binary', async () => {
        const snapshot = await probeHarness('cursor-cli', deps(replies, { 'cursor-agent': '/usr/local/bin/cursor-agent' }));
        expect(snapshot).toMatchObject({ installed: true, status: 'ready', command: 'cursor-agent' });
    });

    test('rejects an unrelated `agent` on PATH', async () => {
        const snapshot = await probeHarness('cursor-cli', deps({
            'agent --version': { stdout: 'agent 1.0.0' },
            'agent status --format json': { code: 2, stderr: 'unknown command status' },
        }, { agent: '/usr/bin/agent' }));
        expect(snapshot.installed).toBe(false);
        expect(snapshot.message).toContain('not the Cursor CLI');
    });
});

function snapshot(id: HarnessId, status: HarnessSnapshot['status'], checkedAt: Date, extra: Partial<HarnessSnapshot> = {}): HarnessSnapshot {
    return {
        id,
        displayName: id,
        command: id,
        binaryPath: `/bin/${id}`,
        installed: true,
        version: '1.0.0',
        status,
        auth: { status: status === 'error' ? 'unauthenticated' : 'authenticated' },
        compatibility: 'supported',
        checkedAt: checkedAt.toISOString(),
        ...extra,
    };
}

describe('harness cache', () => {
    const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-cache-')), 'harnesses.json');

    test('ready results stay fresh for 10 minutes, others for 1', () => {
        const now = new Date('2026-12-03T12:00:00Z');
        const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000);
        expect(isSnapshotFresh(snapshot('codex', 'ready', at(9)), now)).toBe(true);
        expect(isSnapshotFresh(snapshot('codex', 'ready', at(11)), now)).toBe(false);
        expect(isSnapshotFresh(snapshot('codex', 'error', at(0.5)), now)).toBe(true);
        expect(isSnapshotFresh(snapshot('codex', 'error', at(2)), now)).toBe(false);
    });

    test('round-trips and ignores a corrupt file', () => {
        const file = tempFile();
        const codex = snapshot('codex', 'ready', new Date());
        writeHarnessCache({ codex }, file);
        expect(readHarnessCache(file).codex).toEqual(codex);
        fs.writeFileSync(file, '{not json');
        expect(readHarnessCache(file)).toEqual({});
    });

    test('probes only what is stale, and refresh probes everything', async () => {
        const file = tempFile();
        writeHarnessCache({ codex: snapshot('codex', 'ready', new Date()) }, file);
        const probeDeps = deps({}, {});
        const spawner = probeDeps.spawner as unknown as ReturnType<typeof mock>;

        const snapshots = await getHarnessSnapshots({ cacheFile: file, deps: probeDeps, ids: ['codex', 'claude-code'] });
        expect(snapshots.map((s) => s.id)).toEqual(['codex', 'claude-code']);
        expect(snapshots[0].version).toBe('1.0.0');
        expect(snapshots[1].installed).toBe(false);
        expect(readHarnessCache(file)['claude-code']?.installed).toBe(false);

        const refreshed = await getHarnessSnapshots({ cacheFile: file, deps: probeDeps, ids: ['codex'], refresh: true });
        expect(refreshed[0].installed).toBe(false);
        expect(spawner).not.toHaveBeenCalled();
    });

    test('stale-while-revalidate answers from the cache at once', async () => {
        const file = tempFile();
        const old = new Date(Date.now() - 30 * 60_000);
        writeHarnessCache({ codex: snapshot('codex', 'ready', old) }, file);

        const snapshots = await getHarnessSnapshots({ cacheFile: file, deps: deps({}, {}), ids: ['codex'], staleWhileRevalidate: true });
        expect(snapshots[0].checkedAt).toBe(old.toISOString());

        for (let i = 0; i < 50 && readHarnessCache(file).codex?.checkedAt === old.toISOString(); i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(readHarnessCache(file).codex?.installed).toBe(false);
    });

    test('names the harnesses found without picking one', async () => {
        const file = tempFile();
        writeHarnessCache({
            codex: snapshot('codex', 'ready', new Date(), { displayName: 'Codex', auth: { status: 'authenticated', label: 'ChatGPT' } }),
            'claude-code': snapshot('claude-code', 'error', new Date(), { displayName: 'Claude Code' }),
            pi: snapshot('pi', 'error', new Date(), { installed: false }),
        }, file);
        const line = await describeFoundHarnesses({ cacheFile: file, ids: ['claude-code', 'codex', 'pi'] });
        expect(line).toBe('Found Claude Code (signed out) and Codex (signed in with ChatGPT). Run `diffstudy config` to use one.');
    });

    test('a failure diagnosis points out flags the CLI is too old for', async () => {
        const file = tempFile();
        const diagnosis = await diagnoseHarnessFailure('codex', "error: unexpected argument '--ephemeral' found", {
            cacheFile: file,
            deps: deps({
                'codex --version': { stdout: 'codex-cli 0.50.0' },
                'codex login status': { stdout: 'Logged in using ChatGPT' },
            }, { codex: '/bin/codex' }),
        });
        expect(diagnosis).toContain('too old');
        expect(diagnosis).toContain('0.50.0');
        expect(readHarnessCache(file).codex?.version).toBe('0.50.0');
    });
});

describe('harness PATH', () => {
    test('merges PATH values in order without repeats', () => {
        expect(mergePathValues(['/a:/b', '/b:/c', undefined, ':/d:'], ':')).toBe('/a:/b:/c:/d');
    });

    test('adds the login shell PATH only for GUI launches, after the inherited PATH', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-home-'));
        fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
        const env = { HOME: home, PATH: '/usr/bin:/bin' };
        const login = () => '/opt/login/bin:/usr/bin';

        const terminal = harnessPath({ env, platform: 'linux', guiLaunched: false, loginShellPath: login });
        expect(terminal.split(':')).not.toContain('/opt/login/bin');
        expect(terminal.split(':')).toContain(path.join(home, '.local', 'bin'));

        const gui = harnessPath({ env, platform: 'linux', guiLaunched: true, loginShellPath: login }).split(':');
        expect(gui.indexOf('/usr/bin')).toBeLessThan(gui.indexOf('/opt/login/bin'));
        expect(gui.indexOf('/opt/login/bin')).toBeLessThan(gui.indexOf(path.join(home, '.local', 'bin')));
        fs.rmSync(home, { recursive: true, force: true });
    });

    test('only lists fallback folders that exist', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-home-'));
        expect(fallbackCliDirs({ HOME: home }, 'linux').some((dir) => dir.startsWith(home))).toBe(false);
        expect(fallbackCliDirs({ HOME: home }, 'win32')).toEqual([]);
        fs.rmSync(home, { recursive: true, force: true });
    });
});

describe('DiffStudy home folder', () => {
    test('moves an old ~/.diffstudy config file into the folder', () => {
        const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ds-home-')), '.diffstudy');
        fs.writeFileSync(home, 'DIFFSTUDY_LLM_PROVIDER=codex\n');

        expect(getDiffStudyHome({ DIFFSTUDY_HOME: home })).toBe(home);
        expect(fs.statSync(home).isDirectory()).toBe(true);
        expect(fs.readFileSync(path.join(home, 'config'), 'utf-8')).toBe('DIFFSTUDY_LLM_PROVIDER=codex\n');
    });

    test('updates keys in the config file and keeps the rest', () => {
        const file = getConfigFilePath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '# mine\nOPENAI_API_KEY=sk-1\nDIFFSTUDY_LLM_PROVIDER=openai\n');

        updateConfigFile({ DIFFSTUDY_LLM_PROVIDER: 'codex' }, ['OPENAI_API_KEY']);

        expect(fs.readFileSync(file, 'utf-8')).toBe('# mine\nDIFFSTUDY_LLM_PROVIDER=codex\n');
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });
});

describe('API /harnesses', () => {
    test('lists snapshots and refreshes on POST', async () => {
        const calls: boolean[] = [];
        const app = createAPIApp({
            harnesses: async (refresh) => {
                calls.push(refresh);
                return [snapshot('codex', 'ready', new Date())];
            },
        });

        const listed = await (await app.request('/harnesses')).json() as { success: boolean; data: { harnesses: HarnessSnapshot[] } };
        expect(listed.success).toBe(true);
        expect(listed.data.harnesses[0].id).toBe('codex');

        const refreshed = await app.request('/harnesses/refresh', { method: 'POST' });
        expect(refreshed.status).toBe(200);
        expect(calls).toEqual([false, true]);
    });
});
