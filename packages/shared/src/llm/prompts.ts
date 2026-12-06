import { ParsedDiff } from '../git';
import { DiffFormatter } from '../git/formatter';
import { loadSkill, resolveSkill, type SkillDefinition } from '../skills';

const formatter = new DiffFormatter();

export type ExplainDiffFormat = 'html' | 'markdown' | 'notion';
export type DiagramTheme = 'light' | 'dark';

export interface SkillPromptOptions {
    /** Delivery format (`html` default for standalone artifacts, `markdown` for inline terminal/chat, `notion` for Notion pages). */
    format?: ExplainDiffFormat;
    /** Visual theme for Visual diagram pages (`light` or `dark`). */
    theme?: DiagramTheme;
    /** Human-readable description of what is being compared (e.g. "Local Changes", "Commit abc1234", "main...feature"). */
    scope?: string;
    /** Optional user focus area or specific question to center the skill output around. */
    focus?: string;
    /** Override skills directory (useful for tests). */
    skillsDir?: string;
    /**
     * `model` (default): DiffStudy's own model answers directly, with the
     * DiffStudy persona. `agent`: a calling agent reads it as part of a brief,
     * so the persona and "return only the document" instructions are left out.
     */
    audience?: 'model' | 'agent';
    /** Appended after the diff, e.g. the "Files left out" section from the budget. */
    omittedNote?: string | null;
}

function persona(options: SkillPromptOptions): string {
    return options.audience === 'agent' ? '' : `${SYSTEM_PROMPT}\n\n`;
}

function diffSection(diffs: ParsedDiff[], options: SkillPromptOptions): string {
    const markdown = formatter.toMarkdown(diffs);
    return options.omittedNote ? `${markdown}\n\n${options.omittedNote}` : markdown;
}

export interface SkillPromptResult {
    skill: SkillDefinition;
    systemPrompt: string;
    userPrompt: string;
    format: ExplainDiffFormat;
}

/**
 * System prompt for diff analysis
 */
export const SYSTEM_PROMPT = `You are DiffStudy, an expert code reviewer and teacher. Your role is to help developers understand git diffs and code changes.

When analyzing diffs:
- Explain what changed in clear, accessible language
- Highlight potential issues, bugs, or improvements
- Note any patterns or best practices (or violations)
- Be concise but thorough

Format:
- In diffs, lines starting with '+' are additions (shown in green)
- Lines starting with '-' are deletions (shown in red)
- Lines starting with ' ' are context (unchanged)

Output Format:
- Use Markdown for formatting
- Use **bold** for emphasis and important terms
- Use \`code blocks\` for code snippets
- Use lists for readability

Keep responses focused and actionable.`;

/**
 * Create a prompt for explaining a diff
 */
export function createExplainPrompt(diffs: ParsedDiff[]): string {
    const diffMarkdown = formatter.toMarkdown(diffs);

    return `Please explain the following code changes. Describe what was changed, why it might have been changed, and any implications:

${diffMarkdown}

Provide a clear, structured explanation that would help someone understand these changes quickly.`;
}

/**
 * Create a prompt for code review
 */
export function createReviewPrompt(diffs: ParsedDiff[]): string {
    const diffMarkdown = formatter.toMarkdown(diffs);

    return `Please review the following code changes. Look for:
- Potential bugs or errors
- Security concerns
- Performance issues
- Code style and best practices
- Suggestions for improvement

${diffMarkdown}

Provide constructive feedback organized by severity (critical, important, minor).`;
}

/**
 * Create a prompt for summarizing changes
 */
export function createSummaryPrompt(diffs: ParsedDiff[]): string {
    const diffMarkdown = formatter.toMarkdown(diffs);

    return `Please provide a brief summary of these changes in 2-3 sentences. Focus on the main purpose and impact:

${diffMarkdown}`;
}

/**
 * Create a prompt for asking questions about a specific change
 */
export function createQuestionPrompt(diffs: ParsedDiff[], question: string): string {
    const diffMarkdown = formatter.toMarkdown(diffs);

    return `Given the following code changes:

${diffMarkdown}

User question: ${question}

Please answer the question based on the diff context provided.`;
}

/**
 * Create a prompt for asking about a specific line/hunk
 */
export function createLineQuestionPrompt(
    diff: ParsedDiff,
    hunkIndex: number,
    question: string
): string {
    const hunk = diff.hunks[hunkIndex];
    if (!hunk) {
        return createQuestionPrompt([diff], question);
    }

    const hunkLines = hunk.lines.map(line => {
        const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
        return prefix + line.content;
    }).join('\n');

    return `In file \`${diff.newFile}\`, looking at this specific change:

\`\`\`diff
${hunk.header}
${hunkLines}
\`\`\`

User question: ${question}

Please answer focusing on this specific change.`;
}

/**
 * Create a prompt for impact analysis
 */
export function createImpactPrompt(diffs: ParsedDiff[]): string {
    const diffMarkdown = formatter.toMarkdown(diffs);

    return `Analyze the potential impact of these changes:

${diffMarkdown}

Consider:
1. What functionality is affected?
2. Are there any breaking changes?
3. What tests might need to be updated?
4. Are there any dependencies that could be impacted?`;
}

/**
 * Create a prompt for structured key-change highlights.
 *
 * The model must return strict JSON so the server can render a ranked list.
 */
export function createHighlightsPrompt(diffs: ParsedDiff[]): string {
    const diffMarkdown = formatter.toMarkdown(diffs);

    return `Analyze these code changes and identify the most important files and hunks.

Return ONLY valid JSON with this exact shape (no markdown fences, no commentary):
{
  "headline": "One sentence summarizing the main purpose and impact",
  "items": [
    {
      "file": "path/to/file",
      "what": "What changed in this file",
      "why": "Why this change matters",
      "risk": "low|medium|high — brief risk note"
    }
  ]
}

Include up to 5 items, ordered by importance. Focus on behavioral changes, API surface, security, and migrations — not lockfiles or generated assets.

${diffMarkdown}`;
}

/**
 * Create a system + user prompt pair backed by the bundled `explain-diff` skill.
 * Produces a guided walkthrough (Background, Intuition, Code Walkthrough, 5-question Quiz)
 * in self-contained HTML (default), Markdown, or Notion format.
 */
export function createExplainDiffSkillPrompt(
    diffs: ParsedDiff[],
    options: SkillPromptOptions = {},
): SkillPromptResult {
    const skill = loadSkill('explain-diff', options.skillsDir);
    const format: ExplainDiffFormat = options.format || 'html';
    const diffMarkdown = diffSection(diffs, options);

    const systemPrompt = `${persona(options)}You are executing the DiffStudy skill "${skill.name}". Follow its instructions faithfully.

---
${skill.body}
---`;

    const deliveryNote = format === 'html'
        ? 'Output a complete, self-contained HTML document starting with `<!DOCTYPE html>` and ending with `</html>` (inline CSS and JavaScript, linked table of contents, simple HTML/CSS diagrams without ASCII art, and keyboard-accessible 5-question quiz with per-option feedback).'
            + (options.audience === 'agent' ? '' : ' Return only the HTML document.')
        : format === 'notion'
            ? 'Deliver the explanation formatted for Notion (native headings, callouts, code blocks, labeled flow layouts, and toggle-formatted quiz options with per-option feedback).'
            : 'Deliver the explanation as clean Markdown for terminal/chat display while keeping the exact four sections (Background with skippable primer, Intuition with concrete before-and-after toy example, Code Walkthrough, and 5-question multiple-choice Quiz with per-option feedback).';

    const scopeLine = options.scope ? `Scope being compared: ${options.scope}\n` : '';
    const focusLine = options.focus ? `Specific focus / question: ${options.focus}\n` : '';

    const userPrompt = `Use the \`explain-diff\` skill to explain the following code changes.

${scopeLine}${focusLine}Requested format: ${format}
${deliveryNote}

${diffMarkdown}`;

    return { skill, systemPrompt, userPrompt, format };
}

/**
 * Create a system + user prompt pair backed by the bundled `visualize-diff` skill.
 * Draws the change as a labeled, interactive diagram of the real files and symbols,
 * with a Before / After toggle and step-through scenarios.
 */
export function createVisualizeDiffSkillPrompt(
    diffs: ParsedDiff[],
    options: SkillPromptOptions = {},
): SkillPromptResult {
    const skill = loadSkill('visualize-diff', options.skillsDir);
    const format: ExplainDiffFormat = options.format === 'markdown' ? 'markdown' : 'html';
    const theme: DiagramTheme = options.theme || 'light';
    const diffMarkdown = diffSection(diffs, options);

    const systemPrompt = `${persona(options)}You are executing the DiffStudy skill "${skill.name}". Follow its instructions faithfully.

---
${skill.body}
---`;

    const deliveryNote = format === 'markdown'
        ? 'Deliver clean Markdown: the one-sentence before → after summary, the change map, the primary view as a Mermaid diagram labeled with real file and symbol names, 2–4 scenarios as numbered steps citing `path:line`, and What to watch.'
        : `Output a complete, self-contained HTML document starting with \`<!DOCTYPE html>\` and ending with \`</html>\`, in the **${theme}** theme: the change map, one interactive diagram of the main behavior change (real file and symbol names on every node, added / changed / removed marked, a Before / After toggle, a detail panel citing \`path:line\`), a step-through player for 2–4 scenarios with toy values, and What to watch.${options.audience === 'agent' ? '' : ' Return only the HTML document.'}`;

    const scopeLine = options.scope ? `Scope being compared: ${options.scope}\n` : '';
    const focusLine = options.focus ? `Specific focus / question: ${options.focus}\n` : '';

    const userPrompt = `Use the \`visualize-diff\` skill to diagram what these code changes do and how they play out when the code runs.

${scopeLine}${focusLine}Theme: ${theme}
Requested format: ${format}
${deliveryNote}

${diffMarkdown}`;

    return { skill, systemPrompt, userPrompt, format };
}

/**
 * Create a system + user prompt pair backed by the bundled `socratic-tutor` skill.
 * Runs a structured Socratic tutoring session (diagnostic placement, 0-5 ASCII skill map,
 * one-question-at-a-time teaching loop, spaced review, and mastery assessment) grounded in the diff.
 */
export function createSocraticTutorSkillPrompt(
    diffs: ParsedDiff[],
    options: SkillPromptOptions = {},
): SkillPromptResult {
    const skill = loadSkill('socratic-tutor', options.skillsDir);
    const format: ExplainDiffFormat = 'markdown';
    const diffMarkdown = diffSection(diffs, options);

    const systemPrompt = `${persona(options)}You are executing the DiffStudy skill "${skill.name}". Follow its Socratic tutoring rules strictly:
- The user explicitly chose Socratic tutoring on this diff, so begin the session directly (do not lecture).
- Ask ONE question at a time and end your message immediately after the question so the user can answer.
- Ground every subskill, diagnostic check, skill map, and exercise in the actual code changes below.

---
${skill.body}
---`;

    const scopeLine = options.scope ? `Scope being studied: ${options.scope}\n` : '';
    const focusLine = options.focus ? `User goal / message: ${options.focus}\n` : '';

    const userPrompt = `Tutor me on these code changes using the \`socratic-tutor\` skill.

${scopeLine}${focusLine}Break the key concepts and mechanisms in this diff into concrete subskills and start with the first diagnostic question (one question only, then wait for my answer).

${diffMarkdown}`;

    return { skill, systemPrompt, userPrompt, format };
}

/**
 * Create a system + user prompt pair backed by the bundled `security-audit` skill.
 * Performs a defensive, read-only security review of the diff with trust boundaries,
 * coverage tracking, evidence-backed findings, smallest fixes, and regression test assertions.
 */
export function createSecurityAuditSkillPrompt(
    diffs: ParsedDiff[],
    options: SkillPromptOptions = {},
): SkillPromptResult {
    const skill = loadSkill('security-audit', options.skillsDir);
    const format: ExplainDiffFormat = 'markdown';
    const diffMarkdown = diffSection(diffs, options);

    const systemPrompt = `${persona(options)}You are executing the DiffStudy skill "${skill.name}". Follow its read-only, coverage-led, evidence-backed security review methodology strictly.

---
${skill.body}
---`;

    const scopeLine = options.scope ? `Scope under review: ${options.scope}\n` : '';
    const focusLine = options.focus ? `Specific security focus / question: ${options.focus}\n` : '';

    const userPrompt = `Perform a defensive, read-only security audit of the following code changes using the \`security-audit\` skill.

${scopeLine}${focusLine}Deliver a structured Markdown report covering:
1. System & trust-boundary map for the changed paths
2. Coverage table (in-scope boundaries/controls, status, source evidence, and skipped areas)
3. Prioritized source-confirmed findings (violated invariant, affected principal/resource, impact & prerequisites, \`path:line\` evidence, smallest effective fix, and regression test property)
4. Findings needing validation (with the exact missing fact) and rejected candidates

${diffMarkdown}`;

    return { skill, systemPrompt, userPrompt, format };
}

/**
 * Create a system + user prompt pair backed by the bundled `audit-state-machines` skill.
 * Maps explicit and implicit state machines in the diff, checks transition tables and
 * abstraction bypasses, and provides TLA+/Python BFS verification and mechanical guardrails.
 */
export function createAuditStateMachinesSkillPrompt(
    diffs: ParsedDiff[],
    options: SkillPromptOptions = {},
): SkillPromptResult {
    const skill = loadSkill('audit-state-machines', options.skillsDir);
    const format: ExplainDiffFormat = 'markdown';
    const diffMarkdown = diffSection(diffs, options);

    const resourceLines = [
        `- Skill root: \`${skill.dir}\``,
        skill.references.length > 0 ? `- References (${skill.references.join(', ')}): \`${skill.dir}/references\`` : null,
        skill.scriptsDir ? `- State model verifier (\`verify_state_model.py\` — TLC + Python BFS): \`${skill.scriptsDir}\`` : null,
    ].filter((line): line is string => Boolean(line)).join('\n');

    const systemPrompt = `${persona(options)}You are executing the DiffStudy skill "${skill.name}". Follow its read-only state-machine discovery, transition-matrix, formal/bounded modeling, and mechanical guardrail workflow strictly.

Bundled State-Machine Audit toolkit paths (available on disk for agentic CLI / MCP workflows):
${resourceLines}

---
${skill.body}
---`;

    const scopeLine = options.scope ? `Scope under review: ${options.scope}\n` : '';
    const focusLine = options.focus ? `Specific workflow or state focus: ${options.focus}\n` : '';

    const userPrompt = `Audit stateful behavior and architecture in the following code changes using the \`audit-state-machines\` skill.

${scopeLine}${focusLine}Deliver a structured Markdown report covering:
1. Scope & summary (counts of explicit, implicit, and mixed state machines discovered)
2. Machine inventory, transition tables (\`From | Event / actor | Guard | To | Effects and commit boundary | Code | Tests\`), \`State × Event\` gaps, and \`stateDiagram-v2\` diagrams
3. Prioritized findings with concrete interleaving/event sequences, \`path:line\` evidence, and targeted fixes + tests
4. TLA+ / Python BFS model-check results (or concrete bounded model candidate + commands using \`verify_state_model.py\` when running without execution tools)
5. Architecture & mechanical guardrails (explicit transition owners, flattened abstractions, linter/type/schema rules)

${diffMarkdown}`;

    return { skill, systemPrompt, userPrompt, format };
}

/**
 * Build a prompt for any bundled skill by id (`explain-diff`, `visualize-diff`, `socratic-tutor`,
 * `security-audit`, `audit-state-machines`, or custom skills).
 */
export function createSkillPrompt(
    skillId: string,
    diffs: ParsedDiff[],
    options: SkillPromptOptions = {},
): SkillPromptResult {
    const normalized = resolveSkill(skillId)?.id ?? skillId.trim().toLowerCase();
    if (normalized === 'explain-diff') {
        return createExplainDiffSkillPrompt(diffs, options);
    }
    if (normalized === 'visualize-diff') {
        return createVisualizeDiffSkillPrompt(diffs, options);
    }
    if (normalized === 'socratic-tutor') {
        return createSocraticTutorSkillPrompt(diffs, options);
    }
    if (normalized === 'security-audit') {
        return createSecurityAuditSkillPrompt(diffs, options);
    }
    if (normalized === 'audit-state-machines') {
        return createAuditStateMachinesSkillPrompt(diffs, options);
    }

    const skill = loadSkill(normalized, options.skillsDir);
    const format: ExplainDiffFormat = options.format || 'markdown';
    const diffMarkdown = diffSection(diffs, options);

    const systemPrompt = `${persona(options)}You are executing the DiffStudy skill "${skill.name}".

---
${skill.body}
---`;

    const scopeLine = options.scope ? `Scope: ${options.scope}\n` : '';
    const focusLine = options.focus ? `Focus: ${options.focus}\n` : '';

    const userPrompt = `Apply the \`${skill.name}\` skill to the following diff.

${scopeLine}${focusLine}
${diffMarkdown}`;

    return { skill, systemPrompt, userPrompt, format };
}
