/**
 * Tests for the CLI commands
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'path';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { GitExtractor } from '@diffstudy/shared/git';

const PACKAGE_ROOT = join(import.meta.dir, '..');
let tinyRepo = '';

describe('CLI', () => {
    let commitHash = '';
    let branch1 = '';
    let branch2 = '';

    beforeAll(async () => {
        tinyRepo = mkdtempSync(join(tmpdir(), 'diffstudy-cli-export-'));
        writeFileSync(join(tinyRepo, 'sample.txt'), 'hello\n');
        Bun.spawnSync(['git', 'init'], { cwd: tinyRepo, stdout: 'ignore', stderr: 'ignore' });
        Bun.spawnSync(['git', 'config', 'user.email', 'test@example.com'], { cwd: tinyRepo, stdout: 'ignore', stderr: 'ignore' });
        Bun.spawnSync(['git', 'config', 'user.name', 'DiffStudy Test'], { cwd: tinyRepo, stdout: 'ignore', stderr: 'ignore' });
        Bun.spawnSync(['git', 'add', 'sample.txt'], { cwd: tinyRepo, stdout: 'ignore', stderr: 'ignore' });
        Bun.spawnSync(['git', 'commit', '-m', 'init'], { cwd: tinyRepo, stdout: 'ignore', stderr: 'ignore' });

        const git = new GitExtractor(process.cwd());
        const commits = await git.getCommitHistory(2);
        commitHash = commits[0]?.hash || '';

        const branches = await git.getBranches();
        branch1 = branches[0]?.name || '';
        branch2 = branches[1]?.name || branches[0]?.name || '';
    });

    afterAll(() => {
        if (tinyRepo) {
            rmSync(tinyRepo, { recursive: true, force: true });
        }
    });
    const runCLI = async (args: string[], envOverrides: Record<string, string> = {}) => {
        const proc = Bun.spawn(['bun', 'run', 'src/cli/index.tsx', ...args], {
            cwd: PACKAGE_ROOT,
            env: {
                ...process.env,
                DIFFSTUDY_LLM_PROVIDER: 'openai',
                OPENAI_API_KEY: '',
                ANTHROPIC_API_KEY: '',
                GOOGLE_AI_API_KEY: '',
                ...envOverrides
            },
            stdout: 'pipe',
            stderr: 'pipe',
        });

        const stdout = await new Response(proc.stdout).text();
        const stderr = await new Response(proc.stderr).text();
        const exitCode = await proc.exited;

        return { stdout, stderr, exitCode };
    };

    describe('--help', () => {
        test('should display help message', async () => {
            const { stdout, exitCode } = await runCLI(['--help']);

            expect(exitCode).toBe(0);
            expect(stdout).toContain('Usage:');
            expect(stdout).toContain('diffstudy');
            expect(stdout).toContain('Commands:');
        });

        test('should list all commands', async () => {
            const { stdout } = await runCLI(['--help']);

            expect(stdout).toContain('local');
            expect(stdout).toContain('commit');
            expect(stdout).toContain('branch');
            expect(stdout).toContain('explain');
            expect(stdout).toContain('review');
            expect(stdout).toContain('summary');
            expect(stdout).toContain('export');
            expect(stdout).toContain('history');
            expect(stdout).toContain('web');
            expect(stdout).toContain('serve');
        });
    });

    describe('--version', () => {
        test('should display version', async () => {
            const { stdout, exitCode } = await runCLI(['--version']);

            expect(exitCode).toBe(0);
            expect(stdout).toMatch(/\d+\.\d+\.\d+/);
        });
    });

    describe('history command', () => {
        test('should list commits', async () => {
            const { stdout, exitCode } = await runCLI(['history', '-n', '3']);

            expect(exitCode).toBe(0);
            // Should contain commit hashes (7 char hex)
            expect(stdout).toMatch(/[0-9a-f]{7}/);
        });

        test('should respect -n flag', async () => {
            const { stdout: result1 } = await runCLI(['history', '-n', '1']);
            const { stdout: result3 } = await runCLI(['history', '-n', '3']);

            const lines1 = result1.trim().split('\n').filter(l => l.length > 0);
            const lines3 = result3.trim().split('\n').filter(l => l.length > 0);

            expect(lines1.length).toBeLessThanOrEqual(lines3.length);
        });

        test('should honor DIFFSTUDY_REPO when --repo is omitted', async () => {
            const missingRepo = '/definitely/not/a/diffstudy/repository';
            const { stderr, exitCode } = await runCLI(
                ['history', '-n', '1'],
                { DIFFSTUDY_REPO: missingRepo },
            );

            expect(exitCode).not.toBe(0);
            expect(stderr).toContain(missingRepo);
        });

        test('should report a bad repo path as one line, not a stack trace', async () => {
            const { stderr, exitCode } = await runCLI(
                ['history', '-n', '1'],
                { DIFFSTUDY_REPO: '/definitely/not/a/diffstudy/repository' },
            );

            expect(exitCode).toBe(1);
            expect(stderr).toContain('Repository path does not exist');
            expect(stderr).not.toContain('    at ');
        });

        test('should reject a directory that is not a git repository', async () => {
            const { stderr, exitCode } = await runCLI(['history', '-n', '1'], { DIFFSTUDY_REPO: '/tmp' });

            expect(exitCode).toBe(1);
            expect(stderr).toContain('Not a git repository');
        });
    });

    describe('port validation', () => {
        // parseInt used to turn a typo into NaN, and Bun.serve then listened on
        // a random port, which looks like success.
        test.each([['--api'], ['--mcp-http']])('serve %s rejects a non-numeric port', async (flag) => {
            const { stderr, exitCode } = await runCLI(['serve', flag, '--port', 'abc']);

            expect(exitCode).toBe(1);
            expect(stderr).toContain('Invalid port');
        });

        test('web rejects an out-of-range port', async () => {
            const { stderr, exitCode } = await runCLI(['web', '--port', '99999']);

            expect(exitCode).toBe(1);
            expect(stderr).toContain('Invalid port');
        });
    });

    describe('export command', () => {
        test('should export in markdown format', async () => {
            const { stdout, exitCode } = await runCLI(['export', '--format', 'markdown']);

            expect(exitCode).toBe(0);
            expect(stdout).toContain('Git Diff');
        });

        test('should export in json format', async () => {
            const { stdout, exitCode } = await runCLI(['export', '--format', 'json', '--repo', tinyRepo]);

            expect(exitCode).toBe(0);
            expect(() => JSON.parse(stdout)).not.toThrow();
        });

        test('should contain summary in JSON export', async () => {
            const { stdout } = await runCLI(['export', '--format', 'json', '--repo', tinyRepo]);
            const data = JSON.parse(stdout);

            expect(data).toHaveProperty('summary');
            expect(data).toHaveProperty('files');
        });
    });

    describe('local command', () => {
        test('should work with --no-interactive flag', async () => {
            const { exitCode, stdout } = await runCLI(['local', '--no-interactive']);

            expect(exitCode).toBe(0);
            // Should return something (or empty if no changes)
            expect(typeof stdout).toBe('string');
        });

        test('should accept --staged flag', async () => {
            const { exitCode } = await runCLI(['local', '--staged', '--no-interactive']);

            expect(exitCode).toBe(0);
        });
    });

    describe('commit command', () => {
        test('should print commit diff in non-interactive mode', async () => {
            if (!commitHash) return;
            const { exitCode, stdout } = await runCLI(['commit', commitHash, '--no-interactive']);

            expect(exitCode).toBe(0);
            expect(typeof stdout).toBe('string');
        });
    });

    describe('branch command', () => {
        test('should print branch diff in non-interactive mode', async () => {
            if (!branch1 || !branch2) return;
            const { exitCode, stdout } = await runCLI(['branch', branch1, branch2, '--no-interactive']);

            expect(exitCode).toBe(0);
            expect(typeof stdout).toBe('string');
        });
    });

    describe('explain command', () => {
        test('should run without error', async () => {
            const { exitCode } = await runCLI(['explain']);

            expect(exitCode).toBe(0);
        });
    });

    describe('summary command', () => {
        test('should return summary text', async () => {
            const { stdout, exitCode } = await runCLI(['summary']);

            expect(exitCode).toBe(0);
            expect(typeof stdout).toBe('string');
        });
    });

    describe('serve command', () => {
        test('should show usage without flags', async () => {
            const { stdout, exitCode } = await runCLI(['serve']);

            expect(exitCode).toBe(0);
            expect(stdout).toContain('--mcp');
            expect(stdout).toContain('--api');
        });
    });

    describe('help for subcommands', () => {
        test('local --help should show options', async () => {
            const { stdout, exitCode } = await runCLI(['local', '--help']);

            expect(exitCode).toBe(0);
            expect(stdout).toContain('--staged');
            expect(stdout).toContain('--no-interactive');
        });

        test('export --help should show format option', async () => {
            const { stdout, exitCode } = await runCLI(['export', '--help']);

            expect(exitCode).toBe(0);
            expect(stdout).toContain('--format');
        });
    });

    describe('non-TTY guard for interactive commands', () => {
        test('fails cleanly when stdin does not support raw mode', async () => {
            const { stderr, exitCode } = await runCLI([]);

            expect(exitCode).toBe(1);
            expect(stderr).toContain('Interactive terminal mode requires a TTY');
            expect(stderr).not.toContain('commitHookEffectListMount');
        });

        test('suggests --no-interactive for interactive diff commands without a TTY', async () => {
            const { stderr, exitCode } = await runCLI(['local']);

            expect(exitCode).toBe(1);
            expect(stderr).toContain('--no-interactive');
            expect(stderr).not.toContain('commitHookEffectListMount');
        });
    });
});
