import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    CallToolRequestSchema,
    ErrorCode,
    GetPromptRequestSchema,
    ListPromptsRequestSchema,
    ListResourcesRequestSchema,
    ListResourceTemplatesRequestSchema,
    ListToolsRequestSchema,
    ReadResourceRequestSchema,
    type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import * as fs from 'fs';
import * as path from 'path';
import { delimiter } from 'path';
import {
    DIFF_BUDGETS,
    DiffStudyError,
    describeTarget,
    emptyDiffError,
    expandHome,
    findGitRoot,
    getGitExtractor,
    getTargetDiffs,
    parseTarget,
    resolveTargetRefs,
    targetToArgs,
    toUserError,
    type DiffTarget,
    type GitExtractor,
    type ParsedDiff,
} from '@diffstudy/shared/git';
import { VERSION } from '@diffstudy/shared/version';
import { loadConfig, isLLMAvailable, effectiveModel, modelLabel, type Config } from '@diffstudy/shared/config';
import {
    LLMClient,
    createExplainPrompt,
    createQuestionPrompt,
    type DiagramTheme,
    type ChatMessage,
    type ExplainDiffFormat,
} from '@diffstudy/shared/llm';
import { buildUnavailableNotice, formatUnavailable, type UnavailableNotice } from '@diffstudy/shared/llm/unavailable';
import { provenanceFrom } from '@diffstudy/shared/llm/provenance';
import {
    SKILL_REGISTRY,
    SkillResultCache,
    buildArtifactFilename,
    buildArtifactLabel,
    describeSkillNames,
    extractHtmlDocument,
    getDefaultArtifactDir,
    getFollowUpSkills,
    getSkillsBackgroundMode,
    isLibraryFile,
    listArtifacts,
    loadSkill,
    loadSkillReference,
    readArtifact,
    resolveArtifact,
    resolveSkill,
    routeQuestion,
    saveSkillArtifact,
    slugify,
    suggestSkills,
    uniqueArtifactPath,
    type ArtifactEntry,
    type SkillEntry,
} from '@diffstudy/shared/skills';
import {
    defaultSkillCache,
    formatCheckResult,
    planCheck,
    runCheck,
    runPromptOnDiffs,
    runSkillOnDiffs,
    type ChatCapable,
    type SkillRunResult,
} from '@diffstudy/shared/skills/runner';
import { buildSkillBrief, type SkillBrief } from '@diffstudy/shared/harness/brief';
import { openInBrowser } from '@diffstudy/shared/harness/open';
import { TOOL_DEFINITIONS, promptTargetArguments } from './tools';
import {
    MAX_LISTED_FILES,
    ProtocolError,
    RESOURCE_NOT_FOUND,
    ToolError,
    artifactLink,
    artifactMimeType,
    artifactUri,
    describeArtifactEntry,
    errorResult,
    fileOf,
    fileStats,
    formatToolError,
    protocolError,
    provenanceFooter,
    renderBudgetedDiff,
    textResult,
    totals,
    type DiffRenderFormat,
    type ToolResult,
} from './results';

export { ToolError, ProtocolError } from './results';
export { TOOL_DEFINITIONS, TOOL_NAMES, MODEL_TOOL_NOTICE } from './tools';

/** Largest artifact `save_artifact` accepts, so a runaway caller cannot fill the disk. */
const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;

const MAX_COMMITS = 100;
const LISTED_ARTIFACT_RESOURCES = 50;

export const MCP_SERVER_INSTRUCTIONS = [
    'DiffStudy explains and checks code changes. Skills: `study` (Study guide), `diagram` (Visual diagram), `quiz` (Quiz me), `security-check` (Security check), and `state-check` (State & workflow check), plus `check`, a code review with the checks the diff needs that ends with a verdict.',
    'By default your own model does the work: call `get_skill_brief` (with `project: true` for a whole codebase instead of a diff), follow its Deliver section, and save HTML results with `save_artifact`.',
    'Call `explain_changes`, `run_skill`, `run_check`, or `ask_about_diff` only when the user asks DiffStudy itself to run them: they spend DiffStudy\'s configured model, and `diffstudy_status` says whether one is set up.',
    'Choose the code with at most one of `staged`, `commit` (+`compare`), or `base` (+`head`); none means local changes. `list_commits` finds SHAs, `suggest_skills` says which skills a diff calls for, and `list_artifacts` and `open_artifact` find saved results.',
    'Always pass `repo` as an absolute path. If you do not know which repository the user means, ask them instead of guessing.',
].join(' ');

export type MCPTransport = 'stdio' | 'http';

export interface MCPDependencies {
    /** Fixed extractor for every call (tests and single-repo use). */
    git?: GitExtractor;
    /** Resolver for per-call repo paths (defaults to the cached factory). */
    resolveGitFn?: (repo?: string) => GitExtractor;
    /** Repository used when a call omits `repo`. */
    defaultRepo?: string;
    loadConfigFn?: () => Config;
    isLLMAvailableFn?: (config: Config) => boolean;
    LLMClientCtor?: new (config: Config) => ChatCapable;
    /** Builds the no-provider notice (probes coding-agent CLIs by default). */
    buildNoticeFn?: (config?: Config) => Promise<UnavailableNotice>;
    cache?: SkillResultCache<SkillRunResult>;
    /** Library folder (defaults to `~/.diffstudy/artifacts`). */
    artifactsDir?: string;
    /** Opens a saved result for the user (defaults to the system browser). */
    openFn?: (target: string) => void;
    /** Opening a browser only makes sense for a local stdio server. */
    transport?: MCPTransport;
    /** Extra repository roots an HTTP server may read (reported by `diffstudy_status`). */
    allowedRepoRoots?: string[];
}

export interface ToolCallContext {
    /** Progress for long runs; wired to `notifications/progress` when the request has a progress token. */
    onProgress?: (progress: number, total: number, message: string) => void | Promise<void>;
}

type Args = Record<string, unknown>;

interface ErrorScope {
    repo?: string;
    target?: DiffTarget;
}

interface ResolvedTarget {
    git: GitExtractor;
    repo: string;
    target: DiffTarget;
}

const LEGACY_ARGUMENTS: Record<string, string> = {
    commit1: 'commit',
    commit2: 'compare',
    branch1: 'base',
    branch2: 'head',
};

function isRecord(value: unknown): value is Args {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
}

function flag(value: unknown): boolean {
    return value === true || value === 'true' || value === '1';
}

function num(value: unknown): number | undefined {
    const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined;
}

function stringList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.map(str).filter((item): item is string => Boolean(item));
}

function joinOr(parts: string[]): string {
    if (parts.length <= 1) return parts[0] ?? '';
    return `${parts.slice(0, -1).join(', ')}, or ${parts[parts.length - 1]}`;
}

function skillNamesHint(withCheck: boolean): string {
    return `Use one of: ${describeSkillNames()}${withCheck ? ', or check' : ''}.`;
}

function resolveFormat(value: unknown): ExplainDiffFormat | undefined {
    return value === 'html' || value === 'markdown' || value === 'notion' ? value : undefined;
}

function resolveTheme(value: unknown): DiagramTheme | undefined {
    return value === 'light' || value === 'dark' ? value : undefined;
}

function sanitizeHistory(value: unknown): ChatMessage[] {
    if (!Array.isArray(value)) return [];
    return value
        .filter((entry): entry is { role: 'user' | 'assistant'; content: string } =>
            isRecord(entry)
            && (entry.role === 'user' || entry.role === 'assistant')
            && typeof entry.content === 'string')
        .map((entry) => ({ role: entry.role, content: entry.content }));
}

function matchesFile(file: string, wanted: string): boolean {
    const normalized = wanted.replace(/^\.\//, '').replace(/\/+$/, '');
    return file === normalized || file.startsWith(`${normalized}/`);
}

/** "No changes in local changes." plus a question for the user in MCP argument names. */
function emptyError(target: DiffTarget, allowProject: boolean): DiffStudyError {
    const base = emptyDiffError(target, 'mcp');
    const options = [
        'a commit (commit: "HEAD" for the last one)',
        'a branch (base: "main")',
        ...(allowProject ? ['the whole project (project: true)'] : []),
    ];
    return new DiffStudyError('empty-diff', base.message, `Ask the user whether they mean ${joinOr(options)}.`);
}

function repoError(error: unknown, repo?: string): Error {
    if (error instanceof ToolError) return error;
    return toUserError(error, { repo, surface: 'mcp' });
}

export function createMCPHandlers(deps: MCPDependencies = {}) {
    const loadConfigFn = deps.loadConfigFn ?? loadConfig;
    const isLLMAvailableFn = deps.isLLMAvailableFn ?? isLLMAvailable;
    const LLMClientCtor = deps.LLMClientCtor ?? LLMClient;
    const buildNotice = deps.buildNoticeFn ?? ((config?: Config) => buildUnavailableNotice(config));
    const transport = deps.transport ?? 'stdio';
    const cache = deps.cache ?? defaultSkillCache;
    const savedRuns = new Map<string, string>();
    const artifactsDir = () => deps.artifactsDir ?? getDefaultArtifactDir();
    const defaultRepoDir = () => path.resolve(expandHome(deps.defaultRepo || process.env.DIFFSTUDY_REPO || process.cwd()));

    const resolveGit = (repo?: string): GitExtractor => {
        try {
            if (deps.git) return deps.git;
            if (deps.resolveGitFn) return deps.resolveGitFn(repo ?? deps.defaultRepo);
            return getGitExtractor(repo ?? deps.defaultRepo);
        } catch (error) {
            throw repoError(error, repo);
        }
    };

    const requestedRepo = (args: Args): string | undefined => {
        const repo = str(args.repo);
        return repo ? expandHome(repo) : undefined;
    };

    const repoDirOf = (git: GitExtractor, repo?: string): string =>
        path.resolve(git.repoPath ?? repo ?? defaultRepoDir());

    const rejectLegacyArguments = (args: Args) => {
        const legacy = Object.keys(LEGACY_ARGUMENTS).find((key) => args[key] !== undefined);
        if (legacy) {
            throw new ToolError(`Unknown argument '${legacy}'.`, `Use ${LEGACY_ARGUMENTS[legacy]} instead (commit/compare for commits, base/head for branches).`);
        }
    };

    const resolveTargetFor = async (args: Args, scope: ErrorScope, allowProject: boolean): Promise<ResolvedTarget> => {
        rejectLegacyArguments(args);
        const parsed = parseTarget(args, 'mcp');
        if (parsed.kind === 'project' && !allowProject) {
            throw new ToolError('This tool needs a diff, not the whole project.', 'For the whole project, call get_skill_brief with project: true.');
        }
        const repoArg = requestedRepo(args);
        scope.repo = repoArg;
        const git = resolveGit(repoArg);
        const repo = repoDirOf(git, repoArg);
        scope.repo = repo;
        scope.target = parsed;
        let target = parsed;
        if (typeof git.resolveShortRef === 'function') {
            try {
                target = await resolveTargetRefs(git, parsed);
            } catch {
                target = parsed;
            }
        }
        scope.target = target;
        return { git, repo, target };
    };

    const loadDiffs = async ({ git, target }: ResolvedTarget, allowProject: boolean): Promise<ParsedDiff[]> => {
        const diffs = await getTargetDiffs(git, target, 'mcp');
        if (diffs.length === 0) throw emptyError(target, allowProject);
        return diffs;
    };

    const targetArgs = ({ repo, target }: ResolvedTarget) => ({ repo, ...targetToArgs(target) });

    /** Config and client for DiffStudy's own model, or the no-provider notice as a tool error. */
    const requireModel = async (fallback: string, matched?: string): Promise<{ config: Config; llm: ChatCapable }> => {
        const config = loadConfigFn();
        if (!isLLMAvailableFn(config)) {
            const notice = await buildNotice(config);
            throw new ToolError(formatUnavailable(notice, { surface: 'mcp', fallback, matched }));
        }
        return { config, llm: new LLMClientCtor(config) };
    };

    const briefFallback = (args: Record<string, unknown>) => `call get_skill_brief with ${JSON.stringify(args)}`;

    const saveToLibrary = (
        skillId: string,
        body: string,
        extension: 'html' | 'md',
        metadata: { label?: string; repo?: string; project?: string; scope?: string; focus?: string; source: 'agent' | 'diffstudy'; model?: string },
    ): string => {
        const outPath = uniqueArtifactPath(path.join(artifactsDir(), buildArtifactFilename(skillId, metadata.label, undefined, extension)));
        return saveSkillArtifact({
            skillId,
            ...(extension === 'html' ? { html: body } : { content: body }),
            extension,
            label: metadata.label,
            outPath,
            metadata,
        });
    };

    const entryForPath = (savedPath: string): ArtifactEntry => {
        const entry = resolveArtifact(savedPath, artifactsDir());
        if (entry) return entry;
        return {
            path: savedPath,
            name: path.basename(savedPath),
            format: savedPath.endsWith('.html') ? 'html' : 'markdown',
            size: 0,
            modifiedAt: new Date(),
            kind: 'result',
            label: 'Saved result',
            inLibrary: isLibraryFile(savedPath, artifactsDir()),
        };
    };

    interface SkillDelivery {
        lines: string[];
        structured: Record<string, unknown>;
        links: ReturnType<typeof artifactLink>[];
    }

    /** Save HTML results to the library and describe them; text results are returned as they are. */
    const deliverSkillRun = (
        entry: SkillEntry,
        result: SkillRunResult,
        context: ResolvedTarget & { scope: string; focus?: string; theme?: DiagramTheme; config: Config },
    ): SkillDelivery => {
        if (result.html) {
            const key = [entry.id, result.diffHash, result.format, context.theme ?? '', context.focus ?? '', context.repo].join('|');
            const previous = savedRuns.get(key);
            const reusable = result.cached && previous && resolveArtifact(previous, artifactsDir()) ? previous : undefined;
            const savedPath = reusable ?? saveToLibrary(entry.id, result.html, 'html', {
                label: buildArtifactLabel(path.basename(context.repo), describeTarget(context.target).slug, context.focus),
                repo: context.repo,
                project: path.basename(context.repo),
                scope: context.scope,
                focus: context.focus,
                source: 'diffstudy',
                model: modelLabel(context.config),
            });
            savedRuns.set(key, savedPath);
            const saved = entryForPath(savedPath);
            return {
                lines: [
                    `${entry.label} for ${context.scope.toLowerCase()} is ready${result.cached ? ' (cached)' : ''}.`,
                    `Saved to: ${savedPath}`,
                    `Show it: render that file as an HTML artifact if you can, otherwise call open_artifact with {"ref":"${saved.name}","open":true}. Do not paste the HTML into chat.`,
                ],
                structured: { path: savedPath, uri: artifactUri(saved.name) },
                links: [artifactLink(saved)],
            };
        }

        const lines = [result.content.trim()];
        if (entry.id === 'socratic-tutor') {
            lines.push('---', 'To continue, call ask_about_diff with skill: "quiz", the user\'s answer as question, the same target, and history: the earlier turns plus {"role":"assistant","content":<this reply>}.');
        }
        return { lines, structured: {}, links: [] };
    };

    const buildBrief = async (skillArg: string | undefined, args: Args, scope: ErrorScope): Promise<SkillBrief> => {
        if (!skillArg) throw new ToolError('skill is required.', skillNamesHint(true));
        const isCheck = skillArg.toLowerCase() === 'check';
        const entry = isCheck ? undefined : resolveSkill(skillArg);
        if (!isCheck && !entry) throw new ToolError(`Unknown skill '${skillArg}'.`, skillNamesHint(true));

        const resolved = await resolveTargetFor(args, scope, true);
        if (isCheck && resolved.target.kind === 'project') {
            throw new ToolError('Check needs a diff, not the whole project.', 'Choose local changes (no target), staged: true, commit, or base.');
        }
        const diffs = resolved.target.kind === 'project' ? undefined : await loadDiffs(resolved, true);
        const commitSubject = resolved.target.kind === 'commit' && !resolved.target.compare && typeof resolved.git.getCommitSubject === 'function'
            ? await resolved.git.getCommitSubject(resolved.target.commit) ?? undefined
            : undefined;

        return buildSkillBrief({
            skillId: isCheck ? 'check' : entry!.id,
            repoDir: resolved.repo,
            target: resolved.target,
            diffs,
            format: resolveFormat(args.format),
            theme: resolveTheme(args.theme),
            focus: str(args.focus),
            commitSubject,
            maxDiffLines: num(args.maxDiffLines) ?? DIFF_BUDGETS.mcp,
            delivery: 'mcp',
            artifactsDir: deps.artifactsDir,
            include: isCheck ? checkInclude(args.include) : undefined,
        });
    };

    /** Check's forced audits (`security-check`, `state-check`) as skill ids. */
    const checkInclude = (value: unknown): string[] => stringList(value).map((item) => {
        const entry = resolveSkill(item);
        if (!entry || entry.goal !== 'check') throw new ToolError(`'${item}' is not a check.`, 'include accepts security-check and state-check.');
        return entry.id;
    });

    const requireSkillArg = (value: unknown): SkillEntry => {
        const name = str(value);
        if (!name) throw new ToolError('skill is required.', skillNamesHint(false));
        const entry = resolveSkill(name);
        if (!entry) {
            const hint = name.toLowerCase() === 'check' ? 'For the pre-merge check, call run_check.' : skillNamesHint(false);
            throw new ToolError(`Unknown skill '${name}'.`, hint);
        }
        return entry;
    };

    const tools: Record<string, (args: Args, scope: ErrorScope, context: ToolCallContext) => Promise<ToolResult>> = {
        async diffstudy_status(args, scope) {
            let config: Config | undefined;
            let configError: string | undefined;
            try {
                config = loadConfigFn();
            } catch (error) {
                configError = error instanceof Error ? error.message : String(error);
            }
            const available = config ? isLLMAvailableFn(config) : false;
            const notice = await buildNotice(config);

            const repoArg = requestedRepo(args);
            scope.repo = repoArg;
            let repo: { path: string; isGitRepo: boolean; branch?: string } | undefined;
            try {
                const git = resolveGit(repoArg);
                const repoPath = repoDirOf(git, repoArg);
                const isGitRepo = typeof git.isRepo === 'function'
                    ? await git.isRepo().catch(() => false)
                    : Boolean(findGitRoot(repoPath));
                const branch = isGitRepo && typeof git.getCurrentBranch === 'function'
                    ? await git.getCurrentBranch().catch(() => undefined)
                    : undefined;
                repo = { path: repoPath, isGitRepo, branch: branch || undefined };
            } catch (error) {
                if (repoArg) throw error;
            }

            const allowedRepoRoots = transport === 'http'
                ? [defaultRepoDir(), ...(deps.allowedRepoRoots ?? (process.env.DIFFSTUDY_ALLOWED_REPO_ROOTS || '').split(delimiter).map((root) => root.trim()).filter(Boolean))]
                : undefined;
            const provider = config?.provider ?? 'unknown';
            const model = config ? effectiveModel(config) : '';
            const agents = notice.found.length > 0 ? notice.found.map((h) => `${h.name} (${h.status})`).join(', ') : 'none found';

            const lines = [
                '# DiffStudy status',
                '',
                `- Version: ${VERSION}`,
                `- AI provider: ${config ? modelLabel(config) : 'none'}${available ? ' (ready)' : ' (not set up)'}${config?.providerSource ? `, ${config.providerSource}` : ''}`,
                configError ? `- Configuration error: ${configError}` : null,
                `- Coding-agent CLIs: ${agents}`,
                repo ? `- Repository: ${repo.path}${repo.isGitRepo ? (repo.branch ? ` (branch ${repo.branch})` : '') : ' (not a git repository)'}` : null,
                `- Library: ${artifactsDir()}`,
                `- Allowed repositories: ${allowedRepoRoots ? allowedRepoRoots.join(', ') : 'any local path (stdio)'}`,
                `- Diff budgets: ${DIFF_BUDGETS.mcp} lines in MCP results, ${DIFF_BUDGETS.brief} in CLI briefs, ${DIFF_BUDGETS.model} for DiffStudy's model`,
                `- Transport: ${transport}`,
                '',
                available
                    ? 'DiffStudy can run its own model (explain_changes, run_skill, run_check, ask_about_diff). Use those only when the user asks; get_skill_brief lets your model do the work.'
                    : 'DiffStudy\'s own model is not set up, so use get_skill_brief and do the work with your model. The user can set one up with `diffstudy config`.',
            ].filter((line): line is string => line !== null);

            return textResult(lines.join('\n'), {
                version: VERSION,
                provider,
                model,
                available,
                providerSource: config?.providerSource,
                codingAgents: notice.found.map((h) => ({ id: h.id, name: h.name, status: h.status, usable: h.usable })),
                transport,
                defaultRepo: defaultRepoDir(),
                repo,
                artifactsDir: artifactsDir(),
                allowedRepoRoots,
                budgets: { ...DIFF_BUDGETS },
            });
        },

        async get_diff(args, scope) {
            const resolved = await resolveTargetFor(args, scope, false);
            const { scope: label, gitCommand } = describeTarget(resolved.target);
            let diffs = await loadDiffs(resolved, false);

            const wanted = stringList(args.files);
            if (wanted.length > 0) {
                diffs = diffs.filter((diff) => wanted.some((file) => matchesFile(fileOf(diff), file)));
                if (diffs.length === 0) {
                    throw new ToolError(`None of ${wanted.join(', ')} changed in ${label.toLowerCase()}.`, 'Call get_diff with stat: true to see the changed files.');
                }
            }

            const { additions, deletions } = totals(diffs);
            const stats = fileStats(diffs);
            const listed = stats.slice(0, MAX_LISTED_FILES);
            const base = { scope: label, repo: resolved.repo, files: listed, fileCount: stats.length, additions, deletions, gitCommand };

            if (flag(args.stat)) {
                const lines = [
                    `# ${label}`,
                    '',
                    `${stats.length} file(s), +${additions} -${deletions}`,
                    '',
                    ...listed.map((s) => `- \`${s.file}\` (${s.status}) +${s.additions} -${s.deletions}`),
                    ...(stats.length > listed.length ? [`- ...and ${stats.length - listed.length} more (run \`${gitCommand} --stat\`)`] : []),
                ];
                return textResult(lines.join('\n'), { ...base, format: 'stat' });
            }

            const format: DiffRenderFormat = args.format === 'json' || args.format === 'raw' ? args.format : 'markdown';
            const rendered = renderBudgetedDiff(diffs, num(args.maxDiffLines) ?? DIFF_BUDGETS.mcp, format, { scope: label, gitCommand, repo: resolved.repo });
            return textResult(rendered.text, { ...base, format, omitted: rendered.omitted.slice(0, MAX_LISTED_FILES) });
        },

        async list_commits(args, scope) {
            const repoArg = requestedRepo(args);
            scope.repo = repoArg;
            const git = resolveGit(repoArg);
            const repo = repoDirOf(git, repoArg);
            scope.repo = repo;
            const limit = Math.min(MAX_COMMITS, Math.max(1, Math.floor(num(args.limit) ?? 10)));
            const commits = (await git.getCommitHistory(limit)).map((commit) => {
                const date = new Date(commit.date);
                return {
                    sha: commit.hash,
                    shortSha: commit.hash.slice(0, 7),
                    date: Number.isNaN(date.getTime()) ? commit.date : date.toISOString(),
                    subject: commit.message.split('\n')[0],
                    author: commit.author,
                };
            });
            if (commits.length === 0) {
                return textResult(`No commits yet in ${repo}.`, { repo, commits: [] });
            }
            const lines = commits.map((c) => `- \`${c.shortSha}\` ${c.date.slice(0, 10)} ${c.subject}${c.author ? ` (${c.author})` : ''}`);
            return textResult(
                `# Recent commits in ${repo}\n\n${lines.join('\n')}\n\nPass a SHA as \`commit\` to get_diff, get_skill_brief, or the other tools.`,
                { repo, commits },
            );
        },

        async suggest_skills(args, scope) {
            const resolved = await resolveTargetFor(args, scope, false);
            const diffs = await loadDiffs(resolved, false);
            const label = describeTarget(resolved.target).scope;
            const base = targetArgs(resolved);
            // The agent asked explicitly, so report signals even when background hints are off.
            const mode = getSkillsBackgroundMode();
            const suggestions = suggestSkills(diffs, mode === 'off' ? 'suggest' : mode).map((s) => {
                const entry = resolveSkill(s.skillId)!;
                return {
                    skill: entry.name,
                    id: entry.id,
                    label: entry.label,
                    reason: s.reason,
                    evidence: s.evidence,
                    briefArgs: { skill: entry.name, ...base },
                };
            });
            const checkArgs = { skill: 'check', ...base };

            const lines = suggestions.length > 0
                ? [
                    `# Suggested skills for ${label.toLowerCase()}`,
                    '',
                    ...suggestions.map((s) => [
                        `- **${s.label}** (\`${s.skill}\`): ${s.reason}`,
                        s.evidence.length > 0 ? `  Evidence: ${s.evidence.map((e) => `\`${e}\``).join(', ')}` : null,
                        `  Build it: get_skill_brief with ${JSON.stringify(s.briefArgs)}`,
                    ].filter(Boolean).join('\n')),
                ]
                : [
                    `No skill signals in ${label.toLowerCase()}. A plain explanation is probably enough; for a guided walkthrough use get_skill_brief with ${JSON.stringify({ skill: 'study', ...base })}.`,
                ];
            lines.push('', `Before merging, the full check: get_skill_brief with ${JSON.stringify(checkArgs)}.`);
            return textResult(lines.join('\n'), { scope: label, suggestions, checkArgs });
        },

        async get_skill(args) {
            const name = str(args.skill);
            if (!name) {
                const skills = SKILL_REGISTRY.map((entry) => ({
                    id: entry.id,
                    name: entry.name,
                    label: entry.label,
                    goal: entry.goal,
                    output: entry.output,
                    cost: entry.cost,
                    summary: entry.summary,
                }));
                const lines = skills.map((s) => `- **${s.label}** (\`${s.name}\`, id \`${s.id}\`): ${s.summary}. Goal: ${s.goal}; output: ${s.output}; cost: ${s.cost}.`);
                return textResult(
                    `# DiffStudy skills\n\n${lines.join('\n')}\n\nPlus \`check\`: a code review with the checks the diff needs, ending with a verdict.\n\nTo run one with your own model, call get_skill_brief with the skill name.`,
                    { skills },
                );
            }

            const entry = resolveSkill(name);
            if (!entry) throw new ToolError(`Unknown skill '${name}'.`, skillNamesHint(false));
            const reference = str(args.reference);
            if (reference) {
                const text = loadSkillReference(entry.id, reference);
                return textResult(text, { id: entry.id, name: entry.name, label: entry.label, reference });
            }

            const skill = loadSkill(entry.id);
            const meta = [
                `# ${entry.label} (\`${entry.name}\`, id \`${entry.id}\`)`,
                `- Directory: \`${skill.dir}\``,
                skill.kitDir ? `- Kit: \`${skill.kitDir}\`` : null,
                skill.scriptsDir ? `- Scripts: \`${skill.scriptsDir}\`` : null,
                skill.examplesDir ? `- Examples: \`${skill.examplesDir}\`` : null,
                skill.references.length > 0 ? `- References (read with \`reference\`): ${skill.references.join(', ')}` : null,
            ].filter(Boolean).join('\n');
            return textResult(`${meta}\n\n---\n\n${skill.body}`, {
                id: entry.id,
                name: entry.name,
                label: entry.label,
                references: skill.references,
                dir: skill.dir,
            });
        },

        async get_skill_brief(args, scope) {
            const brief = await buildBrief(str(args.skill), args, scope);
            const isCheck = brief.skillId === 'check';
            const name = isCheck ? 'check' : resolveSkill(brief.skillId)?.name ?? brief.skillId;
            const saveArgs = brief.outputPath
                ? {
                    skill: brief.skillId,
                    label: brief.label,
                    repo: brief.repo,
                    scope: brief.scope,
                    focus: brief.focus,
                    format: brief.format === 'html' ? 'html' : 'markdown',
                }
                : undefined;
            return textResult(brief.text, {
                skill: name,
                title: brief.title,
                label: brief.label,
                scope: brief.scope,
                format: brief.format,
                outputPath: brief.outputPath,
                omittedFiles: brief.omittedFiles,
                repo: brief.repo,
                project: brief.project,
                focus: brief.focus,
                saveArgs,
            });
        },

        async save_artifact(args) {
            const skillArg = str(args.skill);
            if (!skillArg) throw new ToolError('skill is required.', skillNamesHint(true));
            const lowered = skillArg.toLowerCase();
            const skillId = resolveSkill(skillArg)?.id ?? (lowered === 'check' || lowered === 'review' ? lowered : undefined);
            if (!skillId) throw new ToolError(`Unknown skill '${skillArg}'.`, skillNamesHint(true));

            const content = typeof args.content === 'string' ? args.content : '';
            if (!content.trim()) throw new ToolError('content is required.', 'Pass the complete HTML document or Markdown report as content.');
            if (Buffer.byteLength(content, 'utf-8') > MAX_ARTIFACT_BYTES) {
                throw new ToolError(`content is larger than ${MAX_ARTIFACT_BYTES / (1024 * 1024)} MB.`, 'Save a shorter document.');
            }

            const html = extractHtmlDocument(content);
            const isHtml = args.format === 'html' || (args.format !== 'markdown' && html !== null);
            const repoArg = requestedRepo(args);
            const repo = repoArg ? path.resolve(repoArg) : undefined;
            const project = repo ? path.basename(repo) : undefined;
            const scopeArg = str(args.scope);
            const focus = str(args.focus);
            const label = str(args.label) ?? (project ? buildArtifactLabel(project, slugify(scopeArg ?? 'changes', 'changes'), focus) : undefined);

            const savedPath = saveToLibrary(skillId, isHtml ? html ?? content : content, isHtml ? 'html' : 'md', {
                label,
                repo,
                project,
                scope: scopeArg,
                focus,
                source: 'agent',
            });
            const saved = entryForPath(savedPath);

            let opened = false;
            let note: string | null = null;
            if (flag(args.open)) {
                if (transport === 'http') {
                    note = 'Not opened: this DiffStudy server runs over HTTP and cannot open a browser for the user. Give them the path instead.';
                } else {
                    (deps.openFn ?? openInBrowser)(savedPath);
                    opened = true;
                }
            }

            const lines = [
                `Saved ${saved.label} (${isHtml ? 'HTML' : 'Markdown'}) to ${savedPath}${opened ? ' and opened it in the browser' : ''}.`,
                `Link: ${artifactUri(saved.name)}`,
                note,
            ].filter(Boolean);
            return textResult(lines.join('\n'), { ...describeArtifactEntry(saved), opened }, [artifactLink(saved)]);
        },

        async list_artifacts(args) {
            const skillArg = str(args.skill);
            if (skillArg && !resolveSkill(skillArg) && !['check', 'review'].includes(skillArg.toLowerCase())) {
                throw new ToolError(`Unknown skill '${skillArg}'.`, skillNamesHint(true));
            }
            const limitArg = num(args.limit);
            const limit = limitArg === undefined ? 20 : Math.max(0, Math.floor(limitArg));
            const dir = artifactsDir();
            const entries = listArtifacts({ limit, skill: skillArg, project: str(args.project), dir });
            const artifacts = entries.map(describeArtifactEntry);

            if (entries.length === 0) {
                const filtered = skillArg || str(args.project) ? ' matching that filter' : '';
                return textResult(`No saved results${filtered} yet in ${dir}.`, { dir, artifacts });
            }
            const rows = entries.map((entry) => {
                const date = entry.modifiedAt.toISOString().slice(0, 16).replace('T', ' ');
                return `| ${date} | ${entry.label} | ${entry.project ?? ''} | ${entry.scope ?? ''} | \`${entry.name}\` |`;
            });
            const text = [
                `# Library (${dir})`,
                '',
                '| Saved | Kind | Project | Subject | File |',
                '|---|---|---|---|---|',
                ...rows,
                '',
                'Open one with open_artifact (ref: the file name, its artifact:// link, or "latest").',
            ].join('\n');
            return textResult(text, { dir, artifacts });
        },

        async open_artifact(args) {
            const rawRef = str(args.ref) ?? 'latest';
            const ref = rawRef.startsWith('artifact://') ? decodeURIComponent(rawRef.slice('artifact://'.length)) : rawRef;
            if (/^\d+$/.test(ref.trim())) {
                // Positions shift as results are saved and depend on list filters; names do not.
                throw new ToolError(`'${ref}' is a list position, not a saved result.`, 'Pass the file name or artifact:// link from list_artifacts, or "latest".');
            }
            const entry = resolveArtifact(ref, artifactsDir());
            if (!entry) throw new ToolError(`No saved result matches '${rawRef}'.`, 'Call list_artifacts to see what is saved.');
            if (!entry.inLibrary) {
                if (transport === 'http') {
                    throw new ToolError(`'${rawRef}' is not in the DiffStudy library.`, 'Over HTTP only saved results can be opened. Call list_artifacts to see them.');
                }
                let real: string;
                try {
                    real = fs.realpathSync(entry.path);
                } catch {
                    throw new ToolError(`No saved result matches '${rawRef}'.`, 'Call list_artifacts to see what is saved.');
                }
                if (!/\.(?:html?|md)$/i.test(entry.path) || !/\.(?:html?|md)$/i.test(real)) {
                    throw new ToolError(`'${rawRef}' is not an HTML or Markdown file.`, 'Pass a saved result: latest, or a file name from list_artifacts.');
                }
            }

            let opened = false;
            if (flag(args.open)) {
                if (transport === 'http') {
                    throw new ToolError('Opening a browser only works when DiffStudy runs locally over stdio.', `Use read: true to get the content, or give the user the path: ${entry.path}`);
                }
                (deps.openFn ?? openInBrowser)(entry.path);
                opened = true;
            }

            const uri = artifactUri(entry.name);
            const extra: ToolResult['content'] = [artifactLink(entry)];
            if (flag(args.read)) {
                extra.push({ type: 'resource', resource: { uri, mimeType: artifactMimeType(entry.format), text: readArtifact(entry, artifactsDir()) } });
            }
            const lines = [
                `${entry.label}: ${entry.path}${opened ? ' (opened in the browser)' : ''}`,
                entry.scope ? `Subject: ${entry.scope}` : null,
                `Link: ${uri}`,
                flag(args.read) ? 'The content is attached as a resource.' : null,
            ].filter(Boolean);
            return textResult(lines.join('\n'), { ...describeArtifactEntry(entry), opened }, extra);
        },

        async explain_changes(args, scope) {
            const resolved = await resolveTargetFor(args, scope, false);
            const focus = str(args.focus);
            const { config, llm } = await requireModel(briefFallback({ skill: 'study', ...targetArgs(resolved), ...(focus ? { focus } : {}) }));
            const diffs = await loadDiffs(resolved, false);
            const label = describeTarget(resolved.target).scope;

            const result = await runPromptOnDiffs(llm, diffs, {
                id: 'explain',
                label: 'Explanation',
                prompt: createExplainPrompt,
                suffix: focus ? `Focus the explanation on: ${focus}` : undefined,
                focus,
                cache,
            });

            const provenance = provenanceFrom(config, result, result.durationMs);
            const followUps = getFollowUpSkills().map((entry) => ({
                skill: entry.name,
                label: entry.label,
                args: { skill: entry.name, ...targetArgs(resolved), ...(focus ? { focus } : {}) },
            }));
            const text = [
                `# ${label}`,
                result.content.trim(),
                [
                    '## Go deeper',
                    '',
                    ...followUps.map((f) => `- ${f.label}: run_skill with ${JSON.stringify(f.args)}`),
                    '',
                    'Or build any of them with your own model: get_skill_brief with the same arguments.',
                ].join('\n'),
                provenanceFooter(provenance),
            ].join('\n\n');
            return textResult(text, { scope: label, followUps, provenance });
        },

        async run_skill(args, scope) {
            const entry = requireSkillArg(args.skill);
            const resolved = await resolveTargetFor(args, scope, false);
            const focus = str(args.focus);
            const theme = entry.id === 'visualize-diff' ? resolveTheme(args.theme) ?? 'light' : undefined;
            const format: ExplainDiffFormat = entry.output === 'html' ? resolveFormat(args.format) ?? 'html' : 'markdown';
            const { config, llm } = await requireModel(briefFallback({
                skill: entry.name,
                ...targetArgs(resolved),
                ...(focus ? { focus } : {}),
                ...(args.format ? { format } : {}),
                ...(theme && args.theme ? { theme } : {}),
            }));
            const diffs = await loadDiffs(resolved, false);
            const label = describeTarget(resolved.target).scope;

            const result = await runSkillOnDiffs(llm, entry.id, diffs, {
                format,
                theme,
                scope: label,
                focus,
                refresh: flag(args.refresh),
                cache,
            });
            const provenance = provenanceFrom(config, result, result.durationMs);
            const delivered = deliverSkillRun(entry, result, { ...resolved, scope: label, focus, theme, config });
            return textResult(
                [...delivered.lines, provenanceFooter(provenance)].join('\n\n'),
                { skill: entry.name, id: entry.id, label: entry.label, scope: label, format: result.format, ...delivered.structured, provenance },
                delivered.links,
            );
        },

        async run_check(args, scope, context) {
            const include = checkInclude(args.include);
            const resolved = await resolveTargetFor(args, scope, false);
            // The fallback brief keeps the forced audits, so the agent runs what was asked for.
            const includeArg = include.length > 0 ? { include: include.map((id) => resolveSkill(id)?.name ?? id) } : {};
            const { config, llm } = await requireModel(briefFallback({ skill: 'check', ...targetArgs(resolved), ...includeArg }));
            const diffs = await loadDiffs(resolved, false);
            const label = describeTarget(resolved.target).scope;

            const total = 1 + planCheck(diffs, include).run.length;
            const report = (progress: number, message: string) => {
                if (!context.onProgress) return;
                Promise.resolve(context.onProgress(progress, total, message)).catch(() => {});
            };
            report(0, `Running ${total} part(s)`);
            const started = Date.now();
            const result = await runCheck(llm, diffs, {
                scope: label,
                include,
                refresh: flag(args.refresh),
                cache,
                onSectionDone: (section, done) => report(done, `${section.label} ${section.error ? 'failed' : 'done'}`),
            });
            const provenance = provenanceFrom(config, { cached: result.sections.every((s) => s.cached) }, Date.now() - started);

            const text = [
                `**Verdict:** ${result.verdict ?? 'none given (no part ended with a verdict line)'}`,
                `# Check: ${label}`,
                formatCheckResult({ ...result, verdict: undefined }),
                provenanceFooter(provenance),
            ].join('\n\n');
            return textResult(text, {
                scope: label,
                verdict: result.verdict,
                verdictLevel: result.verdictLevel,
                incomplete: result.incomplete,
                sections: result.sections.map((s) => ({ id: s.id, label: s.label, cached: s.cached, error: s.error, verdict: s.verdict })),
                skipped: result.skipped,
                provenance,
            });
        },

        async ask_about_diff(args, scope, context) {
            const question = str(args.question);
            if (!question) throw new ToolError('question is required.', 'Pass the user\'s question, or their answer when continuing a quiz.');
            const forcedName = str(args.skill);
            const history = sanitizeHistory(args.history);

            type Route = ({ kind: 'skill'; entry: SkillEntry } | { kind: 'check' }) & { matched?: string; requested?: string };
            let route: Route | null = null;
            if (forcedName) {
                route = forcedName.toLowerCase() === 'check'
                    ? { kind: 'check', requested: 'check' }
                    : { kind: 'skill', entry: requireSkillArg(forcedName), requested: forcedName };
            } else if (args.route !== false && args.route !== 'false') {
                const routed = routeQuestion(question);
                if (routed?.kind === 'check') route = { kind: 'check', matched: routed.matched };
                else if (routed) route = { kind: 'skill', entry: routed.entry, matched: routed.matched };
            }

            const resolved = await resolveTargetFor(args, scope, false);
            const routeLabel = route ? (route.kind === 'check' ? 'Check' : route.entry.label) : 'Plain answer';
            const fallback = route
                ? briefFallback({ skill: route.kind === 'check' ? 'check' : route.entry.name, ...targetArgs(resolved), ...(route.kind === 'skill' && route.entry.id !== 'socratic-tutor' ? { focus: question } : {}) })
                : `call get_diff with ${JSON.stringify(targetArgs(resolved))} and answer from it`;
            const { config, llm } = await requireModel(fallback, route ? `Matched ${routeLabel}, not run.` : undefined);
            const diffs = await loadDiffs(resolved, false);
            const label = describeTarget(resolved.target).scope;
            const matched = route?.matched;
            const header = route ? `_Answered with ${routeLabel} (${matched ? `matched "${matched}"` : `asked for ${route.requested}`})._` : null;

            if (route?.kind === 'check') {
                const started = Date.now();
                const result = await runCheck(llm, diffs, {
                    scope: label,
                    cache,
                    onSectionDone: (section, done, total) => {
                        if (context.onProgress) Promise.resolve(context.onProgress(done, total, `${section.label} done`)).catch(() => {});
                    },
                });
                const provenance = provenanceFrom(config, { cached: result.sections.every((s) => s.cached) }, Date.now() - started);
                return textResult(
                    [header, formatCheckResult(result), provenanceFooter(provenance)].filter(Boolean).join('\n\n'),
                    { scope: label, answeredWith: routeLabel, skill: 'check', matched, verdict: result.verdict, verdictLevel: result.verdictLevel, provenance },
                );
            }

            if (route?.kind === 'skill') {
                const entry = route.entry;
                const isTutor = entry.id === 'socratic-tutor';
                const result = await runSkillOnDiffs(llm, entry.id, diffs, {
                    format: entry.output === 'html' ? 'html' : 'markdown',
                    theme: entry.id === 'visualize-diff' ? 'light' : undefined,
                    scope: label,
                    cache,
                    ...(isTutor ? { history, message: question } : { focus: question }),
                });
                const provenance = provenanceFrom(config, result, result.durationMs);
                const delivered = deliverSkillRun(entry, result, { ...resolved, scope: label, focus: isTutor ? undefined : question, config });
                return textResult(
                    [header, ...delivered.lines, provenanceFooter(provenance)].filter(Boolean).join('\n\n'),
                    { scope: label, answeredWith: routeLabel, skill: entry.name, matched, ...delivered.structured, provenance },
                    delivered.links,
                );
            }

            const result = await runPromptOnDiffs(llm, diffs, {
                id: 'question',
                label: 'Answer',
                prompt: (fitted) => createQuestionPrompt(fitted, question),
                focus: question,
                history,
                cache,
            });
            const provenance = provenanceFrom(config, result, result.durationMs);
            return textResult(
                [result.content.trim(), provenanceFooter(provenance)].join('\n\n'),
                { scope: label, answeredWith: routeLabel, provenance },
            );
        },
    };

    const listTools = async () => ({ tools: TOOL_DEFINITIONS.map((definition) => ({ ...definition })) });

    /**
     * Run a tool. Failures come back as `isError` results with one line plus a
     * hint, identical on stdio and HTTP; only an unknown tool is a protocol error.
     */
    const callTool = async (name: string, args: unknown, context: ToolCallContext = {}): Promise<ToolResult> => {
        const handler = Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : undefined;
        if (!handler) {
            throw protocolError(ErrorCode.InvalidParams, `Unknown tool: ${name}. Call tools/list to see the available tools.`);
        }
        const scope: ErrorScope = {};
        try {
            return await handler(isRecord(args) ? args : {}, scope, context);
        } catch (error) {
            if (error instanceof ProtocolError) throw error;
            return errorResult(formatToolError(toUserError(error, { ...scope, surface: 'mcp' })));
        }
    };

    const listResources = async () => {
        const artifacts = listArtifacts({ limit: LISTED_ARTIFACT_RESOURCES, dir: artifactsDir() }).map((entry) => ({
            uri: artifactUri(entry.name),
            name: entry.name,
            title: `${entry.label}: ${entry.name}`,
            description: entry.scope ? `${entry.label} for ${entry.scope}` : `${entry.label} saved in the DiffStudy library`,
            mimeType: artifactMimeType(entry.format),
        }));
        return {
            resources: [
                { uri: 'diff://local', name: 'local-changes', title: 'Local changes', description: `Changes not yet staged, including untracked files (up to ${DIFF_BUDGETS.mcp} lines)`, mimeType: 'text/markdown' },
                { uri: 'diff://staged', name: 'staged-changes', title: 'Staged changes', description: `Changes staged for commit (up to ${DIFF_BUDGETS.mcp} lines)`, mimeType: 'text/markdown' },
                ...SKILL_REGISTRY.map((entry) => ({
                    uri: `skill://${entry.id}`,
                    name: entry.id,
                    title: `${entry.label} skill`,
                    description: entry.summary,
                    mimeType: 'text/markdown',
                })),
                ...artifacts,
            ],
        };
    };

    const listResourceTemplates = async () => ({
        resourceTemplates: [
            {
                uriTemplate: 'skill://{id}/references/{name}',
                name: 'skill-reference',
                title: 'Skill reference file',
                description: 'A reference document from a skill\'s references/ folder (names are listed by get_skill).',
                mimeType: 'text/markdown',
            },
            {
                uriTemplate: 'artifact://{name}',
                name: 'artifact',
                title: 'Saved result',
                description: 'A result in the DiffStudy library, by file name (see list_artifacts).',
            },
        ],
    });

    const readDiffResource = async (uri: string, target: DiffTarget) => {
        const git = resolveGit();
        const repo = repoDirOf(git);
        let diffs: ParsedDiff[];
        try {
            diffs = await getTargetDiffs(git, target, 'mcp');
        } catch (error) {
            throw new Error(formatToolError(toUserError(error, { target, repo, surface: 'mcp' })));
        }
        const { scope, gitCommand } = describeTarget(target);
        const text = diffs.length === 0
            ? `No changes in ${scope.toLowerCase()} in ${repo}.`
            : renderBudgetedDiff(diffs, DIFF_BUDGETS.mcp, 'markdown', { scope, gitCommand, repo }).text;
        return { contents: [{ uri, mimeType: 'text/markdown', text }] };
    };

    const readResource = async (uri: string) => {
        const notFound = () => protocolError(RESOURCE_NOT_FOUND, `Resource not found: ${uri}`);

        if (uri === 'diff://local') return readDiffResource(uri, { kind: 'local' });
        if (uri === 'diff://staged') return readDiffResource(uri, { kind: 'staged' });

        if (uri.startsWith('skill://')) {
            const parts = uri.slice('skill://'.length).split('/').filter(Boolean);
            const entry = parts[0] ? resolveSkill(decodeURIComponent(parts[0])) : undefined;
            if (!entry) throw notFound();
            if (parts.length === 1) {
                return { contents: [{ uri, mimeType: 'text/markdown', text: loadSkill(entry.id).raw }] };
            }
            if (parts.length === 3 && parts[1] === 'references') {
                try {
                    return { contents: [{ uri, mimeType: 'text/markdown', text: loadSkillReference(entry.id, decodeURIComponent(parts[2])) }] };
                } catch {
                    throw notFound();
                }
            }
            throw notFound();
        }

        if (uri.startsWith('artifact://')) {
            const name = decodeURIComponent(uri.slice('artifact://'.length));
            const entry = listArtifacts({ limit: 0, dir: artifactsDir() }).find((candidate) => candidate.name === name);
            if (!entry || !isLibraryFile(entry.path, artifactsDir())) throw notFound();
            try {
                return { contents: [{ uri, mimeType: artifactMimeType(entry.format), text: readArtifact(entry, artifactsDir()) }] };
            } catch {
                throw notFound();
            }
        }

        throw notFound();
    };

    const CHECK_PROMPT = {
        name: 'check',
        title: 'Check',
        description: 'Code review plus the security and state checks the diff calls for, ending with a verdict',
    };

    const listPrompts = async () => ({
        prompts: [
            ...SKILL_REGISTRY.map((entry) => ({
                name: entry.name,
                title: entry.label,
                description: entry.summary,
                arguments: [
                    ...promptTargetArguments(true),
                    { name: 'focus', description: 'A question or area to focus on', required: false },
                    ...(entry.id === 'visualize-diff' ? [{ name: 'theme', description: 'light or dark', required: false }] : []),
                ],
            })),
            {
                ...CHECK_PROMPT,
                arguments: promptTargetArguments(false),
            },
        ],
    });

    const getPrompt = async (name: string, args: Record<string, string> = {}) => {
        const entry = SKILL_REGISTRY.find((candidate) => candidate.name === name);
        if (!entry && name !== CHECK_PROMPT.name) {
            throw protocolError(ErrorCode.InvalidParams, `Unknown prompt: ${name}. Use one of: ${[...SKILL_REGISTRY.map((e) => e.name), 'check'].join(', ')}.`);
        }
        const scope: ErrorScope = {};
        let brief: SkillBrief;
        try {
            brief = await buildBrief(entry ? entry.id : 'check', args, scope);
        } catch (error) {
            throw protocolError(ErrorCode.InvalidParams, formatToolError(toUserError(error, { ...scope, surface: 'mcp' })));
        }
        return {
            description: entry ? `${entry.label}: ${entry.summary}` : CHECK_PROMPT.description,
            messages: [{ role: 'user' as const, content: { type: 'text' as const, text: brief.text } }],
        };
    };

    return { listTools, callTool, listResources, listResourceTemplates, readResource, listPrompts, getPrompt };
}

export type MCPHandlers = ReturnType<typeof createMCPHandlers>;

/** The SDK server with every handler wired, ready to connect to a transport. */
export function createMCPServer(handlers: MCPHandlers = createMCPHandlers({ transport: 'stdio' })): Server {
    const server = new Server(
        { name: 'diffstudy', version: VERSION },
        {
            capabilities: { tools: {}, resources: {}, prompts: {} },
            instructions: MCP_SERVER_INSTRUCTIONS,
        },
    );

    server.setRequestHandler(ListToolsRequestSchema, handlers.listTools);

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
        const progressToken = request.params._meta?.progressToken;
        const onProgress = progressToken !== undefined
            ? (progress: number, total: number, message: string) => extra.sendNotification({
                method: 'notifications/progress',
                params: { progressToken, progress, total, message },
            })
            : undefined;
        return await handlers.callTool(request.params.name, request.params.arguments, { onProgress });
    });

    server.setRequestHandler(ListResourcesRequestSchema, handlers.listResources);
    server.setRequestHandler(ListResourceTemplatesRequestSchema, handlers.listResourceTemplates);
    server.setRequestHandler(ReadResourceRequestSchema, (request) => handlers.readResource(request.params.uri));
    server.setRequestHandler(ListPromptsRequestSchema, handlers.listPrompts);
    server.setRequestHandler(GetPromptRequestSchema, (request) => handlers.getPrompt(request.params.name, request.params.arguments));
    return server;
}

export async function startMCPServer(options: { repo?: string } = {}) {
    const server = createMCPServer(createMCPHandlers({ defaultRepo: options.repo, transport: 'stdio' }));
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('DiffStudy MCP server running on stdio');
}

if (import.meta.main) {
    startMCPServer().catch(console.error);
}
