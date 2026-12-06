import { InvalidArgumentError, Option, type Command } from 'commander';
import chalk from 'chalk';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DIFF_BUDGETS,
    GitExtractor,
    describeTarget,
    emptyDiffError,
    findGitRoot,
    formatCliCommand,
    getTargetDiffs,
    parseTarget,
    resolveTargetRefs,
    toUserError,
    type DiffTarget,
    type ParsedDiff,
} from '@diffstudy/shared/git';
import type { DiagramTheme, ExplainDiffFormat } from '@diffstudy/shared/llm';
import {
    SKILL_REGISTRY,
    buildArtifactLabel,
    describeSkillEntry,
    describeSkillNames,
    extractHtmlDocument,
    formatLocalDateTime,
    getDefaultArtifactDir,
    getSkillsBackgroundMode,
    listArtifacts,
    loadSkill,
    readArtifactMetadata,
    requireSkill,
    resolveArtifact,
    resolveSkill,
    saveSkillArtifact,
    suggestSkills,
    writeArtifactMetadata,
    type ArtifactEntry,
} from '@diffstudy/shared/skills';
import { CHECK_BRIEF_ID, buildSkillBrief, formatBriefSummary, writeBriefFile } from '@diffstudy/shared/harness/brief';
import { CHECK_SKILLS } from '@diffstudy/shared/skills/runner';
import {
    MCP_TARGET_IDS,
    defaultSkillTargets,
    getMcpStatus,
    getSkillStatus,
    getSkillTargets,
    installHarnessSkill,
    packHarnessSkill,
    registerMcpServer,
    renderHarnessSkill,
    resolveCliCommand,
    resolveLaunchCommand,
    uninstallHarnessSkill,
    unregisterMcpServer,
    type McpRegisterResult,
    type McpTargetId,
    type SkillInstallResult,
    type SkillTarget,
} from '@diffstudy/shared/harness/install';
import { openInBrowser } from '@diffstudy/shared/harness/open';
import { VERSION } from '@diffstudy/shared/version';

// ---------------------------------------------------------------------------
// Shared CLI plumbing

/** A user-facing failure with a next step, for problems that are not git errors. */
export class CliError extends Error {
    readonly hint?: string;

    constructor(message: string, hint?: string) {
        super(message);
        this.name = 'CliError';
        this.hint = hint;
    }
}

/** Write pending output, then exit; `process.exit` alone can cut off piped stdout. */
export async function exitWith(code: number): Promise<never> {
    await Promise.all([
        new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
        new Promise<void>((resolve) => process.stderr.write('', () => resolve())),
    ]);
    process.exit(code);
}

/** One line plus an optional hint on stderr. Never a stack trace. */
export function printError(error: unknown): void {
    const userError = toUserError(error, { surface: 'cli' });
    console.error(chalk.red(`Error: ${userError.message}`));
    const hint = (userError as { hint?: unknown }).hint;
    if (typeof hint === 'string' && hint) console.error(chalk.gray(hint));
}

export function fail(error: unknown): Promise<never> {
    printError(error);
    return exitWith(1);
}

/** Wrap a command action so every failure is reported through `printError`. */
export function action<A extends unknown[]>(fn: (...args: A) => unknown): (...args: A) => Promise<void> {
    return async (...args: A) => {
        try {
            await fn(...args);
        } catch (error) {
            await fail(error);
        }
    };
}

let repoFlag: string | undefined;

/** Remember the repository the user passed with `-C`, so printed follow-ups carry it. */
export function setRepoFlag(dir: string | undefined): void {
    repoFlag = dir;
}

/** `-C <repo>` as given (resolved to an absolute path), or undefined when it was not passed. */
export function getRepoFlag(): string | undefined {
    return repoFlag;
}

export function currentRepoDir(): string {
    return findGitRoot(process.cwd()) ?? process.cwd();
}

/** `diffstudy [-C repo] <command> [target flags]`. */
export function cliCommand(command: string, target: DiffTarget): string {
    return formatCliCommand(command, target, repoFlag);
}

export interface TargetFlags {
    staged?: boolean;
    commit?: string;
    compare?: string;
    base?: string;
    head?: string;
    direct?: boolean;
    project?: boolean;
}

/** The one set of target flags every diff-reading command takes. */
export function addTargetOptions(command: Command, options: { project?: boolean } = {}): Command {
    command
        .option('--staged', 'Staged changes (index vs HEAD)')
        .option('--commit <sha>', 'One commit')
        .option('--compare <sha>', 'With --commit: a newer commit to compare against (commit..compare)')
        .option('--base <ref>', 'A branch or pull request: compare <ref>...HEAD from the merge base')
        .option('--head <ref>', 'With --base: the branch to compare (default HEAD)')
        .option('--direct', 'With --base: compare base..head directly instead of from the merge base');
    if (options.project) command.option('--project', 'The whole project as it is today (no diff)');
    return command;
}

export interface LoadedTarget {
    /** As the user typed it, for printing follow-up commands. */
    target: DiffTarget;
    /** Refs resolved to short SHAs, for names and scopes. */
    resolved: DiffTarget;
    diffs: ParsedDiff[];
    /** "Commit a1b2c3d", "Branch main...HEAD". */
    scope: string;
    /** The scope mid-sentence: "commit a1b2c3d", "local changes". */
    subject: string;
    repoDir: string;
    project: string;
    extractor: GitExtractor;
}

/** Validate the target flags and load the diff. Empty diffs are errors unless `allowEmpty`. */
export async function loadTarget(flags: TargetFlags, options: { allowEmpty?: boolean } = {}): Promise<LoadedTarget> {
    const target = parseTarget(flags, 'cli');
    const repoDir = currentRepoDir();
    const extractor = new GitExtractor(repoDir);
    const diffs = await getTargetDiffs(extractor, target, 'cli');
    if (target.kind !== 'project' && diffs.length === 0 && !options.allowEmpty) throw emptyDiffError(target, 'cli');
    const resolved = await resolveTargetRefs(extractor, target);
    const scope = describeTarget(resolved).scope;
    return {
        target,
        resolved,
        diffs,
        scope,
        subject: `${scope.charAt(0).toLowerCase()}${scope.slice(1)}`,
        repoDir,
        project: path.basename(repoDir) || 'project',
        extractor,
    };
}

/** "Saved to library" lines, identical wherever a result is saved. */
export function formatSavedLines(savedPath: string, inLibrary = true): string[] {
    return inLibrary
        ? [`Saved to library: ${savedPath}`, 'Open it: diffstudy library --open latest']
        : [`Saved to ${savedPath}`];
}

export function parseCount(value: string, options: { min: number }): number {
    const count = Number(value);
    if (!Number.isInteger(count) || count < options.min) {
        throw new InvalidArgumentError(`Use a whole number of ${options.min} or more.`);
    }
    return count;
}

function resolveLibrarySkill(input: string): string {
    const normalized = input.trim().toLowerCase();
    if (normalized === CHECK_BRIEF_ID || normalized === 'review') return normalized;
    const entry = resolveSkill(input);
    if (!entry) throw new CliError(`Unknown skill '${input}'.`, `Use one of: ${describeSkillNames()}, or check.`);
    return entry.id;
}

function expandHome(input: string): string {
    return input.replace(/^~(?=$|[\\/])/, os.homedir());
}

// ---------------------------------------------------------------------------
// Library

function printLibraryTable(entries: ArtifactEntry[]): void {
    // The file name is the reference everywhere (Web, MCP, here), so it is the highlighted column.
    const rows = entries.map((entry) => [
        formatLocalDateTime(entry.modifiedAt),
        entry.label,
        entry.project ?? '-',
        entry.name,
    ]);
    const header = ['Date', 'Label', 'Project', 'File'];
    const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
    const pad = (cells: string[]) => cells.slice(0, -1).map((cell, column) => cell.padEnd(widths[column])).join('  ');
    console.log(chalk.gray(`${pad(header)}  ${header[header.length - 1]}`));
    for (const row of rows) {
        console.log(`${pad(row)}  ${chalk.yellow(row[row.length - 1])}`);
    }
}

function registerLibraryCommands(program: Command): void {
    program
        .command('library')
        .description('List saved results, newest first, or open one')
        .option('--skill <name>', `Only results from one skill: ${describeSkillNames()}, or check`)
        .option('--project <name>', 'Only results for one project (its folder name)')
        .option('-n, --number <count>', 'How many to show (0 = all)', (value) => parseCount(value, { min: 0 }), 20)
        .option('--open <which>', 'Open one: latest (newest matching the filters), a file name, an artifact:// link, or a path')
        .option('--json', 'Print JSON')
        .addHelpText('after', '\nExamples:\n  diffstudy library\n  diffstudy library --skill diagram --project api\n  diffstudy library --open latest')
        .action(action((options: { skill?: string; project?: string; number: number; open?: string; json?: boolean }) => {
            const library = getDefaultArtifactDir();
            const skill = options.skill ? resolveLibrarySkill(options.skill) : undefined;
            const filters = [options.skill && `--skill ${options.skill}`, options.project && `--project ${options.project}`].filter(Boolean).join(' ');

            if (options.open) {
                const ref = options.open.trim();
                if (/^\d+$/.test(ref)) {
                    throw new CliError(`'${ref}' is a list position, not a saved result.`, 'Pass its file name from `diffstudy library`, or latest.');
                }
                const entry = filters && ref === 'latest'
                    ? listArtifacts({ limit: 1, skill, project: options.project })[0] ?? null
                    : resolveArtifact(expandHome(ref), library);
                if (!entry) {
                    throw new CliError(`No saved result matches '${options.open}'.`, 'See what is there with `diffstudy library`.');
                }
                console.log(entry.path);
                openInBrowser(entry.path);
                return;
            }

            const entries = listArtifacts({ limit: options.number, skill, project: options.project });
            if (options.json) {
                console.log(JSON.stringify(entries.map((entry) => ({ ...entry, modifiedAt: entry.modifiedAt.toISOString() })), null, 2));
                return;
            }
            if (entries.length === 0) {
                if (filters) {
                    console.log(`No saved results match ${filters}. Run \`diffstudy library\` to see everything.`);
                } else {
                    console.log('Your library is empty.');
                    console.log('Study guides and diagrams are saved here automatically; reports are saved with --save.');
                    console.log(chalk.gray(`Library folder: ${library}`));
                }
                return;
            }

            printLibraryTable(entries);
            console.log(chalk.gray(`\nLibrary folder: ${library}`));
            console.log(chalk.gray(`Open one: diffstudy library ${filters ? `${filters} ` : ''}--open <file|latest>`));
        }));

    program
        .command('save [file]')
        .description('Save a result (HTML or Markdown) to the library; reads stdin when no file is given')
        .option('--skill <name>', `What produced it: ${describeSkillNames()}, or check`)
        .option('--label <text>', 'Short subject for the file name, e.g. api-local-changes')
        .option('--scope <text>', 'What it covers, e.g. "Branch main...feature"')
        .option('--focus <text>', 'The question it answers')
        .option('--open', 'Open the saved file')
        .addHelpText('after', '\nExamples:\n  diffstudy save /tmp/guide.html --skill study\n  cat report.md | diffstudy save --skill security-check')
        .action(action(async (file: string | undefined, options: { skill?: string; label?: string; scope?: string; focus?: string; open?: boolean }) => {
            const library = path.resolve(getDefaultArtifactDir());
            const source = file ? path.resolve(expandHome(file)) : undefined;
            const repo = findGitRoot(process.cwd()) ?? undefined;
            const project = repo ? path.basename(repo) : undefined;
            const skillId = options.skill ? resolveLibrarySkill(options.skill) : undefined;
            let saved: string;

            if (source && path.dirname(source) === library) {
                if (!fs.existsSync(source)) throw new CliError(`File not found: ${source}`);
                saved = source;
                if (!readArtifactMetadata(source)) {
                    if (!skillId) throw new CliError('Pass --skill so the library knows what this is.', `Use one of: ${describeSkillNames()}, or check.`);
                    writeArtifactMetadata(source, { skill: skillId, label: options.label, repo, project, scope: options.scope, focus: options.focus, source: 'agent', createdAt: new Date().toISOString() });
                }
            } else {
                if (source && !fs.existsSync(source)) throw new CliError(`File not found: ${source}`);
                if (!skillId) throw new CliError('Pass --skill so the library knows what this is.', `Use one of: ${describeSkillNames()}, or check.`);
                const raw = source ? fs.readFileSync(source, 'utf-8') : await Bun.stdin.text();
                if (!raw.trim()) throw new CliError('Nothing to save: the input is empty.');
                const ext = source ? path.extname(source).toLowerCase() : '';
                const html = extractHtmlDocument(raw);
                const isHtml = ext === '.html' || ext === '.htm' || (ext !== '.md' && html !== null);
                const label = options.label
                    ?? buildArtifactLabel(project ?? 'project', source ? path.basename(source, path.extname(source)) : 'result', options.focus);
                saved = saveSkillArtifact({
                    skillId,
                    label,
                    ...(isHtml ? { html: html ?? raw } : { content: raw, extension: 'md' }),
                    metadata: { repo, project, scope: options.scope, focus: options.focus, source: 'agent' },
                });
            }

            console.log(formatSavedLines(saved).join('\n'));
            if (options.open) openInBrowser(saved);
        }));
}

// ---------------------------------------------------------------------------
// For AI apps: brief, suggest, skills

function registerAgentCommands(program: Command): void {
    addTargetOptions(
        program
            .command('brief <skill>')
            .description('Write a brief so your AI app builds the result with its own model (DiffStudy calls no model)'),
        { project: true },
    )
        .addOption(new Option('--format <format>', 'study: html, markdown or notion; diagram: html or markdown').choices(['html', 'markdown', 'notion']))
        .addOption(new Option('--theme <theme>', 'diagram: light or dark').choices(['light', 'dark']))
        .option('--focus <text>', 'The question or area to center the result on')
        .option('--max-diff-lines <n>', 'Diff lines to inline before leaving files out (0 = no limit)', (value) => parseCount(value, { min: 0 }), DIFF_BUDGETS.brief)
        .option('--stdout', 'Print the whole brief instead of writing it to a file')
        .option('--all', 'check: include every audit, even when the diff shows no sign of needing it')
        .option('--include <checks>', 'check: audits to include anyway, comma-separated (security-check,state-check)', (value: string, previous: string[] = []) => [
            ...previous,
            ...value.split(',').map((part) => part.trim()).filter(Boolean),
        ])
        .addHelpText('after', [
            '',
            `Skills: ${describeSkillNames()}, or check (review plus the audits the diff needs, with a verdict).`,
            '',
            'Examples:',
            '  diffstudy brief study --base main',
            '  diffstudy brief check --staged',
            '  diffstudy brief diagram --project --focus "request routing"',
        ].join('\n'))
        .action(action(async (skill: string, options: TargetFlags & {
            format?: ExplainDiffFormat;
            theme?: DiagramTheme;
            focus?: string;
            maxDiffLines: number;
            stdout?: boolean;
            all?: boolean;
            include?: string[];
        }) => {
            const isCheck = skill.trim().toLowerCase() === CHECK_BRIEF_ID;
            if (!isCheck && !resolveSkill(skill)) {
                throw new CliError(`Unknown skill '${skill}'.`, `Use one of: ${describeSkillNames()}, or check.`);
            }
            if (!isCheck && (options.all || options.include?.length)) {
                throw new CliError('--all and --include only apply to brief check.', `Try: ${cliCommand('brief check', parseTarget(options, 'cli'))} --all`);
            }
            const include = options.all ? [...CHECK_SKILLS] : (options.include ?? []).map((value) => {
                const id = resolveSkill(value)?.id;
                if (!id || !CHECK_SKILLS.includes(id)) {
                    throw new CliError(`'${value}' is not one of Check's audits.`, 'Use security-check or state-check, or --all for both.');
                }
                return id;
            });
            const loaded = await loadTarget(options);
            const commitSubject = loaded.resolved.kind === 'commit' && !loaded.resolved.compare
                ? await loaded.extractor.getCommitSubject(loaded.resolved.commit) ?? undefined
                : undefined;

            const brief = buildSkillBrief({
                skillId: skill,
                repoDir: loaded.repoDir,
                target: loaded.resolved,
                diffs: loaded.target.kind === 'project' ? undefined : loaded.diffs,
                format: options.format,
                theme: options.theme,
                focus: options.focus,
                commitSubject,
                maxDiffLines: options.maxDiffLines,
                delivery: 'cli',
                include,
            });

            if (options.stdout) {
                console.log(brief.text);
                return;
            }
            console.log(formatBriefSummary(brief, writeBriefFile(brief), loaded.target, {
                repoArg: getRepoFlag(),
                format: options.format,
                theme: options.theme,
                maxDiffLines: options.maxDiffLines,
            }));
        }));

    addTargetOptions(
        program
            .command('suggest')
            .description('Which skills this diff calls for, with evidence (no model call)'),
    )
        .option('--json', 'Print JSON')
        .action(action(async (options: TargetFlags & { json?: boolean }) => {
            const { target, diffs, scope, subject } = await loadTarget(options);
            const mode = getSkillsBackgroundMode();
            const suggestions = suggestSkills(diffs, mode === 'off' ? 'suggest' : mode).map((suggestion) => {
                const name = resolveSkill(suggestion.skillId)?.name ?? suggestion.skillId;
                return {
                    ...suggestion,
                    name,
                    run: cliCommand(name, target),
                    brief: cliCommand(`brief ${name}`, target),
                };
            });

            if (options.json) {
                console.log(JSON.stringify({ scope, suggestions }, null, 2));
                return;
            }
            if (suggestions.length === 0) {
                console.log(`Nothing in ${subject} calls for a specific skill.`);
                console.log(`Explain it: ${cliCommand('explain', target)}`);
                console.log(`For your AI app: ${cliCommand('brief study', target)}`);
                return;
            }
            console.log(`Suggested for ${subject}:\n`);
            for (const s of suggestions) {
                console.log(`${s.icon} ${chalk.bold(s.label)}: ${s.reason}`);
                if (s.evidence.length > 0) console.log(chalk.gray(`  Evidence: ${s.evidence.join(', ')}`));
                console.log(`  Run: ${s.run}`);
                console.log(`  For your AI app: ${s.brief}`);
            }
        }));

    program
        .command('skills [name]')
        .description('List the skills, or show one')
        .option('--raw', 'With a name: print the skill\'s SKILL.md')
        .option('--json', 'Print JSON')
        .action(action((name: string | undefined, options: { raw?: boolean; json?: boolean }) => {
            if (name) {
                const entry = requireSkill(name);
                const skill = loadSkill(entry.id);
                if (options.raw) {
                    console.log(skill.raw);
                    return;
                }
                if (options.json) {
                    console.log(JSON.stringify({ ...describeSkillEntry(entry), skillFile: skill.skillFile, references: skill.references }, null, 2));
                    return;
                }
                console.log(`${entry.icon} ${chalk.bold(entry.label)}`);
                console.log(entry.summary);
                console.log('');
                console.log(`Run it:          diffstudy ${entry.name}   (slash command: ${entry.command})`);
                console.log(`For your AI app: diffstudy brief ${entry.name}`);
                console.log(chalk.gray(`Id: ${entry.id} · Output: ${entry.output === 'html' ? 'HTML, saved to the library' : entry.artifactKind ? 'Markdown' : 'conversation'}`));
                console.log(chalk.gray(`Skill file: ${skill.skillFile}`));
                if (skill.references.length > 0) console.log(chalk.gray(`References: ${skill.references.join(', ')}`));
                return;
            }

            if (options.json) {
                console.log(JSON.stringify(SKILL_REGISTRY.map(describeSkillEntry), null, 2));
                return;
            }
            const rows = SKILL_REGISTRY.map((entry) => [entry.label, `diffstudy ${entry.name}`, entry.id, entry.summary]);
            const header = ['Skill', 'Command', 'Id', 'What you get'];
            const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
            const line = (cells: string[]) => cells.map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column]))).join('  ');
            console.log(chalk.gray(line(header)));
            for (const row of rows) console.log(line(row));
            console.log(chalk.gray('\nAlso: diffstudy check (review plus the checks the diff needs, with a verdict) and diffstudy ask "<question>".'));
            console.log(chalk.gray('Details: diffstudy skills <name> · For your AI app: diffstudy brief <name>'));
        }));
}

// ---------------------------------------------------------------------------
// Setup: harness

const DONE_VERBS: Record<string, string> = {
    installed: 'installed',
    updated: 'updated',
    linked: 'linked',
    registered: 'registered',
    removed: 'removed',
    unchanged: 'unchanged',
    missing: 'not there',
    'not-found': 'not found',
    skipped: 'skipped',
    failed: 'failed',
};

const DRY_VERBS: Record<string, string> = {
    ...DONE_VERBS,
    installed: 'would install',
    updated: 'would update',
    linked: 'would link',
    registered: 'would register',
    removed: 'would remove',
};

const ACTION_COLORS: Record<string, (text: string) => string> = {
    installed: chalk.green,
    updated: chalk.green,
    linked: chalk.green,
    registered: chalk.green,
    removed: chalk.yellow,
    unchanged: chalk.gray,
    missing: chalk.gray,
    'not-found': chalk.gray,
    skipped: chalk.yellow,
    failed: chalk.red,
};

function verb(actionName: string, dryRun?: boolean): string {
    const color = ACTION_COLORS[actionName] ?? chalk.white;
    return color((dryRun ? DRY_VERBS : DONE_VERBS)[actionName] ?? actionName);
}

function printSkillResults(results: SkillInstallResult[], dryRun?: boolean) {
    const width = Math.max(...results.map((result) => ((dryRun ? DRY_VERBS : DONE_VERBS)[result.action] ?? result.action).length), 9);
    for (const result of results) {
        const label = (dryRun ? DRY_VERBS : DONE_VERBS)[result.action] ?? result.action;
        const detail = result.detail ? chalk.gray(` ${result.detail}`) : '';
        console.log(`  ${verb(result.action, dryRun)}${' '.repeat(width - label.length)} ${result.target.label}: ${result.path}${detail}`);
    }
}

function printMcpResults(results: McpRegisterResult[], dryRun?: boolean) {
    const width = Math.max(...results.map((result) => ((dryRun ? DRY_VERBS : DONE_VERBS)[result.action] ?? result.action).length), 10);
    for (const result of results) {
        const label = (dryRun ? DRY_VERBS : DONE_VERBS)[result.action] ?? result.action;
        const detail = result.detail ? chalk.gray(` ${result.detail}`) : '';
        console.log(`  ${verb(result.action, dryRun)}${' '.repeat(width - label.length)} ${result.label}${detail}`);
    }
}

function parseList<T extends string>(value: string, allowed: readonly T[], what: string): T[] {
    const ids = value.split(',').map((id) => id.trim()).filter(Boolean);
    const unknown = ids.filter((id) => !allowed.includes(id as T));
    if (unknown.length > 0) {
        throw new CliError(`Unknown ${what}: ${unknown.join(', ')}.`, `Choose from ${allowed.join(', ')}.`);
    }
    return ids as T[];
}

function chooseSkillTargets(options: { target?: string; dir?: string }, all: SkillTarget[], useDefaults: boolean): SkillTarget[] {
    const chosen = options.target
        ? parseList(options.target, all.map((t) => t.id as 'agents' | 'claude-code' | 'cursor'), 'target').map((id) => all.find((t) => t.id === id)!)
        : useDefaults ? defaultSkillTargets(all) : all;
    if (options.dir) {
        chosen.push({ id: 'custom', label: 'Custom directory', skillsDir: path.resolve(expandHome(options.dir)), detected: true });
    }
    return chosen;
}

function defaultPackPath(): string {
    return path.join(path.dirname(getDefaultArtifactDir()), 'diffstudy-skill.zip');
}

function installedSkill(): string {
    return renderHarnessSkill({ version: VERSION, cliCommand: resolveCliCommand(resolveLaunchCommand()) });
}

function mcpOnlySkill(): string {
    return renderHarnessSkill({ version: VERSION, variant: 'mcp' });
}

function registerHarnessCommand(program: Command): void {
    const harness = program
        .command('harness')
        .description('Let Claude Code, Codex, Cursor, Claude Desktop and other AI apps use DiffStudy');

    harness
        .command('install')
        .description('Install the diffstudy skill into your AI apps (and optionally register the MCP server)')
        .option('-t, --target <ids>', 'Skill targets, comma-separated: agents, claude-code, cursor (default: the apps found)')
        .option('--dir <path>', 'Also install into this skills directory, e.g. a project\'s .claude/skills')
        .option('--mcp [apps]', `Also register the MCP server: ${MCP_TARGET_IDS.join(', ')} (default: all found)`)
        .option('--copy', 'Copy the skill into every target instead of symlinking to one copy')
        .option('--force', 'Replace an existing skill or MCP entry named diffstudy')
        .option('--dry-run', 'Show what would change without writing anything')
        .addHelpText('after', '\nExamples:\n  diffstudy harness install --dry-run\n  diffstudy harness install --mcp claude-desktop')
        .action(action(async (options: { target?: string; dir?: string; mcp?: boolean | string; copy?: boolean; force?: boolean; dryRun?: boolean }) => {
            const launch = resolveLaunchCommand();
            const targets = chooseSkillTargets(options, getSkillTargets(), true);
            const mcpTargets = typeof options.mcp === 'string' ? parseList(options.mcp, MCP_TARGET_IDS, 'MCP app') : undefined;

            console.log(chalk.cyan(`🧩 ${options.dryRun ? 'Dry run: nothing is written' : 'Installing the diffstudy skill'}\n`));
            const results = installHarnessSkill({ targets, content: installedSkill(), force: options.force, dryRun: options.dryRun, copy: options.copy });
            printSkillResults(results, options.dryRun);
            const allSkipped = results.length > 0 && results.every((result) => result.action === 'skipped');

            if (!options.dryRun && !allSkipped) {
                const zip = packHarnessSkill(defaultPackPath(), mcpOnlySkill());
                console.log(chalk.gray(`\n  Claude Desktop / claude.ai: upload ${zip} in Settings → Capabilities → Skills.`));
            }

            let mcpResults: McpRegisterResult[] = [];
            if (options.mcp) {
                console.log(chalk.cyan(`\n🔌 ${options.dryRun ? 'MCP server (dry run)' : 'Registering the MCP server'}: ${[...launch, 'serve', '--mcp'].join(' ')}\n`));
                mcpResults = registerMcpServer({ launch, targets: mcpTargets, force: options.force, dryRun: options.dryRun });
                printMcpResults(mcpResults, options.dryRun);
                if (!options.dryRun) console.log(chalk.gray('\n  Restart apps that were open so they pick up the new server.'));
            } else if (!allSkipped) {
                console.log(chalk.gray('  Apps without a shell (Claude Desktop) also need the MCP server: diffstudy harness install --mcp'));
            }

            const mcpChanged = mcpResults.some((result) => ['registered', 'updated', 'unchanged'].includes(result.action));
            if (allSkipped && !mcpChanged) {
                console.error(chalk.red('\nNothing was installed: every target already has a different skill named diffstudy.'));
                console.error(chalk.gray('Replace it with --force, or pick other targets with --target or --dir.'));
                await exitWith(1);
            }
            if (options.dryRun) {
                console.log(chalk.gray('\nRun it again without --dry-run to apply.'));
                return;
            }
            console.log(chalk.gray('\nTry it: ask your agent to "use diffstudy to explain my changes" or "is this branch safe to merge?".'));
        }));

    harness
        .command('status')
        .description('Show where the diffstudy skill and MCP server are installed')
        .action(action(() => {
            const content = installedSkill();
            const targets = getSkillTargets();
            const statuses = new Map(targets.map((target) => [target.id, getSkillStatus(target.skillsDir, content)]));
            const claudeHasIt = ['current', 'outdated'].includes(statuses.get('claude-code') ?? '');

            console.log(chalk.cyan('🧩 Skill\n'));
            for (const target of targets) {
                const status = statuses.get(target.id)!;
                const color = status === 'current' ? chalk.green : status === 'outdated' ? chalk.yellow : chalk.gray;
                const note = target.id === 'cursor' && status === 'missing' && claudeHasIt
                    ? chalk.gray(' (covered: Cursor also reads ~/.claude/skills)')
                    : !target.detected && status === 'missing' ? chalk.gray(' (app not found)') : '';
                console.log(`  ${color(status.padEnd(9))} ${target.label}: ${path.join(target.skillsDir, 'diffstudy')}${note}`);
            }
            if ([...statuses.values()].includes('outdated')) {
                console.log(chalk.gray('\n  Update with: diffstudy harness install'));
            }

            console.log(chalk.cyan('\n🔌 MCP server\n'));
            for (const status of getMcpStatus()) {
                const color = status.state === 'registered' ? chalk.green : chalk.gray;
                console.log(`  ${color(status.state.padEnd(10))} ${status.label}${status.detail ? chalk.gray(` ${status.detail}`) : ''}`);
            }
            console.log(chalk.gray(`\nLibrary: ${getDefaultArtifactDir()}`));
        }));

    harness
        .command('uninstall')
        .description('Remove the diffstudy skill (and optionally the MCP server) from your AI apps')
        .option('-t, --target <ids>', 'Skill targets, comma-separated: agents, claude-code, cursor (default: all)')
        .option('--dir <path>', 'Also remove it from this skills directory')
        .option('--mcp [apps]', `Also unregister the MCP server: ${MCP_TARGET_IDS.join(', ')} (default: all)`)
        .option('--dry-run', 'Show what would change without writing anything')
        .action(action(async (options: { target?: string; dir?: string; mcp?: boolean | string; dryRun?: boolean }) => {
            const mcpTargets: McpTargetId[] | undefined = typeof options.mcp === 'string' ? parseList(options.mcp, MCP_TARGET_IDS, 'MCP app') : undefined;
            if (options.dryRun) console.log(chalk.cyan('🧩 Dry run: nothing is removed\n'));
            const results = uninstallHarnessSkill(chooseSkillTargets(options, getSkillTargets(), false), options.dryRun);
            printSkillResults(results, options.dryRun);
            if (options.mcp) {
                console.log();
                printMcpResults(unregisterMcpServer({ targets: mcpTargets, dryRun: options.dryRun }), options.dryRun);
            }
            if (results.length > 0 && results.every((result) => result.action === 'missing')) {
                console.log(chalk.gray('\nThe diffstudy skill is not installed in any of these places.'));
            } else if (results.length > 0 && results.every((result) => result.action === 'skipped' || result.action === 'missing')) {
                console.error(chalk.red('\nNothing was removed: the skills named diffstudy here are not DiffStudy\'s.'));
                await exitWith(1);
            }
        }));

    harness
        .command('pack')
        .description('Write the skill as a zip for Claude Desktop or claude.ai (MCP-only: it reaches DiffStudy through the MCP server)')
        .option('-o, --out <path>', 'Where to write the zip', defaultPackPath())
        .action(action((options: { out: string }) => {
            const zip = packHarnessSkill(expandHome(options.out), mcpOnlySkill());
            console.log(zip);
            console.error(chalk.gray('Upload it in Claude Desktop or claude.ai under Settings → Capabilities → Skills.'));
            console.error(chalk.gray('Then connect the MCP server so the skill can reach DiffStudy: diffstudy harness install --mcp claude-desktop'));
        }));
}

export { registerLibraryCommands, registerAgentCommands, registerHarnessCommand };
