import * as fs from 'fs';
import * as path from 'path';
import { getDiffStudyHome } from '../config';
import { DIFF_BUDGETS, fitDiffsToBudget, formatOmittedSection, type OmittedFile } from '../git/budget';
import type { ParsedDiff } from '../git/parser';
import { describeTarget, formatCliCommand, shellQuote, type DiffTarget } from '../git/target';
import { DiffFormatter } from '../git/formatter';
import { createSkillPrompt, type DiagramTheme, type ExplainDiffFormat } from '../llm/prompts';
import {
    buildArtifactFilename,
    buildArtifactLabel,
    getDefaultArtifactDir,
    reserveArtifactPath,
    uniqueArtifactPath,
    writeArtifactMetadata,
} from '../skills/artifacts';
import { loadSkill } from '../skills/loader';
import { getSkillEntry, requireSkill, resolveSkill } from '../skills/registry';
import { CHECK_COMBINED_VERDICT_INSTRUCTION, CHECK_SKILLS, planCheck } from '../skills/runner';

/** How the calling agent hands the finished artifact back. */
export type BriefDelivery = 'cli' | 'mcp';

/** `check` is the pre-merge check (review plus the audits the diff needs). */
export const CHECK_BRIEF_ID = 'check';

/** @deprecated Use DIFF_BUDGETS.brief. */
export const DEFAULT_BRIEF_MAX_DIFF_LINES = DIFF_BUDGETS.brief;

export interface BriefOptions {
    /** Skill id, command or label (`security-check`, `Quiz me`), or `check`. */
    skillId: string;
    repoDir: string;
    target: DiffTarget;
    /** Diff to explain. Leave undefined for a whole-project brief. */
    diffs?: ParsedDiff[];
    format?: ExplainDiffFormat;
    theme?: DiagramTheme;
    focus?: string;
    /** Check only: audits to run even when the diff shows no sign of needing them. */
    include?: string[];
    /** Commit subject, when the target is one commit: the stated rationale. */
    commitSubject?: string;
    /** Rendered diff lines to inline. `0` disables trimming. */
    maxDiffLines?: number;
    delivery?: BriefDelivery;
    /**
     * `cli` delivery only: reserve the destination now (default true). The Web
     * UI turns this off, since it builds briefs nobody may ever run; those
     * agents are told never to overwrite a taken name instead.
     */
    reserve?: boolean;
    artifactsDir?: string;
    platform?: NodeJS.Platform;
    date?: Date;
}

export interface SkillBrief {
    /** Skill id, or `check`. */
    skillId: string;
    /** User-facing name: "Security check", "Check". */
    title: string;
    /** Library label (`<project>-<subject>[-<focus>]`). */
    label: string;
    scope: string;
    format: ExplainDiffFormat;
    /** Where the agent should save the result; absent for chat-only skills. */
    outputPath?: string;
    omittedFiles: OmittedFile[];
    repo: string;
    project: string;
    focus?: string;
    /** Check only: the audits the caller forced (skill ids). */
    include?: string[];
    text: string;
}

const formatter = new DiffFormatter();

function openCommand(platform: NodeJS.Platform, target: string): string {
    if (platform === 'darwin') return `open "${target}"`;
    if (platform === 'win32') return `start "" "${target}"`;
    return `xdg-open "${target}"`;
}

function resolveFormat(skillId: string, format?: ExplainDiffFormat): ExplainDiffFormat {
    if (skillId === 'explain-diff') return format ?? 'html';
    if (skillId === 'visualize-diff') return format === 'markdown' ? 'markdown' : 'html';
    return 'markdown';
}

interface DeliveryContext {
    skillId: string;
    format: ExplainDiffFormat;
    outputPath?: string;
    label: string;
    repo: string;
    scope: string;
    focus?: string;
    delivery: BriefDelivery;
    platform: NodeJS.Platform;
    project: boolean;
}

function saveArgs(context: DeliveryContext, format: 'html' | 'markdown'): string {
    const args = [
        `skill: "${context.skillId}"`,
        `label: "${context.label}"`,
        `repo: "${context.repo}"`,
        `scope: "${context.scope}"`,
        context.focus ? `focus: ${JSON.stringify(context.focus)}` : null,
        format === 'markdown' ? 'format: "markdown"' : null,
    ].filter(Boolean);
    return args.join(', ');
}

function deliverySection(context: DeliveryContext): string {
    const { skillId, format, outputPath, delivery, platform, project } = context;
    const research = project
        ? '1. Read the project before writing: the README, the entry points, and the modules that matter for the focus.'
        : '1. Read the code around the change (callers, tests, related modules) before writing.';

    if (skillId === 'socratic-tutor') {
        return [
            '- Run the session in this chat. Ask exactly one question, then stop and wait for the answer.',
            '- Do not write files unless the user asks you to save the session state.',
        ].join('\n');
    }

    if (format === 'html') {
        const save = delivery === 'mcp'
            ? `2. Call \`save_artifact\` with ${saveArgs(context, 'html')}, and the complete HTML document as \`content\`. It returns the saved path.`
            : `2. Write the complete HTML document to:\n   \`${outputPath}\`\n   If a file already exists there, add -2, -3… before \`.html\` instead of overwriting it. If a sandbox blocks that path, write it to the system temp directory instead and tell the user where it is. Never write it inside the repository.`;
        const show = delivery === 'mcp'
            ? '3. Show it. If you can render HTML artifacts, render the same document as an artifact. Otherwise call `open_artifact` with the path `save_artifact` returned.'
            : `3. Show it. If you can render HTML in this app (an artifact, canvas, or preview tool), render that file. Otherwise run \`${openCommand(platform, outputPath ?? '')}\`.`;
        return [
            research,
            save,
            show,
            '4. Reply with two or three sentences on what the explainer covers, and the file path. Do not paste the HTML into chat.',
        ].join('\n');
    }

    const keep = delivery === 'mcp'
        ? `If the report is long or the user wants to keep it, also call \`save_artifact\` with ${saveArgs(context, 'markdown')}.`
        : `If the report is long or the user wants to keep it, also save it to \`${outputPath}\` (if that file exists, add -2, -3… before the extension; never overwrite one).`;
    return [
        research,
        '2. Reply with the result in Markdown in this chat.',
        `3. ${keep}`,
    ].join('\n');
}

function projectTask(skillId: string, repoDir: string, focus: string | undefined, format: ExplainDiffFormat, theme?: DiagramTheme): string {
    const subject = focus
        ? `Focus on: ${focus}`
        : 'Cover the project as a whole: what it does, its main components, and how a request or piece of data moves through them.';
    const output = skillId === 'socratic-tutor'
        ? 'Break the project into concrete subskills and start with the first diagnostic question only.'
        : format === 'html'
            ? `Produce one complete, self-contained HTML document${skillId === 'visualize-diff' ? ` in the **${theme ?? 'light'}** theme` : ''}.`
            : 'Produce clean Markdown.';
    return [
        `There is no diff for this brief. Apply the skill below to the current code of the project at \`${repoDir}\`.`,
        '',
        subject,
        '',
        'Wherever the skill talks about "the change" or "the diff", treat the code as it is today as the subject: explain how it works rather than what changed. Start from the README and entry points, then read the modules that matter for the focus. Cite real files and symbols.',
        '',
        output,
    ].join('\n');
}

function subjectLine(scope: string, diffs: ParsedDiff[] | undefined): string {
    if (!diffs) return `${scope} (whole codebase, no diff)`;
    const additions = diffs.reduce((sum, d) => sum + d.additions, 0);
    const deletions = diffs.reduce((sum, d) => sum + d.deletions, 0);
    const unread = diffs.filter((d) => d.contentOmitted).length;
    const base = `${scope}: ${diffs.length} file(s), +${additions} -${deletions}`;
    if (unread > 0) {
        return `${base}, plus ${unread} untracked file(s) DiffStudy did not read (see "Files left out"). Line counts are incomplete; read those files before you judge the change.`;
    }
    // Only renames and mode changes have no lines: new, deleted, binary or symlink
    // entries are real changes even when they carry no line counts.
    const metadataOnly = diffs.length > 0 && additions + deletions === 0
        && diffs.every((d) => !d.isNew && !d.isDeleted && !d.isBinary && !d.untracked);
    return metadataOnly
        ? `${base}. Renames or mode changes only: there is no changed code, so say that rather than inventing an explanation.`
        : base;
}

const OVERRIDE_NOTE = 'The Deliver section above overrides anything below about where to save, what format to return, or returning only a document.';

function buildCheckBrief(options: BriefOptions, base: Omit<SkillBrief, 'text' | 'skillId' | 'title' | 'format' | 'outputPath'>, header: string[]): SkillBrief {
    const diffs = options.diffs ?? [];
    const include = normalizeInclude(options.include);
    const plan = planCheck(diffs, include);
    const audits = plan.run.map((id) => ({ entry: getSkillEntry(id)!, skill: loadSkill(id) }));
    const delivery = options.delivery ?? 'cli';
    const outputPath = destinationFor(options, buildArtifactFilename(CHECK_BRIEF_ID, base.label, options.date, 'md'), {
        skill: CHECK_BRIEF_ID,
        label: base.label,
        repo: base.repo,
        project: base.project,
        scope: base.scope,
        focus: base.focus,
    });

    const fitted = fitDiffsToBudget(diffs, options.maxDiffLines ?? DIFF_BUDGETS.brief);
    const target = describeTarget(options.target);
    const steps = [
        '1. Read the code around the change (callers, tests, related modules) before judging it.',
        '2. Do a code review: correctness, edge cases, error handling, tests, and readability. Cite `path:line` for every finding.',
        ...audits.map((audit, index) => `${index + 3}. Run the ${audit.entry.label} as described in "${audit.entry.label} instructions" below, on this diff only.`),
        `${audits.length + 3}. Reply in this chat with one section per part (Code review${audits.map((a) => `, ${a.entry.label}`).join('')}). ${CHECK_COMBINED_VERDICT_INSTRUCTION}`,
        delivery === 'mcp'
            ? `${audits.length + 4}. If the user wants to keep it, call \`save_artifact\` with skill: "check", label: "${base.label}", repo: "${base.repo}", scope: "${base.scope}", format: "markdown".`
            : `${audits.length + 4}. If the user wants to keep it, save the report to \`${outputPath}\`.`,
    ];
    const skipped = plan.skipped.length > 0
        ? `Skipped, because the diff shows no sign of needing them: ${plan.skipped.map((s) => `${s.label} (${s.reason.toLowerCase()})`).join('; ')}. Run them anyway only if the user asks.`
        : null;

    const text = [
        [`# DiffStudy brief: Check (pre-merge)`, '', ...header, `- Save to: \`${outputPath}\``].join('\n'),
        `## Deliver\n\n${steps.join('\n')}${skipped ? `\n\n${skipped}` : ''}`,
        formatOmittedSection(fitted.omitted, { gitCommand: target.gitCommand, repo: base.repo, heading: 'Files left out of this brief' }),
        ...audits.map((audit) => `## ${audit.entry.label} instructions\n\n${OVERRIDE_NOTE}\n\n${audit.skill.body}`),
        `## Diff\n\n${formatter.toMarkdown(fitted.diffs)}`,
    ].filter((part): part is string => Boolean(part)).join('\n\n');

    return { ...base, skillId: CHECK_BRIEF_ID, title: 'Check', format: 'markdown', outputPath, omittedFiles: fitted.omitted, include, text };
}

/** Audit ids from ids, commands or labels (`security-check`), Check audits only, in a stable order. */
function normalizeInclude(include: string[] | undefined): string[] {
    const ids = new Set((include ?? []).map((value) => resolveSkill(value)?.id ?? value));
    return CHECK_SKILLS.filter((id) => ids.has(id));
}

/**
 * Where the agent saves the result. A brief whose agent writes the file
 * itself (`cli` delivery) reserves the name by creating its metadata sidecar,
 * so two briefs for the same subject never share a destination. MCP agents
 * save through `save_artifact`, which picks a free name when it saves.
 */
function destinationFor(options: BriefOptions, filename: string, metadata: Parameters<typeof writeArtifactMetadata>[1]): string {
    const target = path.join(options.artifactsDir ?? getDefaultArtifactDir(), filename);
    if ((options.delivery ?? 'cli') !== 'cli' || options.reserve === false) return uniqueArtifactPath(target);
    return reserveArtifactPath(target, { ...metadata, source: 'agent', createdAt: (options.date ?? new Date()).toISOString() });
}

/**
 * Build a brief that lets a calling agent (Claude Code, Codex, Cursor, Claude
 * Desktop...) run a DiffStudy skill, or the pre-merge check, with its own
 * model: instructions, the diff or project subject, and exactly where to save
 * and show the result. No LLM call is made.
 */
export function buildSkillBrief(options: BriefOptions): SkillBrief {
    const isCheck = options.skillId.trim().toLowerCase() === CHECK_BRIEF_ID;
    const entry = isCheck ? undefined : requireSkill(options.skillId);
    const delivery = options.delivery ?? 'cli';
    const platform = options.platform ?? process.platform;
    const project = options.diffs === undefined;
    const repo = path.resolve(options.repoDir);
    const projectName = path.basename(repo) || 'project';

    if (isCheck && project) {
        throw new Error('Check needs a diff. Choose local changes, --staged, --commit, or --base.');
    }

    const target = project ? { scope: `Project ${projectName}`, slug: 'project', gitCommand: '' } : describeTarget(options.target);
    const label = buildArtifactLabel(projectName, target.slug, options.focus);
    const header = [
        'DiffStudy prepared this brief without calling a model. You, the agent reading it, do the work with your own model and tools, then deliver it as described below.',
        '',
        `- Repository: \`${repo}\``,
        `- Subject: ${subjectLine(target.scope, options.diffs)}`,
        options.commitSubject ? `- Commit message: ${options.commitSubject}` : null,
        options.focus ? `- Focus: ${options.focus}` : null,
    ].filter((line): line is string => line !== null);
    const base = { label, scope: target.scope, omittedFiles: [] as OmittedFile[], repo, project: projectName, focus: options.focus };

    if (isCheck) return buildCheckBrief(options, base, header);

    const skillId = entry!.id;
    const format = resolveFormat(skillId, options.format);
    const theme = skillId === 'visualize-diff' ? options.theme ?? 'light' : undefined;
    const fitted = fitDiffsToBudget(options.diffs ?? [], options.maxDiffLines ?? DIFF_BUDGETS.brief);
    const omittedNote = formatOmittedSection(fitted.omitted, { gitCommand: target.gitCommand, repo, heading: 'Files left out of this brief' });
    const built = createSkillPrompt(skillId, fitted.diffs, {
        format,
        theme,
        scope: target.scope,
        focus: options.focus,
        audience: 'agent',
    });

    const outputPath = skillId === 'socratic-tutor'
        ? undefined
        : destinationFor(options, buildArtifactFilename(skillId, label, options.date, format === 'html' ? 'html' : 'md'), {
            skill: skillId,
            label,
            repo,
            project: projectName,
            scope: target.scope,
            focus: options.focus,
        });
    const outputLine = skillId === 'socratic-tutor'
        ? 'Conversation in chat'
        : `${format === 'html' ? 'Self-contained HTML' : 'Markdown'}${theme ? `, ${theme} theme` : ''}`;

    const context: DeliveryContext = { skillId, format, outputPath, label, repo, scope: target.scope, focus: options.focus, delivery, platform, project };
    const task = project
        ? projectTask(skillId, repo, options.focus, format, theme)
        : built.userPrompt;

    const text = [
        [
            `# DiffStudy brief: ${entry!.label} (\`${skillId}\`)`,
            '',
            ...header,
            `- Output: ${outputLine}`,
            outputPath ? `- Save to: \`${outputPath}\`` : null,
        ].filter((line): line is string => line !== null).join('\n'),
        `## Deliver\n\n${deliverySection(context)}`,
        omittedNote,
        `## Skill instructions\n\n${OVERRIDE_NOTE}\n\n${built.systemPrompt}`,
        `## Task\n\n${task}`,
    ].filter((part): part is string => Boolean(part)).join('\n\n');

    return { ...base, skillId, title: entry!.label, format, outputPath, omittedFiles: fitted.omitted, text };
}

/** Where CLI briefs are written: `~/.diffstudy/briefs`. */
export function getBriefDir(): string {
    return path.join(getDiffStudyHome(), 'briefs');
}

/**
 * Write a brief to `~/.diffstudy/briefs/` and pre-record library metadata for
 * the result the agent will save. Returns the brief path.
 */
export function writeBriefFile(brief: SkillBrief, dir: string = getBriefDir()): string {
    fs.mkdirSync(dir, { recursive: true });
    const stem = brief.outputPath
        ? path.basename(brief.outputPath, path.extname(brief.outputPath))
        : `${new Date().toISOString().slice(0, 10)}-${brief.skillId}-${brief.label}`;
    // Exclusive create: a second brief for the same subject gets `-2`, never the first one's file.
    let briefPath = path.join(dir, `${stem}.brief.md`);
    for (let n = 2; ; n++) {
        try {
            fs.writeFileSync(briefPath, brief.text, { encoding: 'utf-8', flag: 'wx' });
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || n > 999) throw error;
            briefPath = path.join(dir, `${stem}-${n}.brief.md`);
        }
    }
    if (brief.outputPath) {
        writeArtifactMetadata(brief.outputPath, {
            skill: brief.skillId,
            label: brief.label,
            repo: brief.repo,
            project: brief.project,
            scope: brief.scope,
            focus: brief.focus,
            source: 'agent',
            createdAt: new Date().toISOString(),
        });
    }
    return briefPath;
}

function formatSize(bytes: number): string {
    return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;
}

export interface BriefCommandOptions {
    /** `-C <repo>` as the user passed it. */
    repoArg?: string;
    focus?: string;
    format?: ExplainDiffFormat;
    theme?: DiagramTheme;
    /** Check only: forced audits (ids, commands or labels). */
    include?: string[];
    maxDiffLines?: number;
}

/**
 * `diffstudy [-C repo] brief <skill> [target] [options]`: the CLI command that
 * rebuilds the same brief, for no-provider notices and the `--stdout` retry.
 */
export function formatBriefCommand(skill: string, target: DiffTarget, options: BriefCommandOptions = {}): string {
    const isCheck = skill.trim().toLowerCase() === CHECK_BRIEF_ID;
    const name = isCheck ? CHECK_BRIEF_ID : resolveSkill(skill)?.name ?? skill;
    const include = isCheck ? normalizeInclude(options.include) : [];
    const extra = [
        include.length === CHECK_SKILLS.length ? '--all' : null,
        include.length > 0 && include.length < CHECK_SKILLS.length ? `--include ${include.map((id) => getSkillEntry(id)?.name ?? id).join(',')}` : null,
        options.format ? `--format ${options.format}` : null,
        options.theme ? `--theme ${options.theme}` : null,
        options.maxDiffLines !== undefined && options.maxDiffLines !== DIFF_BUDGETS.brief ? `--max-diff-lines ${options.maxDiffLines}` : null,
        options.focus ? `--focus ${shellQuote(options.focus)}` : null,
    ].filter(Boolean);
    return [formatCliCommand(`brief ${name}`, target, options.repoArg), ...extra].join(' ');
}

/** Short summary printed instead of the whole brief (CLI default). */
export function formatBriefSummary(brief: SkillBrief, briefPath: string, target: DiffTarget, options: BriefCommandOptions = {}): string {
    const lines = [
        `DiffStudy brief: ${brief.title}${brief.skillId !== CHECK_BRIEF_ID ? ` (${brief.skillId})` : ''}`,
        `Subject: ${brief.scope}${brief.omittedFiles.length > 0 ? ` (${brief.omittedFiles.length} file(s) left out to keep it short; listed in the brief)` : ''}`,
        `Brief: ${briefPath} (${formatSize(Buffer.byteLength(brief.text))})`,
        brief.outputPath ? `Save to: ${brief.outputPath}` : 'Output: conversation in chat',
        '',
        'Read the whole brief file before you start. Its Deliver section says how to hand back the result.',
        `To print it here instead: ${formatBriefCommand(brief.skillId, target, { include: brief.include, focus: brief.focus, ...options })} --stdout`,
    ];
    return lines.join('\n');
}
