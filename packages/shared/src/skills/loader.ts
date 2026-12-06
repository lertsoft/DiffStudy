import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { getDiffStudyHome } from '../config';
import type { EmbeddedSkills } from './embed';
import { readBundledSkills } from './embed' with { type: 'macro' };

const EMBEDDED_SKILLS: EmbeddedSkills = readBundledSkills();

export type BuiltinSkillId =
    | 'explain-diff'
    | 'visualize-diff'
    | 'socratic-tutor'
    | 'security-audit'
    | 'audit-state-machines';

export const BUILTIN_SKILL_IDS: readonly BuiltinSkillId[] = [
    'explain-diff',
    'visualize-diff',
    'socratic-tutor',
    'security-audit',
    'audit-state-machines',
] as const;

export interface SkillMetadata {
    id: string;
    name: string;
    description: string;
    license?: string;
    compatibility?: string;
    dir: string;
    skillFile: string;
    references: string[];
    kitDir?: string;
    scriptsDir?: string;
    examplesDir?: string;
}

export interface SkillDefinition extends SkillMetadata {
    body: string;
    raw: string;
}

const __dirname = import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : '';

/**
 * Write embedded skills to `<baseDir>/<hash>` once and return that directory.
 * Agents open kit, script and reference files by path, so they must exist on disk.
 */
export function unpackEmbeddedSkills(embedded: EmbeddedSkills, baseDir: string): string {
    const target = path.join(path.resolve(baseDir), embedded.hash);
    const marker = path.join(target, '.complete');
    if (fs.existsSync(marker)) return target;

    const staging = `${target}.tmp-${process.pid}-${Date.now()}`;
    try {
        for (const file of embedded.files) {
            const dest = path.resolve(staging, file.path);
            if (!dest.startsWith(staging + path.sep)) throw new Error(`Invalid embedded skill path: ${file.path}`);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, file.content, { mode: file.executable ? 0o755 : 0o644 });
        }
        fs.writeFileSync(path.join(staging, '.complete'), embedded.hash);

        if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
        try {
            fs.renameSync(staging, target);
        } catch (error) {
            // Another process unpacked the same build first.
            if (!fs.existsSync(marker)) throw error;
        }
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
    return target;
}

let unpackedEmbeddedDir: string | null | undefined;

function embeddedSkillsDir(): string | null {
    if (unpackedEmbeddedDir !== undefined) return unpackedEmbeddedDir;
    unpackedEmbeddedDir = null;
    if (EMBEDDED_SKILLS.files.length === 0) return null;

    for (const base of [path.join(getDiffStudyHome(), 'skills'), path.join(os.tmpdir(), 'diffstudy-skills')]) {
        try {
            unpackedEmbeddedDir = unpackEmbeddedSkills(EMBEDDED_SKILLS, base);
            break;
        } catch {
            // Try the next location (e.g. a read-only home directory).
        }
    }
    return unpackedEmbeddedDir;
}

function isDirectory(dir: string): boolean {
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
}

/**
 * Resolve the directory containing bundled skills (`skills/`).
 * Checks an explicit override, `$DIFFSTUDY_SKILLS_DIR`, the source checkout or
 * installed package, then the copy embedded in compiled binaries.
 */
export function findSkillsDir(customDir?: string): string {
    const overrides = [customDir, process.env.DIFFSTUDY_SKILLS_DIR]
        .filter((dir): dir is string => typeof dir === 'string' && dir.trim().length > 0);
    const packaged = __dirname
        ? [
            path.join(__dirname, '../../../../skills'),
            path.join(__dirname, '../../skills'),
            path.join(__dirname, '../skills'),
            path.join(__dirname, '../../../skills'),
        ]
        : [];

    for (const candidate of [...overrides, ...packaged]) {
        const resolved = path.resolve(candidate);
        if (isDirectory(resolved)) return resolved;
    }

    const embedded = overrides.length === 0 ? embeddedSkillsDir() : null;
    if (embedded) return embedded;

    const fromCwd = path.join(process.cwd(), 'skills');
    if (isDirectory(fromCwd)) return fromCwd;

    return path.resolve(overrides[0] || packaged[0]);
}

/**
 * Parse YAML-like frontmatter delimited by `---` lines from a SKILL.md file.
 */
export function parseSkillFrontmatter(raw: string): { metadata: Record<string, string>; body: string } {
    const normalized = raw.replace(/\r\n/g, '\n');
    const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!match) {
        return { metadata: {}, body: normalized.trim() };
    }

    const [, frontmatterBlock, body] = match;
    const metadata: Record<string, string> = {};

    for (const line of frontmatterBlock.split('\n')) {
        // Ignore nested keys (indented) and empty/comment lines
        if (!line || /^\s/.test(line) || line.trim().startsWith('#')) continue;
        const colonIndex = line.indexOf(':');
        if (colonIndex === -1) continue;

        const key = line.slice(0, colonIndex).trim();
        let value = line.slice(colonIndex + 1).trim();
        if (
            (value.startsWith('"') && value.endsWith('"'))
            || (value.startsWith("'") && value.endsWith("'"))
        ) {
            value = value.slice(1, -1);
        }
        if (key && value) {
            metadata[key] = value;
        }
    }

    return { metadata, body: body.trim() };
}

function isSafeSegment(value: string): boolean {
    if (!value || value.includes('\0')) return false;
    if (value === '.' || value === '..') return false;
    return !value.includes('/') && !value.includes('\\');
}

function inspectSkillDir(id: string, skillDir: string): SkillDefinition | null {
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) {
        return null;
    }

    const raw = fs.readFileSync(skillFile, 'utf-8');
    const { metadata, body } = parseSkillFrontmatter(raw);

    const refsDir = path.join(skillDir, 'references');
    let references: string[] = [];
    if (fs.existsSync(refsDir) && fs.statSync(refsDir).isDirectory()) {
        references = fs.readdirSync(refsDir)
            .filter((entry) => entry.endsWith('.md'))
            .sort((a, b) => a.localeCompare(b));
    }

    const kitDir = path.join(skillDir, 'kit');
    const scriptsDir = path.join(skillDir, 'scripts');
    const examplesDir = path.join(skillDir, 'examples');

    return {
        id,
        name: metadata.name || id,
        description: metadata.description || '',
        license: metadata.license,
        compatibility: metadata.compatibility,
        dir: skillDir,
        skillFile,
        references,
        kitDir: fs.existsSync(kitDir) && fs.statSync(kitDir).isDirectory() ? kitDir : undefined,
        scriptsDir: fs.existsSync(scriptsDir) && fs.statSync(scriptsDir).isDirectory() ? scriptsDir : undefined,
        examplesDir: fs.existsSync(examplesDir) && fs.statSync(examplesDir).isDirectory() ? examplesDir : undefined,
        body,
        raw,
    };
}

/**
 * List all available skills in the skills directory.
 */
export function listSkills(skillsDir?: string): SkillMetadata[] {
    const root = findSkillsDir(skillsDir);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
        return [];
    }

    const entries = fs.readdirSync(root, { withFileTypes: true });
    const skills: SkillMetadata[] = [];

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const skill = inspectSkillDir(entry.name, path.join(root, entry.name));
        if (!skill) continue;
        const { body: _body, raw: _raw, ...meta } = skill;
        skills.push(meta);
    }

    return skills.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Load a single skill definition by id (e.g. `explain-diff` or `visualize-diff`).
 */
export function loadSkill(id: string, skillsDir?: string): SkillDefinition {
    const normalizedId = id.trim();
    if (!isSafeSegment(normalizedId)) {
        throw new Error(`Invalid skill name: '${id}'`);
    }

    const root = findSkillsDir(skillsDir);
    const skillDir = path.resolve(root, normalizedId);
    const relative = path.relative(root, skillDir);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`Invalid skill name: '${id}'`);
    }

    const skill = inspectSkillDir(normalizedId, skillDir);
    if (!skill) {
        const available = listSkills(root).map((s) => s.id);
        const suffix = available.length > 0 ? ` Available skills: ${available.join(', ')}.` : '';
        throw new Error(`Unknown skill: '${id}'.${suffix}`);
    }

    return skill;
}

/**
 * Load a reference markdown file from a skill's `references/` folder.
 */
export function loadSkillReference(id: string, referenceName: string, skillsDir?: string): string {
    const skill = loadSkill(id, skillsDir);
    const normalizedRef = referenceName.trim().endsWith('.md')
        ? referenceName.trim()
        : `${referenceName.trim()}.md`;

    if (!isSafeSegment(normalizedRef)) {
        throw new Error(`Invalid reference name: '${referenceName}'`);
    }

    const refsDir = path.join(skill.dir, 'references');
    const refPath = path.resolve(refsDir, normalizedRef);
    const relative = path.relative(refsDir, refPath);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(refPath)) {
        throw new Error(`Reference '${referenceName}' not found for skill '${skill.id}'.`);
    }

    return fs.readFileSync(refPath, 'utf-8');
}
