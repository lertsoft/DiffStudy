import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { harnessEnv } from '../config';

/**
 * Working directory for subscription harness runs. Every prompt carries the
 * diff inline, so the harness never needs the repository. An empty directory
 * keeps the repo's hooks, MCP servers, and agent settings out of the run, and
 * a stable one avoids leaving a new per-directory entry in the harness's own
 * state on every call.
 */
export function harnessWorkdir(): string {
    const dir = path.join(os.tmpdir(), 'diffstudy-harness');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function isDirectory(dir: string): boolean {
    try {
        return fs.statSync(dir).isDirectory();
    } catch {
        return false;
    }
}

/**
 * Install folders searched after `PATH`. A GUI launch (Finder, Claude Desktop
 * starting the MCP server) gets a bare `/usr/bin:/bin:/usr/sbin:/sbin`, which
 * misses where harness installers put their binaries.
 */
export function fallbackCliDirs(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
    if (platform === 'win32') return [];
    const home = env.HOME || os.homedir();
    return [
        platform === 'darwin' ? '/opt/homebrew/bin' : '/home/linuxbrew/.linuxbrew/bin',
        '/usr/local/bin',
        path.join(home, '.local', 'bin'),
        path.join(home, '.volta', 'bin'),
        path.join(home, '.bun', 'bin'),
    ].filter(isDirectory);
}

/** Join PATH values in order, dropping empty and repeated entries so earlier ones win. */
export function mergePathValues(values: Array<string | undefined>, delimiter: string = path.delimiter): string {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const value of values) {
        for (const entry of (value ?? '').split(delimiter)) {
            const trimmed = entry.trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            merged.push(trimmed);
        }
    }
    return merged.join(delimiter);
}

/**
 * Whether this process looks GUI-launched: no terminal on stdin and no entry
 * under the user's home on `PATH`, which a login shell almost always adds.
 */
export function looksGuiLaunched(env: NodeJS.ProcessEnv = process.env, stdinIsTTY: boolean = !!process.stdin.isTTY): boolean {
    if (stdinIsTTY || process.platform === 'win32') return false;
    const home = env.HOME || os.homedir();
    return !(env.PATH ?? '').split(path.delimiter).some((entry) => entry.startsWith(home));
}

const PATH_MARKER = '__DIFFSTUDY_PATH__';
let loginShellPath: string | null | undefined;

/**
 * The user's login-shell `PATH`, read once per process (5 s limit). Interactive
 * startup files are where version managers and installers add their folders.
 */
export function readLoginShellPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (loginShellPath !== undefined) return loginShellPath ?? undefined;
    loginShellPath = null;
    if (process.platform === 'win32') return undefined;

    const shell = env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
    const name = path.basename(shell);
    if (name === 'nu' || name === 'xonsh') return undefined;
    // fish keeps PATH as a list, which "$PATH" would join with spaces.
    const print = name === 'fish'
        ? `printf '${PATH_MARKER}%s${PATH_MARKER}' (string join : $PATH)`
        : `printf '${PATH_MARKER}%s${PATH_MARKER}' "$PATH"`;
    try {
        const output = execFileSync(shell, ['-ilc', print], {
            encoding: 'utf8',
            timeout: 5000,
            killSignal: 'SIGKILL',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        const match = output.match(new RegExp(`${PATH_MARKER}([\\s\\S]*?)${PATH_MARKER}`));
        loginShellPath = match?.[1]?.trim() || null;
    } catch {
        loginShellPath = null;
    }
    return loginShellPath ?? undefined;
}

export interface HarnessPathOptions {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    guiLaunched?: boolean;
    loginShellPath?: () => string | undefined;
}

/**
 * `PATH` for finding and running harnesses: the inherited `PATH`, then the
 * login shell's when the process looks GUI-launched, then common install
 * folders. A binary the user chose earlier on `PATH` still wins.
 */
export function harnessPath(options: HarnessPathOptions = {}): string {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const delimiter = platform === 'win32' ? ';' : ':';
    const gui = options.guiLaunched ?? looksGuiLaunched(env);
    const login = gui ? (options.loginShellPath ?? (() => readLoginShellPath(env)))() : undefined;
    return mergePathValues([env.PATH, login, fallbackCliDirs(env, platform).join(delimiter)], delimiter);
}

/**
 * Environment for a harness process: `harnessEnv` (no API keys DiffStudy loaded
 * from its config file) with the repaired `PATH`, which harnesses also need to
 * start their own helpers.
 */
export function harnessProcessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return { ...harnessEnv(env), PATH: harnessPath({ env }) };
}

/** Absolute path of `command` on the repaired `PATH`, or null. Absolute paths are checked as-is. */
export function findOnHarnessPath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
    if (path.isAbsolute(command)) {
        try {
            fs.accessSync(command, fs.constants.X_OK);
            return fs.statSync(command).isFile() ? command : null;
        } catch {
            return null;
        }
    }
    return Bun.which(command, { PATH: harnessPath({ env }) }) ?? null;
}
