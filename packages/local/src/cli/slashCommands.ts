import { SKILL_REGISTRY } from '@diffstudy/shared/skills';

export interface SlashCommand {
    cmd: string;
    /** User-facing name with its icon, e.g. "📖 Study guide". */
    label: string;
    summary: string;
    /** Runs DiffStudy's model; shows the no-provider notice when none is set up. */
    needsModel: boolean;
    /** Needs a diff with changes (local, staged, a commit, or a branch). */
    needsChanges: boolean;
    /** Skill id for commands that run a skill. */
    skillId?: string;
}

const ai = (cmd: string, label: string, summary: string): SlashCommand => ({ cmd, label, summary, needsModel: true, needsChanges: true });
const tool = (cmd: string, label: string, summary: string, needsChanges = false): SlashCommand => ({ cmd, label, summary, needsModel: false, needsChanges });

const skillCommands: SlashCommand[] = SKILL_REGISTRY.map((entry) => ({
    cmd: entry.command,
    label: `${entry.icon} ${entry.label}`,
    summary: entry.summary,
    needsModel: true,
    needsChanges: true,
    skillId: entry.id,
}));

/** Every slash command the terminal UI accepts, in the order autocomplete lists them. */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
    ai('/explain', '💡 Explain', 'Plain-language explanation of the changes'),
    ai('/check', '✅ Check', 'Code review plus the audits this diff needs, with a verdict'),
    ...skillCommands,
    ai('/review', '📋 Code review', 'Review with concrete suggestions'),
    ai('/summary', '📝 Summary', 'A short summary of the changes'),
    tool('/export', '📤 Export', 'Save this diff as Markdown in ~/Downloads', true),
    tool('/library', '📚 Library', 'Pick a saved result to open'),
    tool('/history', '📜 History', 'Browse recent commits'),
    tool('/local', '📝 Local changes', 'Changes not yet staged, including new files'),
    tool('/staged', '📦 Staged changes', 'Changes staged for the next commit'),
    tool('/compare', '🔀 Compare', 'Compare this commit with another, or this branch with another branch'),
    tool('/web', '🌐 Web UI', 'Open the Web UI in your browser'),
    tool('/config', '⚙️ AI provider', 'Show the AI provider, or re-check after running diffstudy config'),
    tool('/update', '🆕 Update', 'Check for a newer DiffStudy'),
    tool('/skills', '🧩 Skills', 'What DiffStudy can make for these changes'),
    tool('/guide', '📘 Guide', 'Quick guide and things to ask'),
    tool('/help', '⌨️ Keys', 'Keyboard shortcuts and commands'),
    tool('/clear', '🧹 Clear', 'Clear the conversation'),
    tool('/end', '🏁 End quiz', 'End the quiz session'),
];

/** The command exactly as typed (case-insensitive), or `undefined`. */
export function findSlashCommand(input: string): SlashCommand | undefined {
    const normalized = input.trim().toLowerCase();
    return SLASH_COMMANDS.find((c) => c.cmd === normalized);
}

export function isKnownCommand(cmd: string): boolean {
    return findSlashCommand(cmd) !== undefined;
}

export function commandNeedsChanges(cmd: string): boolean {
    return findSlashCommand(cmd)?.needsChanges ?? false;
}

export function commandNeedsModel(cmd: string): boolean {
    return findSlashCommand(cmd)?.needsModel ?? false;
}

/** Commands starting with the typed prefix; `/` alone lists them all. */
export function getMatchingCommands(input: string): SlashCommand[] {
    const prefix = input.trim().toLowerCase();
    if (!prefix.startsWith('/')) return [];
    return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(prefix));
}
