
import { describe, test, expect, mock } from "bun:test";
import { EventEmitter } from "events";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { LLMClient, harnessWorkdir, piBackendViolation } from "../src/llm/client";
import { Config } from "../src/config";

// Mock Child Process Spawner
const mockSpawn = mock((_command, _args, _options) => {
    const proc: any = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = {
        write: mock(),
        end: mock(),
    };

    // Simulate async output
    setTimeout(() => {
        proc.stdout.emit('data', Buffer.from('Mock LLM Response'));
        proc.emit('close', 0);
    }, 10);

    return proc;
});

describe("LLMClient", () => {
    test("chatCLI with claude-code runs headless, read-only, with the prompt on stdin", async () => {
        const config: Config = {
            provider: 'claude-code',
            useCLI: true,
            apiKey: 'test',
            model: 'claude',
            spawner: mockSpawn,
        };

        const client = new LLMClient(config);
        mockSpawn.mockClear();

        await client.chat([{ role: 'user', content: 'Hi Claude' }]);

        expect(mockSpawn).toHaveBeenCalled();
        const call = mockSpawn.mock.calls[0];
        expect(call[0]).toBe('claude');
        expect(call[1]).toEqual(['-p', '--tools', 'Read,Glob,Grep', '--no-session-persistence']);
        expect(call[1].join(' ')).not.toContain('Hi Claude');
        const proc = mockSpawn.mock.results[0].value;
        expect(proc.stdin.write.mock.calls[0][0]).toContain('User: Hi Claude');
    });

    test("chatCLI with cursor-cli uses read-only ask mode with the prompt on stdin", async () => {
        const config: Config = {
            provider: 'cursor-cli',
            useCLI: true,
            apiKey: '',
            model: '',
            spawner: mockSpawn,
        };
        const client = new LLMClient(config);
        mockSpawn.mockClear();

        await client.chat([{ role: 'user', content: 'cursor input' }]);

        const call = mockSpawn.mock.calls[0];
        expect(call[0]).toBe('agent');
        expect(call[1]).toEqual(['-p', '--trust', '--mode', 'ask', '--output-format', 'text']);
        const proc = mockSpawn.mock.results[0].value;
        expect(proc.stdin.write.mock.calls[0][0]).toContain('User: cursor input');
    });

    test("chatCLI with antigravity runs agy headless with slash commands disabled", async () => {
        const config: Config = {
            provider: 'antigravity',
            useCLI: true,
            apiKey: '',
            model: '',
            spawner: mockSpawn,
        };
        const client = new LLMClient(config);
        mockSpawn.mockClear();

        await client.chat([{ role: 'user', content: '/deploy this diff' }]);

        const call = mockSpawn.mock.calls[0];
        expect(call[0]).toBe('agy');
        expect(call[1]).toEqual(['--disable-slash-commands', '--output-format', 'text']);
        const proc = mockSpawn.mock.results[0].value;
        expect(proc.stdin.write.mock.calls[0][0]).toContain('User: /deploy this diff');
    });

    test("harness runs happen in an empty scratch directory, not the repo", async () => {
        const config: Config = {
            provider: 'codex',
            useCLI: true,
            apiKey: '',
            model: '',
            spawner: mockSpawn,
        };
        const client = new LLMClient(config);
        mockSpawn.mockClear();

        await client.chat([{ role: 'user', content: 'where am I' }]);

        const options = mockSpawn.mock.calls[0][2];
        expect(options.cwd).toBe(harnessWorkdir());
        expect(options.cwd).not.toBe(process.cwd());
        expect(options.env).toBeDefined();
    });

    test("handles CLI errors", async () => {
        // Setup mock to fail
        const errorMockSpawn = mock(() => {
            const proc: any = new EventEmitter();
            proc.stdout = new EventEmitter();
            proc.stderr = new EventEmitter();
            proc.stdin = { write: mock(), end: mock() };
            setTimeout(() => {
                proc.stderr.emit('data', 'Error message');
                proc.emit('close', 1);
            }, 10);
            return proc;
        });

        const config: Config = {
            provider: 'antigravity',
            useCLI: true,
            apiKey: '',
            model: '',
            spawner: errorMockSpawn
        };
        const client = new LLMClient(config);

        try {
            await client.chat([{ role: 'user', content: 'fail' }]);
            expect(true).toBe(false); // Should not reach here
        } catch (e: any) {
            expect(e.message).toContain('failed (code 1)');
        }
    });

    test("chatCLI with codex uses stdin", async () => {
        const config: Config = {
            provider: 'codex',
            useCLI: true,
            apiKey: '',
            model: '',
            spawner: mockSpawn
        };
        const client = new LLMClient(config);
        mockSpawn.mockClear();

        await client.chat([{ role: 'user', content: 'codex input' }]);

        expect(mockSpawn).toHaveBeenCalled();
        const call = mockSpawn.mock.calls[0];
        expect(call[0]).toBe('codex');
        expect(call[1]).toEqual(['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '-']);
        const proc = mockSpawn.mock.results[0].value;
        expect(proc.stdin.write).toHaveBeenCalled();
        expect(proc.stdin.write.mock.calls[0][0]).toContain('User: codex input');
        expect(proc.stdin.end).toHaveBeenCalled();
    });

    test("a chosen model and thinking level reach each CLI in its own flags", async () => {
        const run = async (provider: Config['provider'], model: string, effort?: string) => {
            mockSpawn.mockClear();
            await new LLMClient({ provider, useCLI: true, apiKey: '', model, effort, spawner: mockSpawn }).chat([{ role: 'user', content: 'x' }]);
            return mockSpawn.mock.calls[0][1] as string[];
        };

        expect(await run('claude-code', 'opus', 'high')).toEqual(['-p', '--tools', 'Read,Glob,Grep', '--no-session-persistence', '--model', 'opus', '--effort', 'high']);
        expect(await run('codex', 'gpt-6.2-sol', 'low')).toEqual([
            'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--model', 'gpt-6.2-sol', '-c', 'model_reasoning_effort="low"', '-',
        ]);
        expect(await run('cursor-cli', 'composer-2.5', 'high')).toEqual(['-p', '--trust', '--mode', 'ask', '--model', 'composer-2.5', '--output-format', 'text']);
        expect(await run('antigravity', 'gemini-4-neon', 'max')).toEqual(['--disable-slash-commands', '--output-format', 'text', '--model', 'gemini-4-neon', '--effort', 'max']);
    });

    test("placeholder models, unknown thinking levels and flag-like models are not passed", async () => {
        mockSpawn.mockClear();
        await new LLMClient({ provider: 'claude-code', useCLI: true, apiKey: '', model: 'claude', effort: 'turbo', spawner: mockSpawn }).chat([{ role: 'user', content: 'x' }]);
        expect(mockSpawn.mock.calls[0][1]).toEqual(['-p', '--tools', 'Read,Glob,Grep', '--no-session-persistence']);

        mockSpawn.mockClear();
        await new LLMClient({ provider: 'cursor-cli', useCLI: true, apiKey: '', model: '--force', spawner: mockSpawn }).chat([{ role: 'user', content: 'x' }]);
        expect(mockSpawn.mock.calls[0][1]).not.toContain('--force');
    });

    test("CLI auth failures include a provider-specific auth hint", async () => {
        const authErrorSpawn = mock(() => {
            const proc: any = new EventEmitter();
            proc.stdout = new EventEmitter();
            proc.stderr = new EventEmitter();
            proc.stdin = { write: mock(), end: mock() };
            setTimeout(() => {
                proc.stderr.emit('data', 'Not logged in. Please login first.');
                proc.emit('close', 1);
            }, 10);
            return proc;
        });

        const config: Config = {
            provider: 'codex',
            useCLI: true,
            apiKey: '',
            model: '',
            spawner: authErrorSpawn
        };
        const client = new LLMClient(config);

        await expect(client.chat([{ role: 'user', content: 'auth test' }]))
            .rejects
            .toThrow('Try authenticating first: codex login');
    });
});

/** A fake `pi`: `pi auth check` prints `authCheck`, any other run replies. */
function makePiSpawn(authCheck: Record<string, string>) {
    return mock((_command: string, args: string[], _options: unknown) => {
        const proc: any = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.stdin = { write: mock(), end: mock() };
        const isCheck = args[0] === 'auth' && args[1] === 'check';
        setTimeout(() => {
            proc.stdout.emit('data', Buffer.from(isCheck ? JSON.stringify(authCheck) : 'Pi response'));
            proc.emit('close', isCheck && authCheck.status !== 'ready' ? 1 : 0);
        }, 5);
        return proc;
    });
}

function piConfig(spawner: ReturnType<typeof makePiSpawn>, model = 'openai/gpt-5'): Config {
    return { provider: 'pi', useCLI: true, apiKey: 'local', model, spawner };
}

describe("LLMClient with pi", () => {
    test("checks the backend, then runs pi headless and read-only with the prompt on stdin", async () => {
        const spawn = makePiSpawn({ status: 'ready', provider: 'openai-codex', authType: 'oauth' });

        const response = await new LLMClient(piConfig(spawn)).chat([{ role: 'user', content: 'explain diff' }]);

        expect(response.content).toBe('Pi response');
        expect(spawn.mock.calls[0][1]).toEqual(['auth', 'check', '--model', 'openai/gpt-5', '--json', '--no-refresh']);
        expect(spawn.mock.calls[1][0]).toBe('pi');
        expect(spawn.mock.calls[1][1]).toEqual([
            '-p', '--no-session', '--no-approve', '--no-mcp', '--tools', 'read,grep,find,ls', '--model', 'openai/gpt-5',
        ]);
        expect(spawn.mock.results[1].value.stdin.write.mock.calls[0][0]).toContain('User: explain diff');
    });

    test("passes the thinking level as --thinking", async () => {
        const spawn = makePiSpawn({ status: 'ready', provider: 'openai-codex', authType: 'oauth' });

        await new LLMClient({ ...piConfig(spawn), effort: 'high' }).chat([{ role: 'user', content: 'x' }]);

        expect(spawn.mock.calls[1][1].slice(-4)).toEqual(['--model', 'openai/gpt-5', '--thinking', 'high']);
    });

    test("refuses to run pi on a Claude subscription login", async () => {
        const spawn = makePiSpawn({ status: 'ready', provider: 'anthropic', authType: 'oauth' });

        await expect(new LLMClient(piConfig(spawn, 'anthropic/claude-sonnet')).chat([{ role: 'user', content: 'x' }]))
            .rejects.toThrow('Claude subscription login');
        expect(spawn).toHaveBeenCalledTimes(1);
    });

    test("refuses to run pi on a Google Antigravity login", async () => {
        const spawn = makePiSpawn({ status: 'ready', provider: 'google-antigravity', authType: 'oauth' });

        await expect(new LLMClient(piConfig(spawn)).chat([{ role: 'user', content: 'x' }]))
            .rejects.toThrow("Use the 'antigravity' provider");
        expect(spawn).toHaveBeenCalledTimes(1);
    });

    test("explains how to sign in when pi has no credentials", async () => {
        const spawn = makePiSpawn({ status: 'not_ready', provider: 'openai', reason: 'credentials_not_configured' });

        await expect(new LLMClient(piConfig(spawn, 'openai/gpt-5')).chat([{ role: 'user', content: 'x' }]))
            .rejects.toThrow('Try authenticating first: pi');
        expect(spawn).toHaveBeenCalledTimes(1);
    });

    test("checks Pi's own default provider when DIFFSTUDY_MODEL is not set", async () => {
        const agentDir = mkdtempSync(join(tmpdir(), 'pi-agent-'));
        const original = process.env.PI_CODING_AGENT_DIR;
        writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'my-gateway', defaultModel: 'glm' }));
        process.env.PI_CODING_AGENT_DIR = agentDir;
        try {
            const spawn = makePiSpawn({ status: 'ready', provider: 'my-gateway', authType: 'api_key' });

            await new LLMClient(piConfig(spawn, 'pi')).chat([{ role: 'user', content: 'x' }]);

            expect(spawn.mock.calls[0][1]).toEqual(['auth', 'check', '--provider', 'my-gateway', '--json', '--no-refresh']);
            expect(spawn.mock.calls[1][1]).not.toContain('--model');
        } finally {
            if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = original;
            rmSync(agentDir, { recursive: true, force: true });
        }
    });
});

describe("piBackendViolation", () => {
    test("allows API keys and providers that permit third-party clients", () => {
        expect(piBackendViolation({ status: 'ready', provider: 'anthropic', authType: 'api_key' }, {})).toBeNull();
        expect(piBackendViolation({ status: 'ready', provider: 'openai-codex', authType: 'oauth' }, {})).toBeNull();
        expect(piBackendViolation({ status: 'ready', provider: 'my-gateway', authType: 'api_key' }, {})).toBeNull();
    });

    // Pi reports an ANTHROPIC_OAUTH_TOKEN from the environment as `api_key`.
    test("blocks a Claude subscription token passed through the environment", () => {
        const env = { ANTHROPIC_OAUTH_TOKEN: 'sk-ant-oat-test' };
        expect(piBackendViolation({ status: 'ready', provider: 'anthropic', authType: 'api_key' }, env)).toContain('Claude');
    });

    test("blocks Google's CLI logins whatever the auth type", () => {
        expect(piBackendViolation({ status: 'ready', provider: 'google-gemini-cli', authType: 'api_key' }, {})).toContain('Google');
    });
});
