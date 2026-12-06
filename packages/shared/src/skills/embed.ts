import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface EmbeddedSkillFile {
    path: string;
    content: string;
    executable: boolean;
}

export interface EmbeddedSkills {
    /** Content hash, so each build unpacks into its own directory. */
    hash: string;
    files: EmbeddedSkillFile[];
}

const SKIPPED_NAMES = new Set(['__pycache__', '.DS_Store', 'node_modules']);
const SKIPPED_EXTENSIONS = new Set(['.pyc', '.pyo']);

/**
 * Read the bundled `skills/` tree. Imported as a Bun macro, so it runs at build time
 * and `bun build --compile` binaries carry the skills without the source checkout.
 */
export function readBundledSkills(root: string = path.join(import.meta.dir, '../../../../skills')): EmbeddedSkills {
    const files: EmbeddedSkillFile[] = [];

    const walk = (dir: string) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (SKIPPED_NAMES.has(entry.name) || SKIPPED_EXTENSIONS.has(path.extname(entry.name))) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile()) {
                files.push({
                    path: path.relative(root, full).split(path.sep).join('/'),
                    content: fs.readFileSync(full, 'utf-8'),
                    executable: (fs.statSync(full).mode & 0o111) !== 0,
                });
            }
        }
    };
    walk(root);

    const hash = createHash('sha256');
    for (const file of files) hash.update(`${file.path}\0${file.executable ? 1 : 0}\0${file.content}\0`);
    return { hash: hash.digest('hex').slice(0, 12), files };
}
