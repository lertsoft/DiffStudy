#!/usr/bin/env bun
/**
 * Capture the TypeScript CLI's help screens and parse errors, so a Go test can
 * check that the Go CLI prints the same text (cobra would otherwise print its
 * own layout and wording). The throwaway home directory is written as
 * HOME_PLACEHOLDER, which the Go test swaps for its own.
 *
 *   bun scripts/sync-go-help.ts          write go-source/internal/cli/testdata/help.json
 *   bun scripts/sync-go-help.ts --check  exit 1 when the file is out of date
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const HELP_FILE = 'go-source/internal/cli/testdata/help.json';
export const HOME_PLACEHOLDER = '<HOME>';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI = path.join(ROOT, 'packages/local/src/cli/index.tsx');

/** Parse errors every command can hit; each prints commander's message and a hint. */
export const ERROR_CASES: string[][] = [
    ['-x'],
    ['--repo'],
    ['check', '--nope'],
    ['explain', '--stagd'],
    ['check', '--commit'],
    ['library', '--open'],
    ['history', '-n', 'x'],
    ['export', '-f', 'nope'],
    ['ask'],
    ['brief'],
    ['history', 'extra'],
    ['skills', 'a', 'b'],
    ['harness'],
    ['harness', 'nope'],
    ['harness', 'instal'],
    ['harness', 'status', '--nope'],
    ['help', 'nope'],
];

interface Run {
    exitCode: number;
    stdout: string;
    stderr: string;
}

async function run(args: string[], home: string): Promise<Run> {
    const proc = Bun.spawn([process.execPath, 'run', CLI, ...args], {
        cwd: home,
        env: { PATH: process.env.PATH ?? '', HOME: home, DIFFSTUDY_HOME: path.join(home, '.diffstudy'), NO_COLOR: '1', TERM: 'dumb' },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const placeholder = (text: string) => text.split(home).join(HOME_PLACEHOLDER);
    return { exitCode, stdout: placeholder(stdout), stderr: placeholder(stderr) };
}

/** Subcommand names listed in a help screen (every indented line in a command section). */
function listedCommands(help: string): string[] {
    const names: string[] = [];
    let inCommands = false;
    for (const line of help.split('\n')) {
        if (/^[A-Z][A-Za-z &]*:$/.test(line)) {
            inCommands = !['Options:', 'Arguments:', 'Examples:'].includes(line) && !line.startsWith('Targets');
            continue;
        }
        const match = /^ {2}([a-z][a-z-]*)(?= |$)/.exec(line);
        if (inCommands && match && match[1] !== 'help') names.push(match[1]);
    }
    return names;
}

export async function expectedHelp(): Promise<string> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'diffstudy-help-'));
    try {
        const help: Record<string, string> = {};
        const visit = async (words: string[]): Promise<void> => {
            const result = await run([...words, '--help'], home);
            if (result.exitCode !== 0) throw new Error(`diffstudy ${words.join(' ')} --help exited ${result.exitCode}: ${result.stderr}`);
            help[words.join(' ')] = result.stdout;
            const subcommands = words.length === 0 || result.stdout.includes('\nCommands:\n') ? listedCommands(result.stdout) : [];
            await Promise.all(subcommands.map((name) => visit([...words, name])));
        };
        await visit([]);
        const errors = await Promise.all(ERROR_CASES.map(async (args) => ({ args, ...(await run(args, home)) })));
        const sorted = Object.fromEntries(Object.keys(help).sort().map((key) => [key, help[key]]));
        return `${JSON.stringify({ help: sorted, errors }, null, 2)}\n`;
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
}

export async function helpDrift(root: string = ROOT): Promise<boolean> {
    const file = path.join(root, HELP_FILE);
    return !fs.existsSync(file) || fs.readFileSync(file, 'utf-8') !== await expectedHelp();
}

if (import.meta.main) {
    if (process.argv.includes('--check')) {
        if (await helpDrift()) {
            console.error(`${HELP_FILE} is out of date. Run: bun scripts/sync-go-help.ts`);
            process.exit(1);
        }
        console.log(`${HELP_FILE} is up to date.`);
    } else {
        fs.mkdirSync(path.dirname(path.join(ROOT, HELP_FILE)), { recursive: true });
        fs.writeFileSync(path.join(ROOT, HELP_FILE), await expectedHelp());
        console.log(`Wrote ${HELP_FILE}.`);
    }
}
