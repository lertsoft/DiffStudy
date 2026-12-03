import { ParsedDiff } from '../git';
import { DiffFormatter } from '../git/formatter';
import { loadSkill, resolveSkill, type SkillDefinition } from '../skills';

const formatter = new DiffFormatter();

export type ExplainDiffFormat = 'html' | 'markdown' | 'notion';
export type AnatomyTheme = 'light' | 'dark';

export interface SkillPromptOptions {
    /** Delivery format (`html` default for standalone artifacts, `markdown` for inline terminal/chat, `notion` for Notion pages). */
    format?: ExplainDiffFormat;
    /** Visual theme for `anatomy` figures (`light` or `dark`). */
    theme?: AnatomyTheme;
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
 * Create a system + user prompt pair backed by the bundled `anatomy` skill.
 * Translates the diff's core technical mechanism into a crafted, interactive isometric SVG figure.
 */
export function createAnatomySkillPrompt(
    diffs: ParsedDiff[],
    options: SkillPromptOptions = {},
): SkillPromptResult {
    const skill = loadSkill('anatomy', options.skillsDir);
    const format: ExplainDiffFormat = options.format === 'markdown' ? 'markdown' : 'html';
    const theme: AnatomyTheme = options.theme || 'light';
    const diffMarkdown = diffSection(diffs, options);

    const resourceLines = [
        `- Skill root: \`${skill.dir}\``,
        skill.kitDir ? `- Drawing kit (iso-kit.mjs, iso.css, lathe.mjs, tube.mjs, audit.mjs, gl.mjs): \`${skill.kitDir}\`` : null,
        skill.references.length > 0 ? `- References (${skill.references.join(', ')}): \`${skill.dir}/references\`` : null,
        skill.scriptsDir ? `- Verification & print scripts (capture.mjs, drive.mjs, lines.mjs, print.mjs): \`${skill.scriptsDir}\`` : null,
        skill.examplesDir ? `- Reference examples: \`${skill.examplesDir}\`` : null,
    ].filter((line): line is string => Boolean(line)).join('\n');

    const systemPrompt = `${persona(options)}You are executing the DiffStudy skill "${skill.name}". Follow its craft rules, physical-object metaphor, and workflow faithfully.

Bundled Anatomy toolkit paths (available on disk for agentic CLI / MCP workflows):
${resourceLines}

---
${skill.body}
---`;

    const deliveryNote = format === 'markdown'
        ? 'Provide the Figure sizing, core physical-object metaphor (one sentence: what moves and what that motion means), structured parts list (base, structure, mechanism, indicators), key model equations/values drawn from the diff, and a concise embedded isometric SVG preview.'
        : `Output a complete, self-contained HTML document starting with \`<!DOCTYPE html>\` and ending with \`</html>\` containing an interactive isometric SVG figure in the **${theme}** theme (framed card with title, hint, live readout driven by a real model of the diff's mechanism, four-tone shaded solid parts in painter's order, and smooth pointer/keyboard interaction). If you are running as an agent with filesystem access, you may also build using the bundled kit at \`${skill.kitDir || skill.dir}\`.${options.audience === 'agent' ? '' : ' Return only the complete HTML document.'}`;

    const scopeLine = options.scope ? `Scope being analyzed: ${options.scope}\n` : '';
    const focusLine = options.focus ? `Specific mechanism or focus: ${options.focus}\n` : '';

    const userPrompt = `Use the \`anatomy\` skill to explain the core technical mechanism in these code changes as a physical machine or instrument.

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
 * Build a prompt for any bundled skill by id (`explain-diff`, `anatomy`, `socratic-tutor`,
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
    if (normalized === 'anatomy') {
        return createAnatomySkillPrompt(diffs, options);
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
