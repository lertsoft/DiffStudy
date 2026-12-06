// The reading route: the same ranking as the diff budget (src/git/budget.ts):
// source, then tests, then docs and config; lockfiles, generated, minified,
// vendored and binary files are left out. Keep these patterns in step with it.

const NEVER_INLINE = [
    /(?:^|\/)(?:bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|uv\.lock|flake\.lock)$/i,
    /\.(?:min\.(?:js|css)|map|snap|lock)$/i,
    /(?:^|\/)(?:dist|build|out|vendor|node_modules|\.next|coverage)\//i,
    /(?:\.generated\.|_pb\.|\.pb\.go$|\.g\.dart$)/i,
];

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|\.(?:test|spec)\.[a-z]+$|_test\.(?:go|py)$/i;
const DOC_OR_CONFIG = /\.(?:md|mdx|rst|txt|adoc|json|ya?ml|toml|ini|cfg|conf|env(?:\.\w+)?|svg|csv|xml)$|(?:^|\/)(?:LICENSE|CHANGELOG|README)[^/]*$|(?:^|\/)\.[^/]+$/i;
const LOCKFILE = NEVER_INLINE[0];

export function fileOf(diff) {
    return diff.newFile || diff.oldFile || '';
}

/** 0 = source, 1 = tests, 2 = docs and config. */
export function fileTier(file) {
    if (TEST_FILE.test(file)) return 1;
    if (DOC_OR_CONFIG.test(file)) return 2;
    return 0;
}

/** 'too-large' | 'file-limit' | 'binary' | 'generated' | null */
export function isNeverInlined(diff) {
    if (diff.contentOmitted) return diff.contentOmitted;
    if (diff.isBinary) return 'binary';
    return NEVER_INLINE.some((pattern) => pattern.test(fileOf(diff))) ? 'generated' : null;
}

export const GROUPS = [
    { id: 'source', label: 'Source' },
    { id: 'tests', label: 'Tests' },
    { id: 'docs', label: 'Docs & config' },
    { id: 'left', label: 'Left out' },
];

const TIER_GROUP = ['source', 'tests', 'docs'];

/** Why a file is left out, in words a reader understands. */
export function leftOutReason(station) {
    if (station.leftOut === 'too-large') return 'untracked file over 256 KB, not read';
    if (station.leftOut === 'file-limit') return 'not read, too many untracked files';
    if (station.leftOut === 'binary') return 'binary file';
    if (LOCKFILE.test(station.path)) return 'lockfile';
    if (/\.min\.(?:js|css)$/i.test(station.path)) return 'minified';
    if (/\.map$/i.test(station.path)) return 'source map';
    if (/\.snap$/i.test(station.path)) return 'snapshot';
    if (/(?:^|\/)(?:vendor|node_modules)\//i.test(station.path)) return 'vendored';
    if (/(?:^|\/)(?:dist|build|out|\.next|coverage)\//i.test(station.path)) return 'build output';
    return 'generated';
}

/** FNV-1a over the rendered hunks; cheap enough for thousands of lines. */
export function contentHash(diff) {
    let hash = 0x811c9dc5;
    const feed = (text) => {
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
    };
    feed(`${diff.oldFile}>${diff.newFile}|${diff.isBinary ? 'b' : ''}${diff.isDeleted ? 'd' : ''}${diff.contentOmitted || ''}`);
    for (const hunk of diff.hunks || []) {
        feed(hunk.header || '');
        for (const line of hunk.lines) feed(`${line.type[0]}${line.content}\n`);
    }
    return (hash >>> 0).toString(36);
}

/**
 * One id for a whole diff: it changes whenever any file's changes change, so
 * results saved for an earlier version of a diff are never shown as current.
 */
export function routeIdentity(route) {
    const text = (route?.stations || []).map((station) => `${station.path}:${station.hash}`).sort().join('|');
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `${(route?.stations || []).length}-${(hash >>> 0).toString(36)}`;
}

/**
 * Stations in reading order. Numbers are stable for a given diff: they follow
 * the route order, and left-out files are listed last without a number.
 */
export function buildRoute(files) {
    const entries = files.map((diff, fileIndex) => {
        const path = fileOf(diff);
        const leftOut = isNeverInlined(diff);
        const tier = fileTier(path);
        const slash = path.lastIndexOf('/');
        return {
            diff,
            fileIndex,
            path,
            dir: slash >= 0 ? path.slice(0, slash + 1) : '',
            base: slash >= 0 ? path.slice(slash + 1) : path,
            tier,
            group: leftOut ? 'left' : TIER_GROUP[tier],
            leftOut,
            hash: contentHash(diff),
        };
    });
    const rank = (entry) => (entry.leftOut ? 3 : entry.tier);
    entries.sort((a, b) => rank(a) - rank(b) || a.fileIndex - b.fileIndex);

    let number = 0;
    entries.forEach((entry, index) => {
        entry.index = index;
        entry.number = entry.leftOut ? null : ++number;
    });

    const groups = GROUPS
        .map((group) => ({ ...group, stations: entries.filter((entry) => entry.group === group.id) }))
        .filter((group) => group.stations.length > 0);

    return { stations: entries, groups, numbered: number };
}

const READ_KEY = 'diffstudy.read.v1';
const MAX_READ = 5000;

function loadRead() {
    try {
        const raw = JSON.parse(localStorage.getItem(READ_KEY) || '{}');
        return raw && typeof raw === 'object' ? raw : {};
    } catch {
        return {};
    }
}

/** Read marks survive reloads and reset when a file's changes change. */
export class ReadStore {
    constructor(scopeKey, { persistent = true } = {}) {
        this.scopeKey = scopeKey;
        this.persistent = persistent;
        this.all = persistent ? loadRead() : {};
    }

    key(station) {
        return `${this.scopeKey}|${station.path}|${station.hash}`;
    }

    has(station) {
        return Boolean(this.all[this.key(station)]);
    }

    set(station, read) {
        const key = this.key(station);
        if (read) {
            delete this.all[key];
            this.all[key] = Date.now();
        } else {
            delete this.all[key];
        }
        const keys = Object.keys(this.all);
        if (keys.length > MAX_READ) {
            keys.sort((a, b) => this.all[a] - this.all[b]);
            for (const old of keys.slice(0, keys.length - MAX_READ)) delete this.all[old];
        }
        if (!this.persistent) return;
        try {
            localStorage.setItem(READ_KEY, JSON.stringify(this.all));
        } catch {
            // Storage full or blocked: marks last for this page only.
        }
    }
}

/** A stable key for a target in a repository. */
export function targetKey(repo, target, demo) {
    if (demo) return 'demo';
    const t = target || { kind: 'local' };
    const refs = t.kind === 'commit' ? `${t.commit}..${t.compare || ''}`
        : t.kind === 'branch' ? `${t.base}${t.direct ? '..' : '...'}${t.head || 'HEAD'}`
            : '';
    return `${repo || ''}#${t.kind}:${refs}`;
}

/**
 * Files a Check report mentions, by station path. Matches full paths and
 * `path:line` references; a bare file name counts only when it is unique.
 */
export function findingsByFile(sections, stations) {
    const result = new Map();
    const byBase = new Map();
    for (const station of stations) {
        byBase.set(station.base, byBase.has(station.base) ? null : station);
    }
    for (const section of sections || []) {
        if (!section || !section.content) continue;
        const text = section.content;
        for (const station of stations) {
            const hit = text.includes(station.path)
                || (byBase.get(station.base) === station && new RegExp(`(^|[\\s\`(/])${escapeRegExp(station.base)}(?=[:\`)\\s,.]|$)`, 'm').test(text));
            if (!hit) continue;
            const labels = result.get(station.path) || [];
            if (!labels.includes(section.label)) labels.push(section.label);
            result.set(station.path, labels);
        }
    }
    return result;
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
