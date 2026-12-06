import { DiffFormatter } from '@diffstudy/shared/git/formatter';
import { fitDiffsToBudget, formatOmittedSection, type OmittedFile } from '@diffstudy/shared/git/budget';
import type { ParsedDiff } from '@diffstudy/shared/git/parser';
import { DiffStudyError } from '@diffstudy/shared/git/target';
import type { ArtifactEntry } from '@diffstudy/shared/skills/artifacts';
import { formatProvenance, type Provenance } from '@diffstudy/shared/llm/provenance';

/** JSON-RPC code for an unknown resource (MCP spec). */
export const RESOURCE_NOT_FOUND = -32002;

/** Hosts cap tool output; diff text stays below this so the whole result fits in ~100 KB. */
export const MAX_RESULT_BYTES = 80 * 1024;

/** Files listed by name in results and `structuredContent`; the rest are counted. */
export const MAX_LISTED_FILES = 100;

/** A user-facing failure with a next step, for cases `toUserError` does not cover. */
export class ToolError extends Error {
    readonly hint?: string;

    constructor(message: string, hint?: string) {
        super(message);
        this.name = 'ToolError';
        this.hint = hint;
    }
}

/** One line plus a hint, the same on stdio and HTTP. */
export function formatToolError(error: unknown): string {
    if (error instanceof DiffStudyError) return error.toText();
    if (error instanceof ToolError) return error.hint ? `${error.message}\n${error.hint}` : error.message;
    const message = error instanceof Error ? error.message : String(error);
    return message.trim() || 'Unknown error';
}

/**
 * A JSON-RPC error (unknown tool, resource or prompt). The SDK sends `code`
 * and `message` as they are; `McpError` would prefix the message twice.
 */
export class ProtocolError extends Error {
    readonly code: number;

    constructor(code: number, message: string) {
        super(message);
        this.name = 'ProtocolError';
        this.code = code;
    }
}

export function protocolError(code: number, message: string): ProtocolError {
    return new ProtocolError(code, message);
}

export type TextContent = { type: 'text'; text: string };
export type ResourceLinkContent = { type: 'resource_link'; uri: string; name: string; mimeType?: string; description?: string };
export type EmbeddedResourceContent = { type: 'resource'; resource: { uri: string; mimeType?: string; text: string } };
export type ToolContent = TextContent | ResourceLinkContent | EmbeddedResourceContent;

export interface ToolResult {
    [key: string]: unknown;
    content: ToolContent[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
}

export function textResult(text: string, structuredContent?: Record<string, unknown>, extra: ToolContent[] = []): ToolResult {
    return { content: [{ type: 'text', text }, ...extra], ...(structuredContent ? { structuredContent: clean(structuredContent) } : {}) };
}

export function errorResult(text: string): ToolResult {
    return { content: [{ type: 'text', text }], isError: true };
}

/** Drop `undefined` and `null` so optional fields never violate an output schema. */
export function clean<T extends Record<string, unknown>>(value: T): T {
    return JSON.parse(JSON.stringify(value, (_key, inner) => (inner === null ? undefined : inner))) as T;
}

export function provenanceFooter(provenance: Provenance): string {
    return `_DiffStudy · ${formatProvenance(provenance)}_`;
}

export function artifactUri(name: string): string {
    return `artifact://${encodeURIComponent(name)}`;
}

export function artifactMimeType(format: 'html' | 'markdown'): string {
    return format === 'html' ? 'text/html' : 'text/markdown';
}

export function artifactLink(entry: Pick<ArtifactEntry, 'name' | 'format' | 'label'>): ResourceLinkContent {
    return {
        type: 'resource_link',
        uri: artifactUri(entry.name),
        name: entry.name,
        mimeType: artifactMimeType(entry.format),
        description: entry.label,
    };
}

export function describeArtifactEntry(entry: ArtifactEntry) {
    return {
        name: entry.name,
        path: entry.path,
        uri: artifactUri(entry.name),
        label: entry.label,
        kind: entry.kind,
        skill: entry.skillId,
        format: entry.format,
        size: entry.size,
        modifiedAt: entry.modifiedAt.toISOString(),
        project: entry.project,
        scope: entry.scope,
        focus: entry.focus,
        source: entry.source,
    };
}

export function fileOf(diff: ParsedDiff): string {
    return diff.newFile || diff.oldFile;
}

export function fileStatus(diff: ParsedDiff): string {
    if (diff.isNew) return 'added';
    if (diff.isDeleted) return 'deleted';
    if (diff.isRenamed) return 'renamed';
    return 'modified';
}

export function fileStats(diffs: ParsedDiff[]) {
    return diffs.map((diff) => ({ file: fileOf(diff), status: fileStatus(diff), additions: diff.additions, deletions: diff.deletions }));
}

export function totals(diffs: ParsedDiff[]) {
    return {
        additions: diffs.reduce((sum, diff) => sum + diff.additions, 0),
        deletions: diffs.reduce((sum, diff) => sum + diff.deletions, 0),
    };
}

function toUnified(diffs: ParsedDiff[]): string {
    const out: string[] = [];
    for (const diff of diffs) {
        if (diff.hunks.length === 0) continue;
        out.push(`diff --git a/${diff.oldFile} b/${diff.newFile}`);
        out.push(`--- ${diff.isNew ? '/dev/null' : `a/${diff.oldFile}`}`);
        out.push(`+++ ${diff.isDeleted ? '/dev/null' : `b/${diff.newFile}`}`);
        for (const hunk of diff.hunks) {
            out.push(hunk.header);
            for (const line of hunk.lines) {
                out.push(`${line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' '}${line.content}`);
            }
        }
    }
    return out.join('\n');
}

export type DiffRenderFormat = 'markdown' | 'json' | 'raw';

export interface RenderedDiff {
    text: string;
    omitted: OmittedFile[];
}

const formatter = new DiffFormatter();

function renderOnce(
    diffs: ParsedDiff[],
    maxLines: number,
    format: DiffRenderFormat,
    context: { scope: string; gitCommand?: string; repo?: string },
): RenderedDiff {
    const fitted = fitDiffsToBudget(diffs, maxLines);
    const omittedFiles = new Set(fitted.omitted.map((entry) => entry.file));
    const inlined = fitted.diffs.filter((diff) => !omittedFiles.has(fileOf(diff)));
    const omittedSection = formatOmittedSection(fitted.omitted, { gitCommand: context.gitCommand || undefined, repo: context.repo, maxListed: MAX_LISTED_FILES });

    if (format === 'json') {
        const { additions, deletions } = totals(diffs);
        return {
            text: JSON.stringify({
                scope: context.scope,
                summary: { files: diffs.length, additions, deletions },
                files: inlined,
                omitted: fitted.omitted.slice(0, MAX_LISTED_FILES),
                omittedCount: fitted.omitted.length,
                gitCommand: context.gitCommand || undefined,
            }, null, 2),
            omitted: fitted.omitted,
        };
    }

    if (format === 'raw') {
        const raw = toUnified(inlined);
        return { text: [raw, omittedSection].filter(Boolean).join('\n\n'), omitted: fitted.omitted };
    }

    const { additions, deletions } = totals(diffs);
    const header = `# ${context.scope}\n\n${diffs.length} file(s), +${additions} -${deletions}${fitted.omitted.length > 0 ? `; ${inlined.length} shown in full` : ''}.`;
    const body = inlined.length > 0 ? formatter.toMarkdown(inlined).replace(/^# Git Diff Summary\n+/, '') : '';
    return { text: [header, body, omittedSection].filter(Boolean).join('\n\n'), omitted: fitted.omitted };
}

/**
 * Render a diff under the MCP line budget, then shrink the budget until the
 * text also fits in `MAX_RESULT_BYTES` (very long lines can blow past it).
 */
export function renderBudgetedDiff(
    diffs: ParsedDiff[],
    maxLines: number,
    format: DiffRenderFormat,
    context: { scope: string; gitCommand?: string; repo?: string },
): RenderedDiff {
    let budget = maxLines;
    let rendered = renderOnce(diffs, budget, format, context);
    while (Buffer.byteLength(rendered.text) > MAX_RESULT_BYTES) {
        const used = budget > 0 ? budget : fitDiffsToBudget(diffs, 0).usedLines;
        if (used <= 1) break;
        budget = Math.floor(used / 2);
        rendered = renderOnce(diffs, budget, format, context);
    }
    if (Buffer.byteLength(rendered.text) > MAX_RESULT_BYTES) {
        rendered = { ...rendered, text: `${Buffer.from(rendered.text).subarray(0, MAX_RESULT_BYTES).toString('utf-8')}\n\n[Truncated to ${MAX_RESULT_BYTES / 1024} KB.]` };
    }
    return rendered;
}
