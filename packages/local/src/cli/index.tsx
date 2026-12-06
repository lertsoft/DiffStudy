#!/usr/bin/env bun
import React from 'react';
import { render } from 'ink';
import { Command } from 'commander';
import { App, DiffMode, ConfigWizard } from './components';
import UnifiedDashboard from './components/UnifiedDashboard';
import { GitExtractor, DiffFormatter, resolveRepoDir, assertGitRepository } from '@diffstudy/shared/git';
import { loadConfig, isLLMAvailable } from '@diffstudy/shared/config';
import { LLMClient, SYSTEM_PROMPT, createExplainPrompt, createReviewPrompt, createSummaryPrompt } from '@diffstudy/shared/llm';
import { VERSION } from '@diffstudy/shared/version';
import { parsePort } from '@diffstudy/shared/net';
import { readEnv } from '@diffstudy/shared/env';
import chalk from 'chalk';

const program = new Command();

/** Report a user-facing problem as a one-line message rather than a stack trace. */
function fail(error: unknown): never {
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red(`Error: ${message}`));
    process.exit(1);
}

function parsePortOrFail(value: string | undefined, fallback: number): number {
    try {
        return parsePort(value, fallback);
    } catch (error) {
        fail(error);
    }
}

/**
 * Ink's `useInput` requires raw mode on stdin. When invoked without a TTY
 * (piped stdin, CI, or `bun run --filter`), fail with a one-line hint instead
 * of a raw-mode React stack trace.
 */
function renderInteractive(element: React.ReactElement, nonInteractiveHint: string): void {
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
        fail(`Interactive terminal mode requires a TTY (raw mode is not supported on stdin). ${nonInteractiveHint}`);
    }
    render(element);
}

program
    .name('diffstudy')
    .description('Interactive git diff learning tool with LLM-powered explanations')
    .version(VERSION)
    // Global: point DiffStudy at any local repo without cd'ing into it. We
    // resolve + chdir once so every downstream code path (TUI, git, web, MCP)
    // seamlessly targets the chosen repo.
    .option('-C, --repo <path>', 'Path to the git repository (defaults to $DIFFSTUDY_REPO or current directory)')
    .hook('preAction', (thisCommand) => {
        const repo = (thisCommand.opts().repo as string | undefined) || readEnv('DIFFSTUDY_REPO');
        if (!repo) return;

        try {
            const dir = resolveRepoDir(repo);
            assertGitRepository(dir);
            process.chdir(dir);
            process.env.DIFFSTUDY_REPO = dir;
        } catch (error) {
            fail(error);
        }
    })
    .action(() => {
        renderInteractive(
            <UnifiedDashboard />,
            'Run in an interactive terminal, or use `diffstudy local --no-interactive` or `diffstudy web`.',
        );
    });

// Interactive local diff viewer
program
    .command('local')
    .description('View local uncommitted changes interactively')
    .option('-s, --staged', 'View only staged changes')
    .option('--no-interactive', 'Print diff without interactive mode')
    .action(async (options) => {
        const mode: DiffMode = options.staged ? 'staged' : 'local';

        if (options.interactive === false) {
            // Non-interactive mode - just print the diff
            const git = new GitExtractor();
            const formatter = new DiffFormatter();
            const diffs = await git.getLocalDiff({ staged: options.staged });
            console.log(formatter.toTerminal(diffs));
            return;
        }

        renderInteractive(
            <App mode={mode} />,
            'Re-run with `--no-interactive` to print the diff.',
        );
    });

// View commit diff
program
    .command('commit <sha>')
    .description('View changes in a specific commit')
    .option('-c, --compare <sha2>', 'Compare with another commit')
    .option('--no-interactive', 'Print diff without interactive mode')
    .action(async (sha, options) => {
        if (options.interactive === false) {
            const git = new GitExtractor();
            const formatter = new DiffFormatter();
            const diffs = await git.getCommitDiff(sha, options.compare);
            console.log(formatter.toTerminal(diffs));
            return;
        }

        renderInteractive(
            <App mode="commit" commit1={sha} commit2={options.compare} />,
            'Re-run with `--no-interactive` to print the diff.',
        );
    });

// View branch diff
program
    .command('branch <branch1> <branch2>')
    .description('Compare two branches')
    .option('--no-interactive', 'Print diff without interactive mode')
    .action(async (branch1, branch2, options) => {
        if (options.interactive === false) {
            const git = new GitExtractor();
            const formatter = new DiffFormatter();
            const diffs = await git.getBranchDiff(branch1, branch2);
            console.log(formatter.toTerminal(diffs));
            return;
        }

        renderInteractive(
            <App mode="branch" branch1={branch1} branch2={branch2} />,
            'Re-run with `--no-interactive` to print the diff.',
        );
    });

// Quick explain command (non-interactive)
program
    .command('explain')
    .description('Get an AI explanation of local changes')
    .option('-s, --staged', 'Explain only staged changes')
    .action(async (options) => {
        const config = loadConfig();

        if (!isLLMAvailable(config)) {
            console.log(chalk.yellow('⚠ No LLM API key configured.'));
            console.log(chalk.gray('Set OPENAI_API_KEY, ANTHROPIC_API_KEY, or GOOGLE_AI_API_KEY'));
            console.log(chalk.gray('\nGenerating prompt for external use:\n'));

            const git = new GitExtractor();
            const diffs = await git.getLocalDiff({ staged: options.staged });
            const prompt = createExplainPrompt(diffs);
            console.log(prompt);
            return;
        }

        console.log(chalk.cyan('🔍 Analyzing changes...\n'));

        const git = new GitExtractor();
        const diffs = await git.getLocalDiff({ staged: options.staged });

        if (diffs.length === 0) {
            console.log(chalk.yellow('No changes to explain.'));
            return;
        }

        const llm = new LLMClient(config);
        const prompt = createExplainPrompt(diffs);

        process.stdout.write(chalk.green('📝 Explanation:\n\n'));

        for await (const chunk of llm.streamChat([
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: prompt }
        ])) {
            process.stdout.write(chunk);
        }
        console.log('\n');
    });

// Quick review command (non-interactive)
program
    .command('review')
    .description('Get an AI code review of local changes')
    .option('-s, --staged', 'Review only staged changes')
    .action(async (options) => {
        const config = loadConfig();

        if (!isLLMAvailable(config)) {
            console.log(chalk.yellow('⚠ No LLM API key configured.'));
            const git = new GitExtractor();
            const diffs = await git.getLocalDiff({ staged: options.staged });
            const prompt = createReviewPrompt(diffs);
            console.log(chalk.gray('\nGenerating prompt for external use:\n'));
            console.log(prompt);
            return;
        }

        console.log(chalk.cyan('🔍 Reviewing changes...\n'));

        const git = new GitExtractor();
        const diffs = await git.getLocalDiff({ staged: options.staged });

        if (diffs.length === 0) {
            console.log(chalk.yellow('No changes to review.'));
            return;
        }

        const llm = new LLMClient(config);
        const prompt = createReviewPrompt(diffs);

        process.stdout.write(chalk.green('📋 Code Review:\n\n'));

        for await (const chunk of llm.streamChat([
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: prompt }
        ])) {
            process.stdout.write(chunk);
        }
        console.log('\n');
    });

// Quick summary command
program
    .command('summary')
    .description('Get a quick summary of changes')
    .option('-s, --staged', 'Summarize only staged changes')
    .action(async (options) => {
        const config = loadConfig();
        const git = new GitExtractor();
        const diffs = await git.getLocalDiff({ staged: options.staged });

        if (diffs.length === 0) {
            console.log(chalk.yellow('No changes to summarize.'));
            return;
        }

        if (!isLLMAvailable(config)) {
            // Just show file summary without LLM
            const formatter = new DiffFormatter();
            console.log(formatter.toSummary(diffs));
            return;
        }

        console.log(chalk.cyan('📊 Generating summary...\n'));

        const llm = new LLMClient(config);
        const prompt = createSummaryPrompt(diffs);

        for await (const chunk of llm.streamChat([
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: prompt }
        ])) {
            process.stdout.write(chunk);
        }
        console.log('\n');
    });

// Export for MCP/API
program
    .command('export')
    .description('Export diff in various formats')
    .option('-f, --format <format>', 'Output format: json, markdown, terminal', 'markdown')
    .option('-s, --staged', 'Export only staged changes')
    .action(async (options) => {
        const git = new GitExtractor();
        const formatter = new DiffFormatter();
        const diffs = await git.getLocalDiff({ staged: options.staged });

        switch (options.format) {
            case 'json':
                console.log(formatter.toJSON(diffs));
                break;
            case 'markdown':
                console.log(formatter.toMarkdown(diffs));
                break;
            case 'terminal':
            default:
                console.log(formatter.toTerminal(diffs));
        }
    });

// List recent commits
program
    .command('history')
    .description('List recent commits')
    .option('-n, --number <count>', 'Number of commits to show', '10')
    .action(async (options) => {
        const git = new GitExtractor();
        const commits = await git.getCommitHistory(parseInt(options.number, 10));

        for (const commit of commits) {
            console.log(chalk.yellow(commit.hash.slice(0, 7)) + ' ' +
                chalk.gray(new Date(commit.date).toLocaleDateString()) + ' ' +
                chalk.white(commit.message.split('\n')[0]) + ' ' +
                chalk.gray(`(${commit.author})`));
        }
    });

// Web UI - opens browser to local server
program
    .command('web')
    .description('Launch the web UI in your browser')
    .option('-p, --port <port>', 'Port for web server', '3000')
    .action(async (options) => {
        const port = parsePortOrFail(options.port, 3000);
        console.log(chalk.cyan(`\n🔍 Starting DiffStudy Web UI...\n`));

        const { startAPIServer } = await import('../api/server');
        await startAPIServer(port);

        // Open browser
        const url = `http://localhost:${port}`;
        const openCmd = process.platform === 'darwin' ? 'open' :
            process.platform === 'win32' ? 'start' : 'xdg-open';

        Bun.spawn([openCmd, url]);
    });

// MCP server mode
program
    .command('serve')
    .description('Start as MCP (stdio or HTTP), API, or Web UI server')
    .option('--mcp', 'Run as MCP server over stdio (for AI tools)')
    .option('--mcp-http', 'Run as a stateless Streamable-HTTP MCP server (spec 2026-07-28)')
    .option('--api', 'Run as REST API server (also serves web UI)')
    .option('-p, --port <port>', 'Port for API / MCP HTTP server (defaults: API 3000, MCP HTTP 3333)')
    .action(async (options) => {
        const repo = program.opts().repo ? process.cwd() : undefined;

        if (options.mcp) {
            console.error(chalk.cyan('🔌 Starting MCP server (stdio)...'));
            const { startMCPServer } = await import('../mcp/server');
            await startMCPServer({ repo });
        } else if (options.mcpHttp) {
            const { startMCPHttpServer } = await import('../mcp/http');
            await startMCPHttpServer(parsePortOrFail(options.port, 3333), { defaultRepo: repo });
        } else if (options.api) {
            const { startAPIServer } = await import('../api/server');
            await startAPIServer(parsePortOrFail(options.port, 3000));
        } else {
            console.log(chalk.yellow('Please specify --mcp, --mcp-http, or --api'));
            console.log(chalk.gray('  --mcp       Start MCP server over stdio for AI tool integration'));
            console.log(chalk.gray('  --mcp-http  Start stateless Streamable-HTTP MCP server (spec 2026-07-28)'));
            console.log(chalk.gray('  --api       Start REST API server (also serves web UI)'));
        }
    });

// Configuration wizard
program
    .command('config')
    .description('Configure LLM provider and authentication')
    .option('--status', 'Show current configuration status')
    .action(async (options) => {
        if (options.status) {
            // Quick status check without interactive UI
            // Suppress warnings temporarily
            const originalWarn = console.warn;
            console.warn = () => { };
            const config = loadConfig();
            console.warn = originalWarn;

            console.log(chalk.cyan('📊 DiffStudy Configuration\n'));
            console.log(chalk.white('Current provider: ') + chalk.yellow(config.provider));
            console.log(chalk.white('Model: ') + chalk.gray(config.model));
            console.log(chalk.white('CLI-based: ') + chalk.gray(config.useCLI ? 'Yes' : 'No'));
            console.log(chalk.white('LLM Available: ') + (isLLMAvailable(config) ? chalk.green('Yes') : chalk.red('No')));
            return;
        }

        renderInteractive(
            <ConfigWizard />,
            'Run `diffstudy config --status` or configure environment variables instead.',
        );
    });

program.parse();

