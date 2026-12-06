import '../types/text-modules';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import SKILL_SOURCE from '../../../../harness/diffstudy/SKILL.md' with { type: 'text' };
import { parseSkillFrontmatter } from '../skills/loader';
import { findOnHarnessPath, harnessProcessEnv } from './path';
import { createZip } from './zip';

export const HARNESS_SKILL_NAME = 'diffstudy';
export const MCP_SERVER_NAME = 'diffstudy';

export type SkillTargetId = 'agents' | 'claude-code' | 'cursor';

export interface SkillTarget {
    id: SkillTargetId | 'custom';
    label: string;
    /** The harness's skills directory; the skill lives at `<skillsDir>/diffstudy`. */
    skillsDir: string;
    detected: boolean;
}

export type SkillInstallAction = 'installed' | 'updated' | 'linked' | 'unchanged' | 'skipped' | 'removed' | 'missing';

export interface SkillInstallResult {
    target: SkillTarget;
    path: string;
    action: SkillInstallAction;
    detail?: string;
}

export type SkillStatus = 'current' | 'outdated' | 'missing' | 'foreign';

/** The harness skill exactly as shipped, before install-time notes are added. */
export function getHarnessSkillSource(): string {
    return SKILL_SOURCE;
}

/**
 * `cli`: apps with a shell (Claude Code, Codex, Cursor). `mcp`: apps that only
 * reach DiffStudy through its MCP server (Claude Desktop, claude.ai uploads).
 */
export type HarnessSkillVariant = 'cli' | 'mcp';

const VARIANT_BLOCK = /^<!-- (cli|mcp)-only -->\n([\s\S]*?)^<!-- \/\1-only -->\n?/gm;

/** Keep the blocks marked for `variant`, drop the others, and remove the markers. */
export function selectSkillVariant(body: string, variant: HarnessSkillVariant): string {
    return body
        .replace(/\r\n/g, '\n')
        .replace(VARIANT_BLOCK, (_, which: string, inner: string) => (which === variant ? inner : ''))
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Add the installed version and, for the CLI variant when DiffStudy is not on
 * PATH, the command to run instead. The MCP variant has nothing machine-specific.
 */
export function renderHarnessSkill(options: { version: string; cliCommand?: string; variant?: HarnessSkillVariant }): string {
    const { metadata, body } = parseSkillFrontmatter(SKILL_SOURCE);
    const frontmatter = SKILL_SOURCE.replace(/\r\n/g, '\n').match(/^---\n[\s\S]*?\n---\n/)?.[0] ?? '';
    if (metadata.name !== HARNESS_SKILL_NAME) {
        throw new Error('Bundled harness skill is missing its frontmatter.');
    }

    const variant = options.variant ?? 'cli';
    const notes = variant === 'mcp'
        ? [`<!-- DiffStudy v${options.version} skill for apps that use the DiffStudy MCP server. -->`]
        : [`<!-- Installed by DiffStudy v${options.version}. Update with \`diffstudy harness install\`. -->`];
    if (variant === 'cli' && options.cliCommand && options.cliCommand !== 'diffstudy') {
        notes.push(`> On this machine DiffStudy is not on PATH. Run it as \`${options.cliCommand}\` wherever this skill says \`diffstudy\`.`);
    }
    return `${frontmatter}\n${notes.join('\n\n')}\n\n${selectSkillVariant(body, variant)}\n`;
}

/**
 * Skill directories of the harnesses DiffStudy knows about. `~/.agents/skills` is the
 * shared Agent Skills location read by Codex, Antigravity, Pi, OpenCode and others.
 *
 * A target is detected when its CLI is installed (found the same way the harness
 * registry finds it) or its app folder exists. The folder check stays because
 * apps without a CLI, such as the Cursor IDE, read these skills too.
 */
export function getSkillTargets(
    home: string = os.homedir(),
    isInstalled: (command: string) => boolean = (command) => findOnHarnessPath(command) !== null,
): SkillTarget[] {
    const exists = (...parts: string[]) => fs.existsSync(path.join(home, ...parts));
    return [
        {
            id: 'agents',
            label: 'Codex, Antigravity, Pi, OpenCode & other Agent Skills apps',
            skillsDir: path.join(home, '.agents', 'skills'),
            detected: exists('.agents') || exists('.codex') || exists('.gemini') || exists('.config', 'opencode')
                || ['codex', 'agy', 'pi'].some(isInstalled),
        },
        {
            id: 'claude-code',
            label: 'Claude Code',
            skillsDir: path.join(home, '.claude', 'skills'),
            detected: exists('.claude') || isInstalled('claude'),
        },
        {
            id: 'cursor',
            label: 'Cursor',
            skillsDir: path.join(home, '.cursor', 'skills'),
            detected: exists('.cursor') || isInstalled('cursor-agent'),
        },
    ];
}

/**
 * Targets to install into when the user names none: every detected harness, except
 * Cursor when Claude Code is also selected, because Cursor already reads `~/.claude/skills`.
 */
export function defaultSkillTargets(targets: SkillTarget[]): SkillTarget[] {
    const detected = targets.filter((target) => target.detected);
    const hasClaude = detected.some((target) => target.id === 'claude-code');
    const chosen = detected.filter((target) => !(target.id === 'cursor' && hasClaude));
    return chosen.length > 0 ? chosen : targets.filter((target) => target.id === 'agents');
}

function readSkillName(skillDir: string): string | undefined {
    const file = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(file)) return undefined;
    return parseSkillFrontmatter(fs.readFileSync(file, 'utf-8')).metadata.name;
}

function isLink(p: string): boolean {
    try {
        return fs.lstatSync(p).isSymbolicLink();
    } catch {
        return false;
    }
}

function pathExists(p: string): boolean {
    return isLink(p) || fs.existsSync(p);
}

export function getSkillStatus(skillsDir: string, rendered: string): SkillStatus {
    const skillDir = path.join(skillsDir, HARNESS_SKILL_NAME);
    if (!pathExists(skillDir)) return 'missing';
    if (isLink(skillDir) && !fs.existsSync(skillDir)) return 'outdated';
    if (readSkillName(skillDir) !== HARNESS_SKILL_NAME) return 'foreign';
    const current = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8');
    return current === rendered ? 'current' : 'outdated';
}

export interface InstallSkillOptions {
    targets: SkillTarget[];
    content: string;
    force?: boolean;
    dryRun?: boolean;
    /** Use copies instead of symlinks for every target after the first. */
    copy?: boolean;
}

/**
 * Write the skill into the first target and link the others to it, so one update
 * reaches every harness. Falls back to a copy where symlinks are not allowed.
 */
export function installHarnessSkill(options: InstallSkillOptions): SkillInstallResult[] {
    const results: SkillInstallResult[] = [];
    let primary: string | undefined;

    for (const target of options.targets) {
        const skillDir = path.join(target.skillsDir, HARNESS_SKILL_NAME);
        const status = getSkillStatus(target.skillsDir, options.content);

        if (status === 'foreign' && !options.force) {
            results.push({ target, path: skillDir, action: 'skipped', detail: 'a different skill named diffstudy is already there (use --force to replace it)' });
            continue;
        }

        const linkTo = !options.copy && target.id !== 'custom' ? primary : undefined;
        const linkedCorrectly = linkTo !== undefined
            && isLink(skillDir)
            && path.resolve(path.dirname(skillDir), fs.readlinkSync(skillDir)) === path.resolve(linkTo);

        if (status === 'current' && (linkTo === undefined || linkedCorrectly || !isLink(skillDir))) {
            results.push({ target, path: skillDir, action: 'unchanged' });
            primary ??= skillDir;
            continue;
        }

        if (options.dryRun) {
            results.push({ target, path: skillDir, action: status === 'missing' ? (linkTo ? 'linked' : 'installed') : 'updated' });
            primary ??= skillDir;
            continue;
        }

        if (pathExists(skillDir)) fs.rmSync(skillDir, { recursive: true, force: true });
        fs.mkdirSync(target.skillsDir, { recursive: true });

        let action: SkillInstallAction = status === 'missing' ? 'installed' : 'updated';
        let linked = false;
        if (linkTo) {
            try {
                fs.symlinkSync(linkTo, skillDir, 'dir');
                linked = true;
                action = 'linked';
            } catch {
                linked = false;
            }
        }
        if (!linked) {
            fs.mkdirSync(skillDir, { recursive: true });
            fs.writeFileSync(path.join(skillDir, 'SKILL.md'), options.content, 'utf-8');
        }

        results.push({ target, path: skillDir, action, detail: linked ? `→ ${linkTo}` : undefined });
        primary ??= skillDir;
    }

    return results;
}

/** Remove the skill (or its link) from each target, leaving anything that is not ours. */
export function uninstallHarnessSkill(targets: SkillTarget[], dryRun = false): SkillInstallResult[] {
    // Links first, so removing a primary copy never leaves a dangling link behind.
    const ordered = [...targets].sort((a, b) => Number(isLink(path.join(b.skillsDir, HARNESS_SKILL_NAME))) - Number(isLink(path.join(a.skillsDir, HARNESS_SKILL_NAME))));
    return ordered.map((target) => {
        const skillDir = path.join(target.skillsDir, HARNESS_SKILL_NAME);
        if (!pathExists(skillDir)) return { target, path: skillDir, action: 'missing' as const };
        const ours = isLink(skillDir) && !fs.existsSync(skillDir) ? true : readSkillName(skillDir) === HARNESS_SKILL_NAME;
        if (!ours) return { target, path: skillDir, action: 'skipped' as const, detail: 'not a DiffStudy skill' };
        if (!dryRun) fs.rmSync(skillDir, { recursive: true, force: true });
        return { target, path: skillDir, action: 'removed' as const };
    });
}

/** Zip with `diffstudy/SKILL.md`, the layout Claude Desktop and claude.ai accept for skill uploads. */
export function packHarnessSkill(outPath: string, content: string): string {
    const target = path.resolve(outPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, createZip([{ name: `${HARNESS_SKILL_NAME}/SKILL.md`, data: content }]));
    return target;
}

// ---------------------------------------------------------------------------
// Launch command

/** Compiled Bun binaries report their entry point inside the embedded `$bunfs` filesystem. */
export function isCompiledEntry(main: string): boolean {
    return main.startsWith('/$bunfs/') || /^[a-z]:[\\/]~BUN[\\/]/i.test(main);
}

/** Absolute argv that starts this DiffStudy install, usable by GUI apps without a shell PATH. */
export function resolveLaunchCommand(main: string = Bun.main, execPath: string = process.execPath): string[] {
    return isCompiledEntry(main) ? [execPath] : [execPath, 'run', main];
}

function shellQuote(arg: string): string {
    return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** What a harness should type in its shell: `diffstudy` when it is on PATH, else the absolute command. */
export function resolveCliCommand(launch: string[], which: (bin: string) => string | null = Bun.which): string {
    return which('diffstudy') ? 'diffstudy' : launch.map(shellQuote).join(' ');
}

// ---------------------------------------------------------------------------
// MCP registration

export type McpTargetId = 'claude-code' | 'codex' | 'cursor' | 'claude-desktop';

export const MCP_TARGET_IDS: readonly McpTargetId[] = ['claude-code', 'codex', 'cursor', 'claude-desktop'];

export interface CommandResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

export interface McpEnvironment {
    home: string;
    platform: NodeJS.Platform;
    appData?: string;
    /** Claude Code's user config (`~/.claude.json`, or under `$CLAUDE_CONFIG_DIR`). */
    claudeConfigFile?: string;
    /** Codex's config (`~/.codex/config.toml`, or under `$CODEX_HOME`). */
    codexConfigFile?: string;
    which: (bin: string) => string | null;
    run: (argv: string[]) => CommandResult;
}

export interface McpRegisterResult {
    id: McpTargetId;
    label: string;
    action: 'registered' | 'updated' | 'unchanged' | 'removed' | 'not-found' | 'failed';
    detail?: string;
}

const MCP_LABELS: Record<McpTargetId, string> = {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    cursor: 'Cursor',
    'claude-desktop': 'Claude Desktop',
};

export function defaultMcpEnvironment(): McpEnvironment {
    return {
        home: os.homedir(),
        platform: process.platform,
        appData: process.env.APPDATA,
        claudeConfigFile: process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : undefined,
        codexConfigFile: process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, 'config.toml') : undefined,
        which: (bin) => findOnHarnessPath(bin),
        run: (argv) => {
            const proc = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', env: harnessProcessEnv() });
            return { exitCode: proc.exitCode ?? 1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
        },
    };
}

export function claudeDesktopConfigPath(env: Pick<McpEnvironment, 'home' | 'platform' | 'appData'>): string {
    if (env.platform === 'darwin') {
        return path.join(env.home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
    }
    if (env.platform === 'win32') {
        return path.join(env.appData ?? path.join(env.home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
    }
    return path.join(env.home, '.config', 'Claude', 'claude_desktop_config.json');
}

/** Add `mcpServers.diffstudy` to a JSON config file without touching other entries. */
export function mergeMcpJsonConfig(
    file: string,
    server: { command: string; args: string[] },
    options: { force?: boolean; dryRun?: boolean } = {},
): 'registered' | 'updated' | 'unchanged' {
    let config: Record<string, unknown> = {};
    if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, 'utf-8').trim();
        if (raw) {
            const parsed: unknown = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error(`${file} is not a JSON object`);
            }
            config = parsed as Record<string, unknown>;
        }
    }

    const servers = (config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {}) as Record<string, unknown>;
    const existing = servers[MCP_SERVER_NAME];
    if (existing && JSON.stringify(existing) === JSON.stringify(server)) return 'unchanged';
    if (existing && !options.force) return 'unchanged';

    if (!options.dryRun) {
        config.mcpServers = { ...servers, [MCP_SERVER_NAME]: server };
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
    }
    return existing ? 'updated' : 'registered';
}

/**
 * Whether Claude Code or Codex lists the server, read from their config files.
 * Used for status and dry runs: running `claude mcp get` can create state
 * files in a home that never had them.
 */
export function readCliRegistration(id: 'claude-code' | 'codex', env: Pick<McpEnvironment, 'home' | 'claudeConfigFile' | 'codexConfigFile'>): boolean {
    try {
        if (id === 'claude-code') {
            const file = env.claudeConfigFile ?? path.join(env.home, '.claude.json');
            if (!fs.existsSync(file)) return false;
            const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { mcpServers?: Record<string, unknown> };
            return Boolean(parsed.mcpServers?.[MCP_SERVER_NAME]);
        }
        const file = env.codexConfigFile ?? path.join(env.home, '.codex', 'config.toml');
        if (!fs.existsSync(file)) return false;
        return new RegExp(`^\\s*\\[mcp_servers\\.(?:${MCP_SERVER_NAME}|"${MCP_SERVER_NAME}")\\]`, 'm').test(fs.readFileSync(file, 'utf-8'));
    } catch {
        return false;
    }
}

function registerViaCli(
    id: McpTargetId,
    bin: string,
    launch: string[],
    env: McpEnvironment,
    options: { force?: boolean; dryRun?: boolean },
): McpRegisterResult {
    const label = MCP_LABELS[id];
    if (!env.which(bin)) return { id, label, action: 'not-found', detail: `\`${bin}\` is not on PATH` };

    const scope = id === 'claude-code' ? ['--scope', 'user'] : [];
    const exists = options.dryRun
        ? readCliRegistration(id as 'claude-code' | 'codex', env)
        : env.run([bin, 'mcp', 'get', MCP_SERVER_NAME]).exitCode === 0;
    if (exists && !options.force) {
        return { id, label, action: 'unchanged', detail: 'already registered (use --force to replace it)' };
    }
    if (options.dryRun) return { id, label, action: exists ? 'updated' : 'registered' };

    if (exists) env.run([bin, 'mcp', 'remove', ...scope, MCP_SERVER_NAME]);
    const added = env.run([bin, 'mcp', 'add', ...scope, MCP_SERVER_NAME, '--', ...launch]);
    if (added.exitCode !== 0) {
        return { id, label, action: 'failed', detail: (added.stderr || added.stdout).trim().split('\n')[0] };
    }
    return { id, label, action: exists ? 'updated' : 'registered' };
}

function mcpConfigFile(id: 'cursor' | 'claude-desktop', env: McpEnvironment): string {
    return id === 'cursor' ? path.join(env.home, '.cursor', 'mcp.json') : claudeDesktopConfigPath(env);
}

function readMcpServers(file: string): Record<string, unknown> {
    if (!fs.existsSync(file)) return {};
    const raw = fs.readFileSync(file, 'utf-8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
    return parsed.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {};
}

export interface McpStatus {
    id: McpTargetId;
    label: string;
    state: 'registered' | 'missing' | 'not-found' | 'unknown';
    detail?: string;
}

/**
 * Where the server is registered. `files` (default) reads each app's config
 * and runs nothing; `cli` asks Claude Code and Codex through their CLIs.
 */
export function getMcpStatus(
    env: McpEnvironment = defaultMcpEnvironment(),
    targets: readonly McpTargetId[] = MCP_TARGET_IDS,
    probe: 'files' | 'cli' = 'files',
): McpStatus[] {
    return targets.map((id): McpStatus => {
        const label = MCP_LABELS[id];
        if (id === 'claude-code' || id === 'codex') {
            const bin = id === 'claude-code' ? 'claude' : 'codex';
            if (!env.which(bin)) return { id, label, state: 'not-found' };
            const registered = probe === 'cli'
                ? env.run([bin, 'mcp', 'get', MCP_SERVER_NAME]).exitCode === 0
                : readCliRegistration(id, env);
            return { id, label, state: registered ? 'registered' : 'missing' };
        }
        const file = mcpConfigFile(id, env);
        if (!fs.existsSync(path.dirname(file))) return { id, label, state: 'not-found' };
        try {
            return { id, label, state: readMcpServers(file)[MCP_SERVER_NAME] ? 'registered' : 'missing', detail: file };
        } catch (error) {
            return { id, label, state: 'unknown', detail: error instanceof Error ? error.message : String(error) };
        }
    });
}

export function unregisterMcpServer(options: {
    targets?: readonly McpTargetId[];
    dryRun?: boolean;
    env?: McpEnvironment;
} = {}): McpRegisterResult[] {
    const env = options.env ?? defaultMcpEnvironment();
    return getMcpStatus(env, options.targets, options.dryRun ? 'files' : 'cli').map((status): McpRegisterResult => {
        const { id, label } = status;
        if (status.state === 'not-found') return { id, label, action: 'not-found' };
        if (status.state !== 'registered') return { id, label, action: 'unchanged', detail: status.detail };
        if (options.dryRun) return { id, label, action: 'removed', detail: status.detail };

        if (id === 'claude-code' || id === 'codex') {
            const bin = id === 'claude-code' ? 'claude' : 'codex';
            const scope = id === 'claude-code' ? ['--scope', 'user'] : [];
            const removed = env.run([bin, 'mcp', 'remove', ...scope, MCP_SERVER_NAME]);
            return removed.exitCode === 0
                ? { id, label, action: 'removed' }
                : { id, label, action: 'failed', detail: (removed.stderr || removed.stdout).trim().split('\n')[0] };
        }

        const file = mcpConfigFile(id, env);
        const config = JSON.parse(fs.readFileSync(file, 'utf-8')) as { mcpServers: Record<string, unknown> };
        delete config.mcpServers[MCP_SERVER_NAME];
        fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
        return { id, label, action: 'removed', detail: file };
    });
}

/**
 * Register the stdio MCP server with each harness, using the harness's own CLI where
 * it has one (Claude Code, Codex) and its JSON config file otherwise (Cursor, Claude Desktop).
 */
export function registerMcpServer(options: {
    launch: string[];
    targets?: readonly McpTargetId[];
    force?: boolean;
    dryRun?: boolean;
    env?: McpEnvironment;
}): McpRegisterResult[] {
    const env = options.env ?? defaultMcpEnvironment();
    const launch = [...options.launch, 'serve', '--mcp'];
    const server = { command: launch[0], args: launch.slice(1) };

    return (options.targets ?? MCP_TARGET_IDS).map((id): McpRegisterResult => {
        const label = MCP_LABELS[id];
        try {
            if (id === 'claude-code') return registerViaCli(id, 'claude', launch, env, options);
            if (id === 'codex') return registerViaCli(id, 'codex', launch, env, options);

            const file = mcpConfigFile(id, env);
            if (!fs.existsSync(path.dirname(file))) {
                return { id, label, action: 'not-found', detail: `${path.dirname(file)} does not exist` };
            }
            const action = mergeMcpJsonConfig(file, server, options);
            return {
                id,
                label,
                action,
                detail: action === 'unchanged' && !options.force ? `${file} (already has a diffstudy entry)` : file,
            };
        } catch (error) {
            return { id, label, action: 'failed', detail: error instanceof Error ? error.message : String(error) };
        }
    });
}
