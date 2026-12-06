import * as fs from 'fs';
import * as path from 'path';
import { getDiffStudyHome } from '../config';
import { SKILL_REGISTRY, resolveSkill } from './registry';

/**
 * Extract a standalone HTML document from raw LLM output (either fenced in
 * ```html ... ``` or emitted directly as `<!DOCTYPE html>...</html>`).
 */
export function extractHtmlDocument(content: string): string | null {
    if (!content || typeof content !== 'string') return null;

    const fencedMatch = content.match(/```html?\s*\n([\s\S]*?)```/i);
    if (fencedMatch) {
        const candidate = fencedMatch[1].trim();
        if (/<(!doctype\s+html|html)\b/i.test(candidate)) {
            return candidate;
        }
    }

    const doctypeIndex = content.search(/<!doctype\s+html\b/i);
    if (doctypeIndex !== -1) {
        const endMatch = content.slice(doctypeIndex).match(/[\s\S]*<\/html\s*>/i);
        if (endMatch) {
            return endMatch[0].trim();
        }
        return content.slice(doctypeIndex).trim();
    }

    const htmlIndex = content.search(/<html\b/i);
    if (htmlIndex !== -1) {
        const endMatch = content.slice(htmlIndex).match(/[\s\S]*<\/html\s*>/i);
        if (endMatch) {
            return endMatch[0].trim();
        }
        return content.slice(htmlIndex).trim();
    }

    return null;
}

/**
 * Convert an arbitrary label (branch name, commit message, scope) into a safe filename slug.
 */
export function slugify(input: string, fallback: string = 'diff'): string {
    const cleaned = input
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48)
        .replace(/-+$/, '');

    return cleaned || fallback;
}

/**
 * Format a Date in local time as `YYYY-MM-DD`.
 */
export function formatLocalDate(date: Date = new Date()): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * Format a Date in local time as `YYYY-MM-DD HH:MM`.
 */
export function formatLocalDateTime(date: Date): string {
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${formatLocalDate(date)} ${hours}:${minutes}`;
}

/** Library file kind for a skill id, `check`, or `review`. */
export function artifactKindFor(skillId: string): string {
    const entry = resolveSkill(skillId);
    if (entry) return entry.artifactKind ?? entry.name;
    return slugify(skillId, 'result');
}

/**
 * Build a dated artifact filename: `YYYY-MM-DD-<kind>-<label>.<ext>`, where
 * kind is the skill's library kind (`study-guide`, `diagram`,
 * `security-check`, `state-check`, `check`).
 */
export function buildArtifactFilename(
    skillId: string,
    label?: string,
    date: Date = new Date(),
    extension?: string,
): string {
    const datePrefix = formatLocalDate(date);
    const slug = slugify(label || 'changes', 'changes').slice(0, 80);
    const entry = resolveSkill(skillId);
    const ext = (extension || (entry?.output === 'html' ? 'html' : 'md')).replace(/^\./, '');
    return `${datePrefix}-${artifactKindFor(skillId)}-${slug}.${ext}`;
}

/**
 * Label for a saved result: `<project>-<subject>[-<focus>]`, so two repos
 * named `api`, or two focuses on the same day, do not collide as often.
 */
export function buildArtifactLabel(project: string, subject: string, focus?: string): string {
    const parts = [slugify(project, 'project'), slugify(subject, 'changes')];
    if (focus) parts.push(slugify(focus, 'focus').slice(0, 24));
    return parts.join('-');
}

function isTaken(candidate: string): boolean {
    // A sidecar without its file is a name a brief reserved for its agent.
    return fs.existsSync(candidate) || fs.existsSync(`${candidate}.json`);
}

/**
 * `path` itself, or `path` with `-2`, `-3`... before the extension, whichever
 * is not taken yet (no file, and no reservation from a brief).
 */
export function uniqueArtifactPath(targetPath: string): string {
    if (!isTaken(targetPath)) return targetPath;
    const ext = path.extname(targetPath);
    const stem = targetPath.slice(0, targetPath.length - ext.length);
    for (let n = 2; n < 1000; n++) {
        const candidate = `${stem}-${n}${ext}`;
        if (!isTaken(candidate)) return candidate;
    }
    return `${stem}-${Date.now()}${ext}`;
}

/**
 * Claim a free library name for a result someone else will write later (a
 * brief's agent): its metadata sidecar is created exclusively, so concurrent
 * reservations never get the same path. The sidecar already describes the
 * result when the agent saves it.
 */
export function reserveArtifactPath(targetPath: string, metadata: ArtifactMetadata): string {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const ext = path.extname(targetPath);
    const stem = targetPath.slice(0, targetPath.length - ext.length);
    for (let n = 1; n < 1000; n++) {
        const candidate = n === 1 ? targetPath : `${stem}-${n}${ext}`;
        if (fs.existsSync(candidate)) continue;
        try {
            fs.writeFileSync(metadataPath(candidate), `${JSON.stringify(cleanMetadata(metadata), null, 2)}\n`, { encoding: 'utf-8', flag: 'wx' });
            return candidate;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return uniqueArtifactPath(targetPath);
        }
    }
    return `${stem}-${Date.now()}${ext}`;
}

/** What DiffStudy records next to each saved result (`<file>.json`). */
export interface ArtifactMetadata {
    skill: string;
    label?: string;
    repo?: string;
    project?: string;
    scope?: string;
    focus?: string;
    /** Who produced it: DiffStudy's model or the calling agent's. */
    source?: 'diffstudy' | 'agent';
    model?: string;
    createdAt?: string;
}

function metadataPath(artifactPath: string): string {
    return `${artifactPath}.json`;
}

function cleanMetadata(metadata: ArtifactMetadata): Record<string, unknown> {
    return Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined && value !== ''));
}

export function readArtifactMetadata(artifactPath: string): ArtifactMetadata | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(metadataPath(artifactPath), 'utf-8'));
        return parsed && typeof parsed === 'object' && typeof parsed.skill === 'string' ? parsed as ArtifactMetadata : null;
    } catch {
        return null;
    }
}

/**
 * Default writable artifact directory outside the repository.
 */
export function getDefaultArtifactDir(): string {
    return process.env.DIFFSTUDY_ARTIFACTS_DIR
        ? path.resolve(process.env.DIFFSTUDY_ARTIFACTS_DIR)
        : path.join(getDiffStudyHome(), 'artifacts');
}

export interface SaveSkillArtifactOptions {
    skillId: string;
    html?: string;
    content?: string;
    extension?: string;
    label?: string;
    /** Explicit destination chosen by the user; written as given (may replace a file). */
    outPath?: string;
    /** Library directory; defaults to `getDefaultArtifactDir()`. */
    dir?: string;
    date?: Date;
    /** Recorded in `<file>.json`; `skill` defaults to `skillId`. */
    metadata?: Partial<ArtifactMetadata>;
}

/**
 * Save a result (HTML or Markdown) and return its path. Library saves never
 * overwrite: a taken name gets `-2`, `-3`... A metadata sidecar is written
 * next to library saves.
 */
export function saveSkillArtifact(options: SaveSkillArtifactOptions): string {
    const body = options.html ?? options.content ?? '';
    const extension = options.extension ?? (options.html !== undefined ? 'html' : undefined);
    const targetPath = options.outPath
        ? path.resolve(options.outPath)
        : uniqueArtifactPath(path.join(
            options.dir ?? getDefaultArtifactDir(),
            buildArtifactFilename(options.skillId, options.label, options.date, extension),
        ));

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, body, 'utf-8');

    if (!options.outPath || options.metadata) {
        writeArtifactMetadata(targetPath, {
            skill: options.skillId,
            label: options.label,
            createdAt: (options.date ?? new Date()).toISOString(),
            ...options.metadata,
        });
    }
    return targetPath;
}

/** Write (or replace) the metadata sidecar for a saved result. Failures are ignored. */
export function writeArtifactMetadata(artifactPath: string, metadata: ArtifactMetadata): void {
    try {
        fs.writeFileSync(metadataPath(artifactPath), `${JSON.stringify(cleanMetadata(metadata), null, 2)}\n`, 'utf-8');
    } catch {
        // The result itself is saved; a missing sidecar only loses filtering detail.
    }
}

export interface ArtifactEntry {
    path: string;
    name: string;
    format: 'html' | 'markdown';
    size: number;
    modifiedAt: Date;
    /** Library kind from the file name: `study-guide`, `diagram`, `security-check`... */
    kind: string;
    /** Skill id when known (`explain-diff`), from metadata or the kind. */
    skillId?: string;
    /** User-facing label: "Study guide", "Check"... */
    label: string;
    project?: string;
    repo?: string;
    scope?: string;
    focus?: string;
    source?: 'diffstudy' | 'agent';
    /** The file resolves (symlinks followed) to a file directly inside the library directory. */
    inLibrary: boolean;
}

/**
 * True when `filePath`, with every symlink resolved, is a regular file directly
 * inside the library directory `dir`. Lexical checks are not enough: a
 * library entry can be a symlink to anywhere.
 */
export function isLibraryFile(filePath: string, dir: string = getDefaultArtifactDir()): boolean {
    try {
        const real = fs.realpathSync(filePath);
        const realDir = fs.realpathSync(dir);
        return path.dirname(real) === realDir && fs.statSync(real).isFile();
    } catch {
        return false;
    }
}

export interface ListArtifactsOptions {
    /** Newest N; 0 means all. Default 20. */
    limit?: number;
    /** Skill id, command, or label (`security-check`, `Quiz me`), or `check`. */
    skill?: string;
    /** Project folder name. */
    project?: string;
    dir?: string;
}

const LEGACY_KINDS: Record<string, string> = {
    explanation: 'study-guide',
    anatomy: 'diagram',
    'security-audit': 'security-check',
    'audit-state-machines': 'state-check',
};

const KIND_LABELS: Record<string, string> = { check: 'Check', review: 'Code review' };

function kindFromName(name: string): string {
    const match = name.match(/^\d{4}-\d{2}-\d{2}-(.+)$/);
    if (!match) return 'result';
    const rest = match[1];
    const known = [
        ...SKILL_REGISTRY.map((entry) => entry.artifactKind).filter((kind): kind is string => Boolean(kind)),
        ...Object.keys(LEGACY_KINDS),
        ...Object.keys(KIND_LABELS),
    ].sort((a, b) => b.length - a.length);
    const kind = known.find((candidate) => rest.startsWith(`${candidate}-`) || rest.startsWith(`${candidate}.`));
    return kind ? LEGACY_KINDS[kind] ?? kind : 'result';
}

function describeArtifact(filePath: string, name: string, stat: fs.Stats, inLibrary: boolean): ArtifactEntry {
    const metadata = readArtifactMetadata(filePath);
    const kind = metadata ? artifactKindFor(metadata.skill) : kindFromName(name);
    const entry = (metadata && resolveSkill(metadata.skill))
        ?? SKILL_REGISTRY.find((candidate) => candidate.artifactKind === kind);
    return {
        path: filePath,
        name,
        format: path.extname(name).toLowerCase() === '.html' ? 'html' : 'markdown',
        size: stat.size,
        modifiedAt: stat.mtime,
        kind,
        skillId: entry?.id,
        label: entry?.label ?? KIND_LABELS[kind] ?? 'Saved result',
        project: metadata?.project,
        repo: metadata?.repo,
        scope: metadata?.scope,
        focus: metadata?.focus,
        source: metadata?.source,
        inLibrary,
    };
}

/** Saved results in the library, newest first. */
export function listArtifacts(options: ListArtifactsOptions | number = {}, legacyDir?: string): ArtifactEntry[] {
    const opts: ListArtifactsOptions = typeof options === 'number' ? { limit: options, dir: legacyDir } : options;
    const dir = opts.dir ?? getDefaultArtifactDir();
    const limit = opts.limit ?? 20;
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];

    const wantedKind = opts.skill ? artifactKindFor(opts.skill) : undefined;
    const wantedProject = opts.project ? slugify(opts.project) : undefined;

    const entries: ArtifactEntry[] = [];
    for (const name of fs.readdirSync(dir)) {
        const ext = path.extname(name).toLowerCase();
        if (ext !== '.html' && ext !== '.md') continue;
        const filePath = path.join(dir, name);
        // Symlinks that leave the library are never listed, so `latest`, list
        // numbers and names can only ever reach library files.
        if (!isLibraryFile(filePath, dir)) continue;
        const stat = fs.statSync(filePath);
        const entry = describeArtifact(filePath, name, stat, true);
        if (wantedKind && entry.kind !== wantedKind) continue;
        if (wantedProject) {
            const matches = entry.project
                ? slugify(entry.project) === wantedProject
                : name.includes(`-${wantedProject}-`);
            if (!matches) continue;
        }
        entries.push(entry);
    }

    entries.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
    return limit > 0 ? entries.slice(0, limit) : entries;
}

/**
 * Find a saved result by `latest`, file name, `artifact://` link, or path.
 * Every surface refers to results the same way; list positions are not
 * accepted, since they move as new results arrive. Paths outside the library
 * are accepted only when they exist.
 */
export function resolveArtifact(ref: string, dir: string = getDefaultArtifactDir()): ArtifactEntry | null {
    let trimmed = ref.trim();
    if (trimmed.startsWith('artifact://')) {
        try {
            trimmed = decodeURIComponent(trimmed.slice('artifact://'.length));
        } catch {
            return null;
        }
        // A link names a library file, never a path.
        if (!trimmed || trimmed.includes('/') || trimmed.includes('\\')) return null;
    }
    if (!trimmed) return null;
    const all = listArtifacts({ limit: 0, dir });

    if (trimmed === 'latest') return all[0] ?? null;

    const byName = all.find((entry) => entry.name === trimmed || entry.name === path.basename(trimmed));
    if (byName && (!path.isAbsolute(trimmed) || path.resolve(trimmed) === byName.path)) return byName;

    const candidate = path.resolve(trimmed);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return describeArtifact(candidate, path.basename(candidate), fs.statSync(candidate), isLibraryFile(candidate, dir));
    }
    return null;
}

/**
 * Contents of a saved result. A library entry is checked again right before
 * the read, so a file swapped for a symlink after listing is refused.
 */
export function readArtifact(entry: ArtifactEntry, dir: string = getDefaultArtifactDir()): string {
    if (entry.inLibrary && !isLibraryFile(entry.path, dir)) {
        throw new Error(`${entry.name} is no longer a file in the DiffStudy library.`);
    }
    return fs.readFileSync(entry.path, 'utf-8');
}

/** Map file kinds from older releases (`explanation`, `anatomy`...) to current ones. */
export function normalizeArtifactKind(kind: string): string {
    return LEGACY_KINDS[kind] ?? kind;
}
