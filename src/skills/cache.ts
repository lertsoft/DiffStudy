import { createHash } from 'crypto';
import type { ParsedDiff } from '../git/parser';

/** Stable content hash of a set of diffs (file names, flags, and changed lines). */
export function hashDiffs(diffs: ParsedDiff[]): string {
    const hash = createHash('sha256');
    for (const diff of diffs) {
        hash.update(`${diff.oldFile}\0${diff.newFile}\0${diff.isNew}${diff.isDeleted}${diff.isRenamed}\n`);
        for (const hunk of diff.hunks) {
            hash.update(`${hunk.header}\n`);
            for (const line of hunk.lines) {
                hash.update(`${line.type[0]}${line.content}\n`);
            }
        }
    }
    return hash.digest('hex').slice(0, 16);
}

export interface SkillCacheKeyParts {
    model?: string;
    skillId: string;
    diffHash: string;
    format?: string;
    theme?: string;
    focus?: string;
    /** A prompt variant, e.g. `check` for an audit asked to end with a merge verdict. */
    variant?: string;
}

export function buildSkillCacheKey(parts: SkillCacheKeyParts): string {
    const key = [parts.model || '', parts.skillId, parts.diffHash, parts.format || '', parts.theme || '', parts.focus || ''].join('|');
    return parts.variant ? `${key}|${parts.variant}` : key;
}

/** Small in-memory LRU cache for skill results. */
export class SkillResultCache<T> {
    private readonly entries = new Map<string, T>();

    constructor(private readonly maxEntries = 50) {}

    get(key: string): T | undefined {
        const value = this.entries.get(key);
        if (value === undefined) return undefined;
        this.entries.delete(key);
        this.entries.set(key, value);
        return value;
    }

    set(key: string, value: T): void {
        this.entries.delete(key);
        this.entries.set(key, value);
        while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) break;
            this.entries.delete(oldest);
        }
    }

    has(key: string): boolean {
        return this.entries.has(key);
    }

    /** Values whose key matches the predicate, least recently used first. */
    valuesMatching(predicate: (key: string) => boolean): T[] {
        return [...this.entries.entries()].filter(([key]) => predicate(key)).map(([, value]) => value);
    }

    clear(): void {
        this.entries.clear();
    }

    get size(): number {
        return this.entries.size;
    }
}
