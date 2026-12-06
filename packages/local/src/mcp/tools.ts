import { DIFF_BUDGETS } from '@diffstudy/shared/git/budget';
import { SKILL_REGISTRY } from '@diffstudy/shared/skills/registry';

/** Every tool that runs DiffStudy's own model starts its description with this. */
export const MODEL_TOOL_NOTICE = "Runs DiffStudy's configured model (spends tokens or subscription). Use only when the user asks DiffStudy to run it; otherwise use get_skill_brief.";

type JsonSchema = Record<string, unknown>;

export interface ToolAnnotations {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
}

export interface ToolDefinition {
    name: string;
    title: string;
    description: string;
    inputSchema: JsonSchema & { type: 'object' };
    outputSchema?: JsonSchema & { type: 'object' };
    annotations: ToolAnnotations;
}

const SKILL_NAMES = SKILL_REGISTRY.map((entry) => entry.name);
const SKILL_LIST = SKILL_REGISTRY.map((entry) => `\`${entry.name}\` (${entry.label})`).join(', ');

const REPO_PROPERTY = {
    repo: {
        type: 'string',
        description: 'Absolute path of the git repository (`~` is expanded). Defaults to the server\'s repository. If you do not know the path, ask the user.',
    },
};

export const TARGET_PROPERTIES = {
    ...REPO_PROPERTY,
    staged: { type: 'boolean', description: 'Staged changes (index vs HEAD) instead of local changes.' },
    commit: { type: 'string', description: 'One commit (`<sha>^..<sha>`), or the older side of a range with `compare`. `HEAD` is the last commit.' },
    compare: { type: 'string', description: 'Newer commit of a range; needs `commit`.' },
    base: { type: 'string', description: 'Base branch, like a pull request: `base...head` from the merge base.' },
    head: { type: 'string', description: 'Branch compared with `base`. Default: HEAD. Needs `base`.' },
    direct: { type: 'boolean', description: 'With `base`: compare `base..head` directly instead of from the merge base.' },
};

const PROJECT_PROPERTY = {
    project: { type: 'boolean', description: 'The whole project as it is today instead of a diff. Combine with `focus` to pick a module or question.' },
};

const TARGET_HELP = 'Choose the code with at most one of `staged`, `commit` (+`compare`), or `base` (+`head`, `direct`); none means local changes, including untracked files.';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const MODEL_RUN = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };
/** A model run that also saves its result to the library (adds files, never overwrites). */
const MODEL_RUN_SAVES = { ...MODEL_RUN, readOnlyHint: false };

const PROVENANCE_SCHEMA = {
    type: 'object',
    properties: {
        provider: { type: 'string' },
        model: { type: 'string' },
        durationMs: { type: 'number' },
        cached: { type: 'boolean' },
        usage: {
            type: 'object',
            properties: { inputTokens: { type: 'number' }, outputTokens: { type: 'number' } },
        },
    },
    required: ['provider', 'model', 'cached'],
};

const OMITTED_SCHEMA = {
    type: 'array',
    items: {
        type: 'object',
        properties: {
            file: { type: 'string' },
            additions: { type: 'number' },
            deletions: { type: 'number' },
            reason: { type: 'string', description: 'budget, generated, binary, too-large or file-limit (the last two were not read).' },
            untracked: { type: 'boolean', description: 'New and untracked: read the file itself; git diff shows nothing for it.' },
        },
        required: ['file', 'additions', 'deletions'],
    },
};

const FILE_STAT_SCHEMA = {
    type: 'array',
    items: {
        type: 'object',
        properties: {
            file: { type: 'string' },
            status: { type: 'string' },
            additions: { type: 'number' },
            deletions: { type: 'number' },
        },
        required: ['file', 'additions', 'deletions'],
    },
};

const ARTIFACT_SCHEMA = {
    type: 'object',
    properties: {
        name: { type: 'string' },
        path: { type: 'string' },
        uri: { type: 'string' },
        label: { type: 'string' },
        kind: { type: 'string' },
        skill: { type: 'string' },
        format: { type: 'string' },
        size: { type: 'number' },
        modifiedAt: { type: 'string' },
        project: { type: 'string' },
        scope: { type: 'string' },
        focus: { type: 'string' },
        source: { type: 'string' },
    },
    required: ['name', 'path', 'uri', 'format'],
};

function objectSchema(properties: Record<string, unknown>, required: string[] = []): JsonSchema & { type: 'object' } {
    return { type: 'object', properties, ...(required.length > 0 ? { required } : {}) };
}

function tool(
    name: string,
    title: string,
    description: string,
    hints: Omit<ToolAnnotations, 'title'>,
    input: { properties: Record<string, unknown>; required?: string[] },
    output: JsonSchema & { type: 'object' },
): ToolDefinition {
    return {
        name,
        title,
        description,
        inputSchema: objectSchema(input.properties, input.required),
        outputSchema: output,
        annotations: { title, ...hints },
    };
}

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
    tool(
        'diffstudy_status',
        'DiffStudy status',
        'Show how DiffStudy is set up: AI provider and model, whether it can run, coding-agent CLIs found on this machine, default repository, library folder, allowed repository roots, diff budgets, and version. Call it first when unsure whether DiffStudy can run its own model.',
        READ_ONLY,
        { properties: { ...REPO_PROPERTY } },
        objectSchema({
            version: { type: 'string' },
            provider: { type: 'string' },
            model: { type: 'string' },
            available: { type: 'boolean' },
            providerSource: { type: 'string' },
            codingAgents: {
                type: 'array',
                items: objectSchema({ id: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' }, usable: { type: 'boolean' } }, ['id', 'name', 'status', 'usable']),
            },
            transport: { type: 'string' },
            defaultRepo: { type: 'string' },
            repo: objectSchema({ path: { type: 'string' }, isGitRepo: { type: 'boolean' }, branch: { type: 'string' } }, ['path', 'isGitRepo']),
            artifactsDir: { type: 'string' },
            allowedRepoRoots: { type: 'array', items: { type: 'string' } },
            budgets: objectSchema({ brief: { type: 'number' }, mcp: { type: 'number' }, model: { type: 'number' } }),
        }, ['version', 'provider', 'model', 'available', 'codingAgents', 'transport', 'artifactsDir', 'budgets']),
    ),
    tool(
        'get_diff',
        'Get a diff',
        `Get the changes for a target as Markdown, JSON, or a raw unified diff. ${TARGET_HELP} Large diffs are trimmed to a line budget (default ${DIFF_BUDGETS.mcp}); files left out are listed with their +/- counts and the git command that shows them. Use \`stat: true\` for just the file list, and \`files\` to read specific files.`,
        READ_ONLY,
        {
            properties: {
                ...TARGET_PROPERTIES,
                format: { type: 'string', enum: ['markdown', 'json', 'raw'], description: 'Output format. Default: markdown.' },
                stat: { type: 'boolean', description: 'Only list changed files with +/- counts.' },
                files: { type: 'array', items: { type: 'string' }, description: 'Only these files (repository-relative paths or folder prefixes).' },
                maxDiffLines: { type: 'number', description: `Rendered diff lines to include. 0 disables the budget. Default: ${DIFF_BUDGETS.mcp}.` },
            },
        },
        objectSchema({
            scope: { type: 'string' },
            repo: { type: 'string' },
            format: { type: 'string' },
            files: FILE_STAT_SCHEMA,
            additions: { type: 'number' },
            deletions: { type: 'number' },
            omitted: OMITTED_SCHEMA,
            gitCommand: { type: 'string' },
        }, ['scope', 'files', 'additions', 'deletions']),
    ),
    tool(
        'list_commits',
        'List recent commits',
        'List recent commits (newest first) with short SHAs, so you can pass one as `commit` to the other tools.',
        READ_ONLY,
        {
            properties: {
                ...REPO_PROPERTY,
                limit: { type: 'number', description: 'How many commits. Default: 10, at most 100.' },
            },
        },
        objectSchema({
            repo: { type: 'string' },
            commits: {
                type: 'array',
                items: objectSchema({
                    sha: { type: 'string' },
                    shortSha: { type: 'string' },
                    date: { type: 'string' },
                    subject: { type: 'string' },
                    author: { type: 'string' },
                }, ['sha', 'shortSha', 'subject']),
            },
        }, ['commits']),
    ),
    tool(
        'suggest_skills',
        'Suggest skills for a diff',
        `Without calling any model, inspect a diff for signals (security-sensitive code, state and workflow logic, large changes) and say which DiffStudy skills would help, with evidence. Each suggestion includes the exact \`get_skill_brief\` arguments. ${TARGET_HELP}`,
        READ_ONLY,
        { properties: { ...TARGET_PROPERTIES } },
        objectSchema({
            scope: { type: 'string' },
            suggestions: {
                type: 'array',
                items: objectSchema({
                    skill: { type: 'string' },
                    id: { type: 'string' },
                    label: { type: 'string' },
                    reason: { type: 'string' },
                    evidence: { type: 'array', items: { type: 'string' } },
                    briefArgs: { type: 'object' },
                }, ['skill', 'id', 'label', 'reason', 'evidence', 'briefArgs']),
            },
            checkArgs: { type: 'object' },
        }, ['scope', 'suggestions']),
    ),
    tool(
        'get_skill',
        'Get skill instructions',
        `Without \`skill\`, list DiffStudy's skills: ${SKILL_LIST}. With \`skill\`, return its SKILL.md instructions, or one reference file with \`reference\`. To run a skill on code, prefer get_skill_brief, which bundles the instructions with the diff.`,
        READ_ONLY,
        {
            properties: {
                skill: { type: 'string', description: `Skill name (${SKILL_NAMES.join(', ')}), id, or label.` },
                reference: { type: 'string', description: 'A file in the skill\'s references/ folder, e.g. `craft.md`.' },
            },
        },
        objectSchema({
            skills: {
                type: 'array',
                items: objectSchema({
                    id: { type: 'string' },
                    name: { type: 'string' },
                    label: { type: 'string' },
                    goal: { type: 'string' },
                    output: { type: 'string' },
                    cost: { type: 'string' },
                    summary: { type: 'string' },
                }, ['id', 'name', 'label', 'summary']),
            },
            id: { type: 'string' },
            name: { type: 'string' },
            label: { type: 'string' },
            reference: { type: 'string' },
            references: { type: 'array', items: { type: 'string' } },
            dir: { type: 'string' },
        }),
    ),
    tool(
        'get_skill_brief',
        'Get a skill brief (your model does the work)',
        `Get everything you need to run a DiffStudy skill with your own model, without DiffStudy calling one: the instructions, the diff (trimmed to a budget) or a whole-project subject, and how to save and show the result. \`skill\` is ${SKILL_LIST}, or \`check\` for the pre-merge check. ${TARGET_HELP} Follow the brief's Deliver section; it ends with \`save_artifact\` for HTML results.`,
        READ_ONLY,
        {
            properties: {
                skill: { type: 'string', description: `${SKILL_NAMES.join(', ')}, or check.` },
                ...TARGET_PROPERTIES,
                ...PROJECT_PROPERTY,
                focus: { type: 'string', description: 'The user\'s question, or the area to center the result on.' },
                format: { type: 'string', enum: ['html', 'markdown', 'notion'], description: 'Output format for study and diagram. Default: html.' },
                theme: { type: 'string', enum: ['light', 'dark'], description: 'Theme for diagram. Default: light.' },
                maxDiffLines: { type: 'number', description: `Rendered diff lines to inline. 0 disables the budget. Default: ${DIFF_BUDGETS.mcp}.` },
                include: { type: 'array', items: { type: 'string', enum: ['security-check', 'state-check'] }, description: 'check only: audits to include even when the diff shows no sign of needing them.' },
            },
            required: ['skill'],
        },
        objectSchema({
            skill: { type: 'string' },
            title: { type: 'string' },
            label: { type: 'string' },
            scope: { type: 'string' },
            format: { type: 'string' },
            outputPath: { type: 'string' },
            omittedFiles: OMITTED_SCHEMA,
            repo: { type: 'string' },
            project: { type: 'string' },
            focus: { type: 'string' },
            saveArgs: { type: 'object' },
        }, ['skill', 'title', 'label', 'scope', 'format', 'repo', 'project']),
    ),
    tool(
        'save_artifact',
        'Save a result to the library',
        'Save a result you built (a complete HTML document or a Markdown report) to the DiffStudy library. Never overwrites: a taken name gets -2, -3. Pass the `label`, `repo`, `scope`, and `focus` from the brief so the library can filter it. Returns the path and an `artifact://` link.',
        { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        {
            properties: {
                skill: { type: 'string', description: `Skill that produced it (${SKILL_NAMES.join(', ')}) or check.` },
                content: { type: 'string', description: 'The complete HTML document or Markdown report.' },
                format: { type: 'string', enum: ['html', 'markdown'], description: 'Default: html when `content` contains an HTML document, otherwise markdown.' },
                label: { type: 'string', description: 'Short subject for the file name, e.g. the brief\'s `label`.' },
                repo: { type: 'string', description: 'Repository the result is about (absolute path).' },
                scope: { type: 'string', description: 'What it covers, e.g. "Commit abc1234".' },
                focus: { type: 'string', description: 'The question or area it centers on.' },
                open: { type: 'boolean', description: 'Also open it in the user\'s browser (local stdio server only). Default: false.' },
            },
            required: ['skill', 'content'],
        },
        objectSchema({
            ...ARTIFACT_SCHEMA.properties,
            opened: { type: 'boolean' },
        }, ['name', 'path', 'uri', 'format', 'opened']),
    ),
    tool(
        'list_artifacts',
        'List saved results',
        'List results saved in the DiffStudy library (study guides, diagrams, checks), newest first, across every project.',
        READ_ONLY,
        {
            properties: {
                limit: { type: 'number', description: 'How many. 0 means all. Default: 20.' },
                skill: { type: 'string', description: `Only one kind: ${SKILL_NAMES.join(', ')}, or check.` },
                project: { type: 'string', description: 'Only results for this project (folder name).' },
            },
        },
        objectSchema({
            dir: { type: 'string' },
            artifacts: { type: 'array', items: ARTIFACT_SCHEMA },
        }, ['dir', 'artifacts']),
    ),
    tool(
        'open_artifact',
        'Open or read a saved result',
        'Find a saved result by `latest`, file name, `artifact://` link, or path (not a list position; those move as results arrive). Returns an `artifact://` link; `read: true` also returns its content, and `open: true` opens it in the user\'s browser (local stdio server only).',
        READ_ONLY,
        {
            properties: {
                ref: { type: 'string', description: '`latest`, a file name or `artifact://` link from list_artifacts, or (over stdio) a path. Default: latest.' },
                read: { type: 'boolean', description: 'Return the content too.' },
                open: { type: 'boolean', description: 'Open it in the browser.' },
            },
        },
        objectSchema({
            ...ARTIFACT_SCHEMA.properties,
            opened: { type: 'boolean' },
        }, ['name', 'path', 'uri', 'format', 'opened']),
    ),
    tool(
        'explain_changes',
        "Explain changes (DiffStudy's model)",
        `${MODEL_TOOL_NOTICE} Explain what changed and why in plain language, then offer deeper follow-ups (study guide, diagram, quiz). ${TARGET_HELP}`,
        MODEL_RUN,
        {
            properties: {
                ...TARGET_PROPERTIES,
                focus: { type: 'string', description: 'A question or area to focus the explanation on.' },
            },
        },
        objectSchema({
            scope: { type: 'string' },
            followUps: {
                type: 'array',
                items: objectSchema({ skill: { type: 'string' }, label: { type: 'string' }, args: { type: 'object' } }, ['skill', 'label', 'args']),
            },
            provenance: PROVENANCE_SCHEMA,
        }, ['scope', 'provenance']),
    ),
    tool(
        'run_skill',
        "Run a skill (DiffStudy's model)",
        `${MODEL_TOOL_NOTICE} Run one skill on a diff: ${SKILL_LIST}. HTML results are saved to the library and returned as a path and \`artifact://\` link; \`quiz\` returns the first question (continue with ask_about_diff, \`skill: "quiz"\` and \`history\`). For checks before merging, use run_check. ${TARGET_HELP}`,
        MODEL_RUN_SAVES,
        {
            properties: {
                skill: { type: 'string', description: `${SKILL_NAMES.join(', ')} (ids and labels work too).` },
                ...TARGET_PROPERTIES,
                focus: { type: 'string', description: 'A question or area to center the result on.' },
                format: { type: 'string', enum: ['html', 'markdown', 'notion'], description: 'Output format for study and diagram. Default: html.' },
                theme: { type: 'string', enum: ['light', 'dark'], description: 'Theme for diagram. Default: light.' },
                refresh: { type: 'boolean', description: 'Ignore a cached result and run again.' },
            },
            required: ['skill'],
        },
        objectSchema({
            skill: { type: 'string' },
            id: { type: 'string' },
            label: { type: 'string' },
            scope: { type: 'string' },
            format: { type: 'string' },
            path: { type: 'string' },
            uri: { type: 'string' },
            provenance: PROVENANCE_SCHEMA,
        }, ['skill', 'id', 'label', 'scope', 'format', 'provenance']),
    ),
    tool(
        'run_check',
        "Pre-merge check (DiffStudy's model)",
        `${MODEL_TOOL_NOTICE} Run a code review plus the security and state & workflow checks the diff calls for, in parallel, and start with one verdict over all of them (the most severe wins; never "Ready to merge" when a part failed or gave none). ${TARGET_HELP}`,
        MODEL_RUN,
        {
            properties: {
                ...TARGET_PROPERTIES,
                include: { type: 'array', items: { type: 'string', enum: ['security-check', 'state-check'] }, description: 'Checks to run even when the diff shows no sign of needing them.' },
                refresh: { type: 'boolean', description: 'Ignore cached results and run again.' },
            },
        },
        objectSchema({
            scope: { type: 'string' },
            verdict: { type: 'string' },
            verdictLevel: { type: 'string', enum: ['ready', 'small-fixes', 'needs-changes', 'incomplete'], description: 'The most severe part wins; incomplete when a part failed or gave no verdict.' },
            sections: {
                type: 'array',
                items: objectSchema({ id: { type: 'string' }, label: { type: 'string' }, cached: { type: 'boolean' }, error: { type: 'boolean' }, verdict: { type: 'string' } }, ['id', 'label', 'cached']),
            },
            incomplete: { type: 'array', items: { type: 'string' }, description: 'Parts that failed or gave no verdict.' },
            skipped: {
                type: 'array',
                items: objectSchema({ id: { type: 'string' }, label: { type: 'string' }, reason: { type: 'string' } }, ['id', 'label', 'reason']),
            },
            provenance: PROVENANCE_SCHEMA,
        }, ['scope', 'sections', 'skipped', 'provenance']),
    ),
    tool(
        'ask_about_diff',
        "Ask about a diff (DiffStudy's model)",
        `${MODEL_TOOL_NOTICE} Answer a question about a diff. Questions that call for a skill ("Is this safe?", "Can this race?", "Quiz me", "Walk me through it", "Is this branch safe to merge?") are answered with that skill or the check; the result says which. Pass \`skill: "quiz"\` with \`history\` to continue a quiz. ${TARGET_HELP}`,
        MODEL_RUN_SAVES,
        {
            properties: {
                question: { type: 'string', description: 'The question, or the learner\'s answer when continuing a quiz.' },
                ...TARGET_PROPERTIES,
                route: { type: 'boolean', description: 'Set to false to answer plainly instead of with a matching skill. Default: true.' },
                skill: { type: 'string', description: `Answer with this skill (${SKILL_NAMES.join(', ')}) or check, e.g. "quiz" to continue a quiz.` },
                history: {
                    type: 'array',
                    description: 'Earlier turns of this conversation, oldest first.',
                    items: objectSchema({ role: { type: 'string', enum: ['user', 'assistant'] }, content: { type: 'string' } }, ['role', 'content']),
                },
            },
            required: ['question'],
        },
        objectSchema({
            scope: { type: 'string' },
            answeredWith: { type: 'string' },
            skill: { type: 'string' },
            matched: { type: 'string' },
            verdict: { type: 'string' },
            verdictLevel: { type: 'string', enum: ['ready', 'small-fixes', 'needs-changes', 'incomplete'], description: 'The most severe part wins; incomplete when a part failed or gave no verdict.' },
            path: { type: 'string' },
            uri: { type: 'string' },
            provenance: PROVENANCE_SCHEMA,
        }, ['scope', 'answeredWith', 'provenance']),
    ),
];

export const TOOL_NAMES = TOOL_DEFINITIONS.map((definition) => definition.name);

/** Prompt arguments shared by every skill prompt (prompt arguments are strings). */
export function promptTargetArguments(includeProject: boolean) {
    return [
        { name: 'repo', description: 'Absolute path of the git repository', required: false },
        { name: 'staged', description: 'Set to "true" for staged changes', required: false },
        { name: 'commit', description: 'One commit, or the older side of a range with compare', required: false },
        { name: 'compare', description: 'Newer commit of a range (needs commit)', required: false },
        { name: 'base', description: 'Base branch (base...head, like a pull request)', required: false },
        { name: 'head', description: 'Branch compared with base (default HEAD)', required: false },
        { name: 'direct', description: 'Set to "true" to compare base..head directly', required: false },
        ...(includeProject ? [{ name: 'project', description: 'Set to "true" for the whole project instead of a diff', required: false }] : []),
    ];
}
