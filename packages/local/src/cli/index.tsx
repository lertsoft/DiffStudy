#!/usr/bin/env bun
import React from 'react';
import { render } from 'ink';
import { Command, Help, Option } from 'commander';
import chalk from 'chalk';
import * as readline from 'readline/promises';
import { ConfigWizard } from './components/ConfigWizard';
import UnifiedDashboard from './components/UnifiedDashboard';
import {
    DIFF_BUDGETS,
    DiffFormatter,
    GitExtractor,
    assertGitRepository,
    describeTarget,
    fitDiffsToBudget,
    formatOmittedSection,
    parseTarget,
    resolveRepoDir,
    toUserError,
    type ParsedDiff,
} from '@diffstudy/shared/git';
import { loadConfig, isLLMAvailable, getProviderEnvKey, modelLabel, type Config } from '@diffstudy/shared/config';
import { describeAuth, getHarnessSnapshots, type HarnessSnapshot } from '@diffstudy/shared/harness/registry';
import {
    LLMClient,
    SYSTEM_PROMPT,
    createExplainPrompt,
    createQuestionPrompt,
    createReviewPrompt,
    createSkillPrompt,
    createSummaryPrompt,
    type DiagramTheme,
    type ChatMessage,
    type ExplainDiffFormat,
    type LLMResponse,
} from '@diffstudy/shared/llm';
import { EXIT_NOT_CONFIGURED, buildUnavailableNotice, formatUnavailable, noticeFromSnapshots } from '@diffstudy/shared/llm/unavailable';
import { formatProvenance, provenanceFrom } from '@diffstudy/shared/llm/provenance';
import { buildArtifactLabel, getFollowUpSkills, getSkillEntry, requireSkill, resolveSkill, routeQuestion, saveSkillArtifact, type SkillEntry } from '@diffstudy/shared/skills';
import { CHECK_VERDICT_INSTRUCTION, formatCheckResult, planCheck, runCheck, runSkillOnDiffs } from '@diffstudy/shared/skills/runner';
import { formatBriefCommand } from '@diffstudy/shared/harness/brief';
import { openInBrowser } from '@diffstudy/shared/harness/open';
import { formatUpdateMessage, getLatestRelease } from '../update';
import { VERSION } from '@diffstudy/shared/version';
import { DEFAULT_WEB_PORT, parsePort } from '@diffstudy/shared/net';
import { readEnv } from '@diffstudy/shared/env';
import {
    CliError,
    action,
    addTargetOptions,
    cliCommand,
    exitWith,
    fail,
    formatSavedLines,
    getRepoFlag,
    loadTarget,
    parseCount,
    printError,
    registerAgentCommands,
    registerHarnessCommand,
    registerLibraryCommands,
    setRepoFlag,
    type LoadedTarget,
    type TargetFlags,
} from './harnessCommands';

// chalk does not read NO_COLOR (https://no-color.org); the Go build's color
// library does, and both builds should print plain text when it is set.
if (process.env.NO_COLOR) chalk.level = 0;

const program = new Command();

// ---------------------------------------------------------------------------
// Output helpers

/** TTY-only spinner with elapsed time on stderr; `log` prints a line above it. */
class Spinner {
    private timer?: ReturnType<typeof setInterval>;
    private frame = 0;
    private readonly started = Date.now();

    constructor(private label: string) {
        if (!process.stderr.isTTY) return;
        this.draw();
        this.timer = setInterval(() => this.draw(), 100);
    }

    private draw() {
        const seconds = Math.floor((Date.now() - this.started) / 1000);
        process.stderr.write(`\r\x1b[2K${chalk.cyan('⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[this.frame++ % 10])} ${this.label} ${chalk.gray(`${seconds}s`)}`);
    }

    log(line: string) {
        if (this.timer) process.stderr.write('\r\x1b[2K');
        console.error(line);
        if (this.timer) this.draw();
    }

    stop() {
        if (!this.timer) return;
        clearInterval(this.timer);
        this.timer = undefined;
        process.stderr.write('\r\x1b[2K');
    }
}

async function withSpinner<T>(label: string, run: () => Promise<T>): Promise<T> {
    const spinner = new Spinner(label);
    try {
        return await run();
    } finally {
        spinner.stop();
    }
}

function shellQuote(value: string): string {
    return /^[\w@%+=:,./~-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function printProvenance(config: Config, result: { cached?: boolean; usage?: LLMResponse['usage']; durationMs?: number }): void {
    console.error(chalk.gray(formatProvenance(provenanceFrom(config, result, result.durationMs))));
}

function printPrompt(systemPrompt: string, userPrompt: string): void {
    console.log(`${systemPrompt}\n\n---\n\n${userPrompt}`);
}

function needsTerminal(what: string, instead: string): Promise<never> {
    console.error(chalk.yellow(`${what} is interactive and needs a terminal. ${instead}`));
    return exitWith(1);
}

/**
 * The configured provider, or the "no provider" notice on stderr and exit 78.
 * `fallback` is the brief command that gets the same result from the user's AI app.
 */
async function requireProvider(fallback?: string, matched?: string): Promise<Config> {
    const config = loadConfig();
    if (isLLMAvailable(config)) return config;
    const notice = await buildUnavailableNotice(config);
    console.error(chalk.yellow(formatUnavailable(notice, { surface: 'cli', fallback, matched })));
    return exitWith(EXIT_NOT_CONFIGURED);
}

/** Prompt with the diff fitted to the model budget and a "left out" note. */
function budgetedPrompt(diffs: ParsedDiff[], build: (diffs: ParsedDiff[]) => string): string {
    const fitted = fitDiffsToBudget(diffs, DIFF_BUDGETS.model);
    return [build(fitted.diffs), formatOmittedSection(fitted.omitted, { heading: 'Files left out of this prompt' })].filter(Boolean).join('\n\n');
}

async function chatOnce(config: Config, label: string, userPrompt: string) {
    const llm = new LLMClient(config);
    const started = Date.now();
    const response = await withSpinner(label, () => llm.chat([
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
    ]));
    return { ...response, cached: false, durationMs: Date.now() - started };
}

interface ModelOptions extends TargetFlags {
    printPrompt?: boolean;
    focus?: string;
    save?: boolean;
    out?: string;
    open?: boolean;
    format?: ExplainDiffFormat;
    theme?: DiagramTheme;
    once?: boolean;
    json?: boolean;
    all?: boolean;
}

function libraryMetadata(loaded: LoadedTarget, config: Config, focus?: string) {
    return {
        label: buildArtifactLabel(loaded.project, describeTarget(loaded.resolved).slug, focus),
        metadata: {
            repo: loaded.repoDir,
            project: loaded.project,
            scope: loaded.scope,
            focus,
            source: 'diffstudy' as const,
            model: modelLabel(config),
        },
    };
}

/** Save a Markdown result when asked, with the same message as every other save. */
function saveMarkdown(skillId: string, content: string, loaded: LoadedTarget, config: Config, options: ModelOptions): void {
    if (!options.save && !options.out) return;
    const { label, metadata } = libraryMetadata(loaded, config, options.focus);
    const saved = saveSkillArtifact({ skillId, content, extension: 'md', label, outPath: options.out, metadata });
    console.error(formatSavedLines(saved, !options.out).join('\n'));
}

function addModelOptions(command: Command): Command {
    return addTargetOptions(command).option('--print-prompt', 'Print the prompt instead of calling a model (for any AI app)');
}

// ---------------------------------------------------------------------------
// Skills and check

interface RouteInfo {
    matched: string;
}

function skillFormat(entry: SkillEntry, options: ModelOptions): ExplainDiffFormat {
    if (entry.id === 'explain-diff') return options.format ?? 'html';
    if (entry.id === 'visualize-diff') return options.format === 'markdown' ? 'markdown' : 'html';
    return 'markdown';
}

async function runSkillCommand(entry: SkillEntry, options: ModelOptions, route?: RouteInfo): Promise<void> {
    const loaded = await loadTarget(options);
    const format = skillFormat(entry, options);
    const theme = entry.id === 'visualize-diff' ? options.theme ?? 'light' : undefined;
    const promptOptions = { format, theme, scope: loaded.scope, focus: options.focus };

    if (options.printPrompt) {
        const fitted = fitDiffsToBudget(loaded.diffs, DIFF_BUDGETS.model);
        const built = createSkillPrompt(entry.id, fitted.diffs, {
            ...promptOptions,
            omittedNote: formatOmittedSection(fitted.omitted, { heading: 'Files left out of this prompt' }),
        });
        printPrompt(built.systemPrompt, built.userPrompt);
        return;
    }

    const config = await requireProvider(
        formatBriefCommand(entry.id, loaded.target, { repoArg: getRepoFlag(), focus: options.focus, format: options.format, theme: options.theme }),
        route ? `Matched ${entry.label}, not run.` : undefined,
    );
    if (route) console.error(chalk.gray(`↳ Answered with ${entry.label} (matched "${route.matched}")`));
    if (entry.id === 'socratic-tutor') return runQuiz(loaded, config, options);

    const result = await withSpinner(`${entry.label} on ${loaded.subject}`, () =>
        runSkillOnDiffs(new LLMClient(config), entry.id, loaded.diffs, promptOptions));

    if (format !== 'html') {
        console.log(result.content);
        saveMarkdown(entry.id, result.content, loaded, config, options);
        printProvenance(config, result);
        return;
    }

    if (!result.html) {
        console.log(result.content);
        printProvenance(config, result);
        throw new CliError('The model did not return an HTML document, so nothing was saved.', 'Run it again, or try --format markdown.');
    }
    const { label, metadata } = libraryMetadata(loaded, config, options.focus);
    const saved = saveSkillArtifact({ skillId: entry.id, html: result.html, label, outPath: options.out, metadata });
    console.log(formatSavedLines(saved, !options.out).join('\n'));
    printProvenance(config, result);
    if (options.open) openInBrowser(saved);
}

async function runQuiz(loaded: LoadedTarget, config: Config, options: ModelOptions): Promise<void> {
    const llm = new LLMClient(config);
    const history: ChatMessage[] = [];
    const turn = async (message?: string) => {
        const result = await withSpinner('Thinking', () => runSkillOnDiffs(llm, 'socratic-tutor', loaded.diffs, {
            format: 'markdown',
            scope: loaded.scope,
            focus: options.focus,
            history: [...history],
            message,
        }));
        if (message) history.push({ role: 'user', content: message });
        history.push({ role: 'assistant', content: result.content });
        console.log(`${result.content}\n`);
        printProvenance(config, result);
    };

    console.error(chalk.cyan(`🎓 Quiz me on ${loaded.subject}`));
    await turn();

    if (options.once || !process.stdin.isTTY) {
        console.error(chalk.gray(options.once
            ? 'Ran one turn (--once).'
            : `Ran one turn: there is no terminal to answer in. Run ${cliCommand('quiz', loaded.target)} in a terminal to keep going.`));
        return;
    }

    console.error(chalk.gray('Answer in your own words. "harder", "easier", "just tell me" and "show progress" work too; "exit" stops.\n'));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    // Ctrl-C stops the quiz with the usual 130 and Ctrl-D stops it like "exit".
    // Closing `rl` does not settle a pending question, so Ctrl-C aborts it.
    // Readline keeps the terminal raw, so Ctrl-C while a turn runs arrives here too.
    let interrupted = false;
    let thinking = false;
    const pending = new AbortController();
    rl.on('SIGINT', () => {
        interrupted = true;
        pending.abort();
        rl.close();
        if (thinking) {
            process.stderr.write('\n');
            process.exit(130);
        }
    });
    try {
        while (true) {
            let answer: string;
            try {
                answer = (await rl.question(chalk.cyan('You > '), { signal: pending.signal })).trim();
            } catch {
                // Readline ends the line itself on Ctrl-C, not on Ctrl-D.
                if (!interrupted) console.log('');
                break;
            }
            if (!answer) continue;
            if (['exit', 'quit', '/exit', 'q'].includes(answer.toLowerCase())) break;
            console.log('');
            thinking = true;
            try {
                await turn(answer);
            } catch (error) {
                // One failed turn should not end the quiz: the answer was not
                // added to the history, so sending it again picks up from here.
                printError(error);
                console.error(chalk.gray('Your answer was not sent. Send it again, or "exit" to stop.\n'));
            } finally {
                thinking = false;
            }
        }
    } finally {
        rl.close();
    }
    if (interrupted) process.exitCode = 130;
}

const ALL_AUDITS = ['security-audit', 'audit-state-machines'];

function printCheckPrompts(diffs: ParsedDiff[], scope: string, run: string[]): void {
    const fitted = fitDiffsToBudget(diffs, DIFF_BUDGETS.model);
    const omittedNote = formatOmittedSection(fitted.omitted, { heading: 'Files left out of this prompt' });
    const parts = [
        `# Code review\n\n${SYSTEM_PROMPT}\n\n---\n\n${[createReviewPrompt(fitted.diffs), omittedNote, CHECK_VERDICT_INSTRUCTION].filter(Boolean).join('\n\n')}`,
        ...run.map((id) => {
            const built = createSkillPrompt(id, fitted.diffs, { format: 'markdown', scope, omittedNote });
            return `# ${getSkillEntry(id)?.label ?? id}\n\n${built.systemPrompt}\n\n---\n\n${built.userPrompt}`;
        }),
    ];
    console.log(parts.join('\n\n=====\n\n'));
}

async function runCheckCommand(options: ModelOptions, route?: RouteInfo): Promise<void> {
    const loaded = await loadTarget(options);
    const include = options.all ? ALL_AUDITS : [];
    const plan = planCheck(loaded.diffs, include);

    if (options.printPrompt) {
        printCheckPrompts(loaded.diffs, loaded.scope, plan.run);
        return;
    }

    const config = await requireProvider(
        formatBriefCommand('check', loaded.target, { repoArg: getRepoFlag(), include }),
        route ? 'Matched Check, not run.' : undefined,
    );
    if (route) console.error(chalk.gray(`↳ Answered with Check (matched "${route.matched}")`));
    const planned = ['Code review', ...plan.run.map((id) => getSkillEntry(id)?.label ?? id)];
    console.error(chalk.cyan(`Checking ${loaded.subject}: ${planned.join(', ')}`));
    for (const skipped of plan.skipped) {
        console.error(chalk.gray(`  Skipping ${skipped.label}: ${skipped.reason.toLowerCase()} (--all runs it anyway)`));
    }

    const started = Date.now();
    const spinner = new Spinner(`Running ${planned.length} part${planned.length === 1 ? '' : 's'}`);
    const result = await runCheck(new LLMClient(config), loaded.diffs, {
        scope: loaded.scope,
        include,
        onSectionDone: (section, done, total) => spinner.log(
            `  ${section.error ? chalk.red('✗') : chalk.green('✓')} ${section.label}${section.error ? ' failed' : ''}${section.cached ? chalk.gray(' (cached)') : ''} ${chalk.gray(`${done}/${total}`)}`,
        ),
    }).finally(() => spinner.stop());

    if (options.json) {
        console.log(JSON.stringify({ scope: loaded.scope, verdict: result.verdict ?? null, verdictLevel: result.verdictLevel ?? null, incomplete: result.incomplete ?? [], sections: result.sections, skipped: result.skipped }, null, 2));
    } else {
        console.log(formatCheckResult(result));
    }
    // A check where every part failed has nothing worth keeping (the Web UI agrees).
    const allFailed = result.sections.every((section) => section.error);
    if (!allFailed) saveMarkdown('check', formatCheckResult(result), loaded, config, options);
    else if (options.save || options.out) console.error(chalk.yellow('Not saved: every part of the check failed.'));
    printProvenance(config, { cached: result.sections.every((section) => section.cached), durationMs: Date.now() - started });
    if (allFailed) await exitWith(1);
}

// ---------------------------------------------------------------------------
// Program

const NO_REPO_COMMANDS = new Set(['library', 'save', 'config', 'harness', 'skills', 'update']);
const OPTIONAL_REPO_COMMANDS = new Set(['web', 'serve']);

function topLevelName(command: Command): string {
    let current = command;
    while (current.parent && current.parent !== program) current = current.parent;
    return current === program ? '' : current.name();
}

/** Commands removed in the clean break, and what replaced them. They are not aliases. */
const REPLACED_COMMANDS: Record<string, string> = {
    local: 'view',
    commit: 'view --commit <sha>',
    branch: 'view --base <ref>',
    tutor: 'quiz',
    artifacts: 'library',
};

function editDistance(a: string, b: string): number {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let diagonal = row[0];
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const above = row[j];
            row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
            diagonal = above;
        }
    }
    return row[b.length];
}

/** "Unknown command 'x'." plus the closest command, the replacement for a removed one, or `ask`. */
function unknownCommandError(words: string[]): CliError {
    const word = words[0];
    const lower = word.toLowerCase();
    const replacement = REPLACED_COMMANDS[lower] ?? resolveSkill(lower)?.name;
    if (replacement) {
        return new CliError(`Unknown command '${word}'. Use \`diffstudy ${replacement}\` instead.`, 'See every command: diffstudy --help');
    }
    const closest = program.commands
        .map((command) => ({ name: command.name(), distance: editDistance(lower, command.name()) }))
        .filter(({ name, distance }) => distance <= Math.max(1, Math.floor(name.length / 3)))
        .sort((a, b) => a.distance - b.distance)[0];
    const hint = closest
        ? `Did you mean \`diffstudy ${closest.name}\`?`
        : words.length > 1 || word.includes(' ') || word.endsWith('?')
            ? `To ask about your changes: diffstudy ask ${shellQuote(words.join(' '))}`
            : 'See every command: diffstudy --help';
    return new CliError(`Unknown command '${word}'.`, hint);
}

const HELP_GROUPS: Array<[string, string[]]> = [
    ['View', ['view', 'history', 'export', 'web']],
    ['Understand', ['explain', 'study', 'diagram', 'quiz', 'ask', 'summary']],
    ['Check', ['check', 'review', 'security-check', 'state-check']],
    ['Library', ['library', 'save']],
    ['AI apps', ['brief', 'suggest', 'skills', 'serve']],
    ['Setup', ['config', 'update', 'harness', 'help']],
];

program
    .name('diffstudy')
    .description('Understand and check code changes: explanations, study guides, diagrams, quizzes, and pre-merge checks.')
    .version(VERSION)
    .showSuggestionAfterError(true)
    .option('-C, --repo <path>', 'Git repository to use (default: $DIFFSTUDY_REPO or the current directory)')
    .hook('preAction', async (_root, actionCommand) => {
        const command = topLevelName(actionCommand);
        const explicit = program.opts().repo as string | undefined;
        const given = explicit || readEnv('DIFFSTUDY_REPO');

        if (command === '' && program.args.length > 0) return;
        if (NO_REPO_COMMANDS.has(command)) {
            try {
                if (given) process.chdir(resolveRepoDir(given));
            } catch {
                // These commands work without a repository.
            }
            return;
        }

        let dir = process.cwd();
        try {
            if (given) {
                dir = resolveRepoDir(given);
                assertGitRepository(dir);
                process.chdir(dir);
                process.env.DIFFSTUDY_REPO = dir;
                if (explicit) setRepoFlag(dir);
            } else if (!OPTIONAL_REPO_COMMANDS.has(command)) {
                assertGitRepository(dir);
            }
        } catch (error) {
            await fail(toUserError(error, { repo: dir, surface: 'cli' }));
        }
    })
    .action(action(async () => {
        if (program.args.length > 0) throw unknownCommandError(program.args);
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
            await needsTerminal('diffstudy (the dashboard)', 'Run `diffstudy --help` to see the one-shot commands.');
        }
        render(<UnifiedDashboard initialTarget={{ kind: 'local' }} />);
    }))
    .addHelpText('after', [
        '',
        'Targets (every command that reads a diff):',
        '  (none)                            local changes, including untracked files',
        '  --staged                          staged changes',
        '  --commit <sha> [--compare <sha>]  one commit, or two',
        '  --base <ref> [--head <ref>]       a branch or pull request, from the merge base',
        '                                    (--direct compares base..head)',
        '',
        'Examples:',
        '  diffstudy                              open the dashboard',
        '  diffstudy explain --commit HEAD',
        '  diffstudy check --base main            review plus the checks the diff needs, with a verdict',
        '  diffstudy ask "can this race?"',
        '  diffstudy study --base main --open     study guide, saved to the library',
        '  diffstudy brief check --base main      let your AI app do it with its own model',
    ].join('\n'));

program.configureHelp({
    formatHelp(cmd, helper) {
        const base = Help.prototype.formatHelp.call(helper, cmd, helper);
        const start = base.indexOf('Commands:\n');
        if (cmd !== program || start === -1) return base;

        const termWidth = helper.padWidth(cmd, helper);
        const helpWidth = helper.helpWidth ?? 80;
        const commands = new Map(helper.visibleCommands(cmd).map((sub) => [sub.name(), sub]));
        const item = (sub: Command) => `  ${helper.wrap(
            `${helper.subcommandTerm(sub).padEnd(termWidth + 2)}${helper.subcommandDescription(sub)}`,
            helpWidth - 2,
            termWidth + 2,
        ).replace(/\n/g, '\n  ')}`;
        const grouped = new Set(HELP_GROUPS.flatMap(([, names]) => names));
        const sections = HELP_GROUPS
            .map(([title, names]) => [title, names.filter((name) => commands.has(name))] as const)
            .filter(([, names]) => names.length > 0)
            .map(([title, names]) => [`${title}:`, ...names.map((name) => item(commands.get(name)!))].join('\n'));
        const other = [...commands.keys()].filter((name) => !grouped.has(name));
        if (other.length > 0) sections.push(['Other:', ...other.map((name) => item(commands.get(name)!))].join('\n'));
        return `${base.slice(0, start)}${sections.join('\n\n')}\n`;
    },
});

// View

addTargetOptions(
    program
        .command('view')
        .description('Open the interactive dashboard on a diff (bare `diffstudy` does the same for local changes)'),
)
    .addHelpText('after', '\nExamples:\n  diffstudy view --staged\n  diffstudy view --base main')
    .action(action(async (options: TargetFlags) => {
        const target = parseTarget(options, 'cli');
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
            await needsTerminal('diffstudy view', `For plain output use: ${cliCommand('export --format terminal', target)}`);
        }
        if (target.kind === 'commit' || target.kind === 'branch') await loadTarget(options, { allowEmpty: true });
        render(<UnifiedDashboard initialTarget={target} />);
    }));

program
    .command('history')
    .description('List recent commits')
    .option('-n, --number <count>', 'How many commits', (value) => parseCount(value, { min: 1 }), 10)
    .option('--json', 'Print JSON')
    .action(action(async (options: { number: number; json?: boolean }) => {
        const commits = await new GitExtractor(process.cwd()).getCommitHistory(options.number);
        if (options.json) {
            console.log(JSON.stringify(commits, null, 2));
            return;
        }
        for (const commit of commits) {
            console.log(`${chalk.yellow(commit.hash.slice(0, 7))} ${chalk.gray(new Date(commit.date).toLocaleDateString())} ${commit.message.split('\n')[0]} ${chalk.gray(`(${commit.author})`)}`);
        }
    }));

addTargetOptions(
    program
        .command('export')
        .description('Print a diff as Markdown, JSON, or terminal text'),
)
    .addOption(new Option('-f, --format <format>', 'Output format').choices(['markdown', 'json', 'terminal']).default('markdown'))
    .action(action(async (options: TargetFlags & { format: 'markdown' | 'json' | 'terminal' }) => {
        const { diffs } = await loadTarget(options);
        const formatter = new DiffFormatter();
        if (options.format === 'json') console.log(formatter.toJSON(diffs));
        else if (options.format === 'terminal') console.log(formatter.toTerminal(diffs));
        else console.log(formatter.toMarkdown(diffs));
    }));

program
    .command('web')
    .description('Open the web UI in your browser')
    .option('-p, --port <port>', 'Port for the web server', String(DEFAULT_WEB_PORT))
    .action(action(async (options: { port: string }) => {
        const port = parsePort(options.port, DEFAULT_WEB_PORT);
        console.error(chalk.cyan('Starting the DiffStudy web UI...'));
        const { startAPIServer } = await import('../api/server');
        // The server moves to the next port when this one is taken.
        const server = await startAPIServer(port);
        openInBrowser(`http://localhost:${server.port}`);
    }));

// Understand

addModelOptions(
    program
        .command('explain')
        .description('Explain what changed and why, in the terminal'),
)
    .option('--save', 'Save the explanation to the library')
    .option('-o, --out <path>', 'Write the explanation to this file')
    .addHelpText('after', '\nExamples:\n  diffstudy explain\n  diffstudy explain --commit HEAD\n  diffstudy explain --base main --print-prompt | pbcopy')
    .action(action(async (options: ModelOptions) => {
        const loaded = await loadTarget(options);
        const prompt = budgetedPrompt(loaded.diffs, createExplainPrompt);
        if (options.printPrompt) {
            printPrompt(SYSTEM_PROMPT, prompt);
            return;
        }
        const config = await requireProvider(cliCommand('brief study', loaded.target));
        const result = await chatOnce(config, `Explaining ${loaded.subject}`, prompt);
        console.log(result.content);
        saveMarkdown('explain', result.content, loaded, config, options);
        printProvenance(config, result);
        console.error(chalk.gray(`\nGo deeper: ${getFollowUpSkills().map((entry) => cliCommand(entry.name, loaded.target)).join(' · ')}`));
    }));

addModelOptions(
    program
        .command('study')
        .description('Study guide: walkthrough, examples, diagrams, and a short quiz (HTML, saved to the library)'),
)
    .addOption(new Option('--format <format>', 'Output format').choices(['html', 'markdown', 'notion']).default('html'))
    .option('--focus <text>', 'A question or area to center the guide on')
    .option('--open', 'Open the guide when it is ready')
    .option('--save', 'With --format markdown or notion: save to the library')
    .option('-o, --out <path>', 'Write to this file instead of the library')
    .addHelpText('after', '\nExamples:\n  diffstudy study --open\n  diffstudy study --base main --focus "the retry logic"')
    .action(action((options: ModelOptions) => runSkillCommand(requireSkill('study'), options)));

addModelOptions(
    program
        .command('diagram')
        .description('Visual diagram: an interactive picture of how the change works (HTML, saved to the library)'),
)
    .addOption(new Option('--theme <theme>', 'Color theme').choices(['light', 'dark']).default('light'))
    .addOption(new Option('--format <format>', 'Output format').choices(['html', 'markdown']).default('html'))
    .option('--focus <text>', 'A flow or question to center the diagram on')
    .option('--open', 'Open the diagram when it is ready')
    .option('--save', 'With --format markdown: save to the library')
    .option('-o, --out <path>', 'Write to this file instead of the library')
    .addHelpText('after', '\nExamples:\n  diffstudy diagram --open\n  diffstudy diagram --commit HEAD --theme dark')
    .action(action((options: ModelOptions) => runSkillCommand(requireSkill('diagram'), options)));

addModelOptions(
    program
        .command('quiz')
        .description('Quiz me: one question at a time until you know the change'),
)
    .option('--focus <text>', 'A topic or learning goal')
    .option('--once', 'Ask the first question and stop')
    .action(action((options: ModelOptions) => runSkillCommand(requireSkill('quiz'), options)));

addModelOptions(
    program
        .command('ask')
        .argument('<question...>', 'Your question, in your own words')
        .description('Ask about a diff; questions like "is this safe?" or "quiz me" run the matching skill'),
)
    .option('--save', 'Save a Markdown answer to the library')
    .option('--open', 'Open an HTML result when it is ready')
    .addHelpText('after', '\nExamples:\n  diffstudy ask "why was the cache key changed?"\n  diffstudy ask "is this safe to merge?" --base main\n  diffstudy ask "draw how this works" --commit HEAD')
    .action(action(async (words: string[], options: ModelOptions) => {
        const question = words.join(' ').trim();
        const route = routeQuestion(question);
        if (route?.kind === 'check') return runCheckCommand(options, { matched: route.matched });
        if (route?.kind === 'skill') return runSkillCommand(route.entry, { ...options, focus: question }, { matched: route.matched });

        const loaded = await loadTarget(options);
        const prompt = budgetedPrompt(loaded.diffs, (diffs) => createQuestionPrompt(diffs, question));
        if (options.printPrompt) {
            printPrompt(SYSTEM_PROMPT, prompt);
            return;
        }
        const config = await requireProvider(formatBriefCommand('explain-diff', loaded.target, { repoArg: getRepoFlag(), focus: question }));
        const result = await chatOnce(config, 'Thinking', prompt);
        console.log(result.content);
        saveMarkdown('explain', result.content, loaded, config, { ...options, focus: question });
        printProvenance(config, result);
    }));

addModelOptions(
    program
        .command('summary')
        .description('Two or three sentences on what changed'),
)
    .action(action(async (options: ModelOptions) => {
        const loaded = await loadTarget(options);
        const prompt = budgetedPrompt(loaded.diffs, createSummaryPrompt);
        if (options.printPrompt) {
            printPrompt(SYSTEM_PROMPT, prompt);
            return;
        }
        const config = await requireProvider();
        const result = await chatOnce(config, `Summarizing ${loaded.subject}`, prompt);
        console.log(result.content);
        printProvenance(config, result);
    }));

// Check

addModelOptions(
    program
        .command('check')
        .description('Pre-merge check: code review plus the security and state checks the diff needs, ending with a verdict'),
)
    .option('--all', 'Run every check even when the diff shows no sign of needing it')
    .option('--save', 'Save the report to the library')
    .option('-o, --out <path>', 'Write the report to this file')
    .option('--json', 'Print JSON')
    .addHelpText('after', '\nExamples:\n  diffstudy check\n  diffstudy check --base main --save\n  diffstudy check --staged --json')
    .action(action((options: ModelOptions) => runCheckCommand(options)));

addModelOptions(
    program
        .command('review')
        .description('Code review only, by severity'),
)
    .option('--save', 'Save the review to the library')
    .option('-o, --out <path>', 'Write the review to this file')
    .action(action(async (options: ModelOptions) => {
        const loaded = await loadTarget(options);
        const prompt = budgetedPrompt(loaded.diffs, createReviewPrompt);
        if (options.printPrompt) {
            printPrompt(SYSTEM_PROMPT, prompt);
            return;
        }
        const config = await requireProvider(cliCommand('brief check', loaded.target));
        const result = await chatOnce(config, `Reviewing ${loaded.subject}`, prompt);
        console.log(result.content);
        saveMarkdown('review', result.content, loaded, config, options);
        printProvenance(config, result);
    }));

for (const name of ['security-check', 'state-check']) {
    const entry = requireSkill(name);
    addModelOptions(
        program
            .command(entry.name)
            .description(`${entry.label}: ${entry.summary.charAt(0).toLowerCase()}${entry.summary.slice(1)}`),
    )
        .option('--focus <text>', entry.id === 'security-audit' ? 'A boundary or concern to focus on' : 'A workflow or invariant to focus on')
        .option('--save', 'Save the report to the library')
        .option('-o, --out <path>', 'Write the report to this file')
        .action(action((options: ModelOptions) => runSkillCommand(entry, options)));
}

// Library, AI apps

registerLibraryCommands(program);
registerAgentCommands(program);

program
    .command('serve')
    .description('Run DiffStudy as an MCP server (stdio or HTTP) or a REST API server')
    .option('--mcp', 'MCP server over stdio, for AI apps')
    .option('--mcp-http', 'Stateless Streamable-HTTP MCP server')
    .option('--api', 'REST API server (also serves the web UI)')
    .option('-p, --port <port>', `Port for --api (default ${DEFAULT_WEB_PORT}) or --mcp-http (default 3333)`)
    .action(action(async (options: { mcp?: boolean; mcpHttp?: boolean; api?: boolean; port?: string }) => {
        const repo = getRepoFlag();
        if (options.mcp) {
            console.error(chalk.cyan('Starting the MCP server (stdio)...'));
            const { startMCPServer } = await import('../mcp/server');
            await startMCPServer({ repo });
        } else if (options.mcpHttp) {
            const { startMCPHttpServer } = await import('../mcp/http');
            await startMCPHttpServer(parsePort(options.port, 3333), { defaultRepo: repo });
        } else if (options.api) {
            const { startAPIServer } = await import('../api/server');
            await startAPIServer(parsePort(options.port, DEFAULT_WEB_PORT));
        } else {
            console.error([
                'Choose a server:',
                '  diffstudy serve --mcp        MCP over stdio, for AI apps',
                '  diffstudy serve --mcp-http   Streamable-HTTP MCP',
                '  diffstudy serve --api        REST API and web UI',
            ].join('\n'));
            await exitWith(1);
        }
    }));

// Setup

function formatAge(checkedAt: string): string {
    const seconds = Math.max(0, Math.round((Date.now() - Date.parse(checkedAt)) / 1000));
    return seconds < 60 ? `${seconds}s ago` : `${Math.round(seconds / 60)}m ago`;
}

function printHarnessTable(snapshots: HarnessSnapshot[], selected: string): void {
    const nameWidth = Math.max(...snapshots.map((s) => s.displayName.length));
    const versionWidth = Math.max(7, ...snapshots.map((s) => (s.version ?? '').length));
    for (const snapshot of snapshots) {
        const icon = snapshot.status === 'ready' ? chalk.green('✓') : snapshot.status === 'warning' ? chalk.yellow('!') : snapshot.installed ? chalk.red('✗') : chalk.gray('○');
        const color = snapshot.status === 'ready' ? chalk.white : snapshot.installed ? chalk.yellow : chalk.gray;
        const marker = snapshot.id === selected ? chalk.cyan('  ← selected') : '';
        console.log(`  ${icon} ${color(snapshot.displayName.padEnd(nameWidth))}  ${chalk.gray((snapshot.version ?? '-').padEnd(versionWidth))}  ${describeAuth(snapshot)}${marker}`);
        if (snapshot.status !== 'ready' && snapshot.message) console.log(chalk.gray(`      ${snapshot.message}`));
    }
}

function describeProvider(config: Config): string {
    if (config.providerSource === 'default') return 'none yet';
    if (config.providerSource === 'detected') return `${config.provider} (from ${getProviderEnvKey(config.provider)})`;
    return config.provider;
}

program
    .command('config')
    .description('Choose the AI provider DiffStudy uses (interactive), or show the setup with --status')
    .option('--status', 'Show the provider and every installed coding-agent CLI')
    .option('--refresh', 'With --status: re-check every CLI instead of using recent results')
    .option('--json', 'With --status: print JSON')
    .action(action(async (options: { status?: boolean; refresh?: boolean; json?: boolean }) => {
        if (!options.status && !options.json && !options.refresh) {
            if (!process.stdin.isTTY || !process.stdout.isTTY) {
                await needsTerminal('diffstudy config', 'See the current setup with `diffstudy config --status`.');
            }
            render(<ConfigWizard />);
            return;
        }

        const config = loadConfig();
        const harnesses = await getHarnessSnapshots({ refresh: !!options.refresh });
        const selected = harnesses.find((snapshot) => snapshot.id === config.provider);
        const available = selected ? selected.status !== 'error' : isLLMAvailable(config);

        if (options.json) {
            console.log(JSON.stringify({ provider: config.provider, providerSource: config.providerSource, model: config.model, useCLI: config.useCLI, llmAvailable: available, harnesses }, null, 2));
            return;
        }

        console.log(chalk.cyan('DiffStudy configuration\n'));
        console.log(`Provider: ${config.providerSource === 'default' ? chalk.gray('none yet') : chalk.yellow(describeProvider(config))}`);
        if (config.providerSource !== 'default') console.log(`Model:    ${chalk.gray(config.model || 'the first one the provider lists')}`);
        console.log(`Ready:    ${available ? chalk.green('yes') : chalk.red('no')}`);

        if (harnesses.length > 0) {
            const oldest = harnesses.reduce((min, s) => (s.checkedAt < min ? s.checkedAt : min), harnesses[0].checkedAt);
            console.log(chalk.cyan('\nCoding-agent CLIs') + chalk.gray(` (checked ${formatAge(oldest)}; --refresh to re-check)`));
            printHarnessTable(harnesses, config.provider);
        }

        if (!available) {
            console.log(`\n${chalk.yellow(formatUnavailable(noticeFromSnapshots(harnesses, config), { surface: 'cli' }))}`);
            console.log(chalk.gray('Briefs need no provider: your AI app does the work with `diffstudy brief <name>`.'));
        } else if (!config.useCLI && harnesses.some((snapshot) => snapshot.status === 'ready')) {
            console.log(chalk.gray('\nTo use one of the ready CLIs instead: diffstudy config'));
        }
    }));

function compareVersions(a: string, b: string): number {
    const left = a.split('.').map(Number);
    const right = b.split('.').map(Number);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const diff = (left[i] || 0) - (right[i] || 0);
        if (diff !== 0) return Math.sign(diff);
    }
    return 0;
}

program
    .command('update')
    .description('Check for a newer DiffStudy release')
    .option('--json', 'Print JSON')
    .action(action(async (options: { json?: boolean }) => {
        const latest = await withSpinner('Checking for updates', () => getLatestRelease());
        if (!latest?.version) {
            throw new CliError(`Could not check for updates (offline, or no releases yet). You have v${VERSION}.`, 'Releases: https://github.com/lertsoft/DiffStudy/releases');
        }
        const info = {
            currentVersion: VERSION,
            latestVersion: latest.version,
            updateAvailable: compareVersions(latest.version, VERSION) > 0,
            releaseUrl: latest.url,
            releaseNotes: latest.notes,
            publishedAt: latest.publishedAt,
        };
        console.log(options.json ? JSON.stringify(info, null, 2) : formatUpdateMessage(info));
    }));

registerHarnessCommand(program);

// `diffstudy help [command]`. Commander drops its help command when the root
// has an action, which ours does.
program.helpCommand(true);

/** Every parse error points at the command's help; subcommands reject words they do not take. */
function strictCommands(command: Command, path: string): void {
    command.showHelpAfterError(chalk.gray(`See the options: ${path} --help`));
    for (const sub of command.commands) {
        sub.allowExcessArguments(false);
        strictCommands(sub, `${path} ${sub.name()}`);
    }
}
strictCommands(program, 'diffstudy');

program.configureOutput({
    outputError: (text, write) => write(chalk.red(text)),
});

await program.parseAsync();
