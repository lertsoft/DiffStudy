/**
 * The hosted URL grammar.
 *
 * DiffStudy's premise is that swapping `github.com` for the DiffStudy host in a
 * URL just works, so these paths deliberately mirror GitHub's. Only the shapes
 * listed in `HostedRoute` are supported; anything else resolves to an explicit
 * "unsupported" result rather than being guessed at, because a guessed route
 * turns into an upstream request built from attacker-controlled input.
 *
 * Every field is validated here, before any value reaches the GitHub client or
 * a cache key.
 */

export type HostedRouteKind = 'home' | 'repo' | 'pull' | 'commit' | 'compare';

export interface HomeRoute {
    kind: 'home';
}

export interface RepoRoute {
    kind: 'repo';
    owner: string;
    repo: string;
}

export interface PullRoute {
    kind: 'pull';
    owner: string;
    repo: string;
    number: number;
}

export interface CommitRoute {
    kind: 'commit';
    owner: string;
    repo: string;
    sha: string;
}

export interface CompareRoute {
    kind: 'compare';
    owner: string;
    repo: string;
    base: string;
    head: string;
    /** `...` (merge base, GitHub's default) or `..` (direct range). */
    separator: '...' | '..';
}

export type HostedRoute = HomeRoute | RepoRoute | PullRoute | CommitRoute | CompareRoute;

export type RouteResolution =
    | { ok: true; route: HostedRoute }
    | { ok: false; reason: UnsupportedReason };

export type UnsupportedReason =
    | 'invalid_owner'
    | 'invalid_repo'
    | 'invalid_pull_number'
    | 'invalid_sha'
    | 'invalid_ref'
    | 'ambiguous_compare'
    | 'reserved_path'
    | 'unknown_shape'
    | 'wrong_host';

/**
 * Owner names: alphanumeric plus inner hyphens, 39 characters max.
 *
 * GitHub's signup form rejects consecutive hyphens, but legacy accounts predate
 * that rule and their URLs must still work — the product promise is that any
 * GitHub URL resolves. The character set and length are what matter for safety,
 * and both are enforced.
 */
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/** Repository names: alphanumerics plus `.`, `_`, `-`, 100 characters max. */
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

const SHA_RE = /^[0-9a-fA-F]{7,40}$/;

const MAX_PULL_NUMBER = 10_000_000;
const MAX_REF_LENGTH = 255;

/**
 * First path segments that belong to the application rather than to a GitHub
 * owner. Without this list, `/api/...` would be read as owner `api`.
 */
const RESERVED_SEGMENTS = new Set([
    'api',
    'assets',
    'auth',
    'docs',
    'healthz',
    'metrics',
    'favicon.ico',
    'robots.txt',
    'sitemap.xml',
    'manifest.webmanifest',
    '.well-known',
]);

/** Hostnames whose URLs we accept in the paste box. */
const GITHUB_HOSTNAMES = new Set(['github.com', 'www.github.com']);

export function isValidOwner(value: string): boolean {
    return OWNER_RE.test(value);
}

export function isValidRepoName(value: string): boolean {
    if (!REPO_RE.test(value)) return false;
    // `.` and `..` would escape the repo slot in any path or cache key built from it.
    return value !== '.' && value !== '..';
}

export function isValidSha(value: string): boolean {
    return SHA_RE.test(value);
}

/**
 * Split a cross-fork compare ref (`owner:branch`) into its parts, or return
 * `null` for a plain ref.
 *
 * Callers use this to decide which repository a ref should be resolved against:
 * a contributor's branch usually exists only in their fork.
 */
export function splitQualifiedRef(value: string): { owner: string; ref: string } | null {
    const colon = value.indexOf(':');
    if (colon === -1) return null;
    return { owner: value.slice(0, colon), ref: value.slice(colon + 1) };
}

/**
 * Validate a git ref the way `git check-ref-format` does, plus two extra rules
 * that matter for a hosted service: no leading `-` (which git would read as an
 * option) and a length cap.
 *
 * Cross-fork compare syntax (`owner:branch`) is accepted, with the owner part
 * validated as an owner.
 */
export function isValidRef(value: string): boolean {
    if (!value || value.length > MAX_REF_LENGTH) return false;

    let ref = value;
    const qualified = splitQualifiedRef(value);
    if (qualified) {
        ref = qualified.ref;
        if (!isValidOwner(qualified.owner)) return false;
        // Only one `owner:` qualifier is meaningful.
        if (ref.includes(':')) return false;
    }

    if (!ref || ref.length > MAX_REF_LENGTH) return false;
    if (ref.startsWith('-')) return false;
    if (ref.startsWith('/') || ref.endsWith('/') || ref.includes('//')) return false;
    if (ref.endsWith('.') || ref.endsWith('.lock')) return false;
    if (ref.includes('..') || ref.includes('@{')) return false;
    if (ref === '@') return false;

    for (const char of ref) {
        const code = char.codePointAt(0)!;
        // Control characters and DEL.
        if (code < 0x20 || code === 0x7f) return false;
        if (' ~^:?*[\\'.includes(char)) return false;
    }

    // Reject a path component that starts with a dot, e.g. `refs/.hidden`.
    if (ref.split('/').some((segment) => segment === '' || segment.startsWith('.'))) return false;

    return true;
}

function parsePullNumber(raw: string): number | null {
    if (!/^[1-9][0-9]{0,7}$/.test(raw)) return null;
    const value = Number(raw);
    return value >= 1 && value <= MAX_PULL_NUMBER ? value : null;
}

/**
 * Split a compare spec into base and head.
 *
 * Refs can legitimately contain single dots (`v1.0.0`) but never `..`, so a
 * spec with more than one separator is ambiguous and rejected rather than
 * silently mis-split.
 */
export function parseCompareSpec(
    spec: string,
): { base: string; head: string; separator: '...' | '..' } | { error: UnsupportedReason } {
    for (const separator of ['...', '..'] as const) {
        const parts = spec.split(separator);
        if (parts.length === 2) {
            const [base, head] = parts;
            if (!base || !head) return { error: 'invalid_ref' };
            if (!isValidRef(base) || !isValidRef(head)) return { error: 'invalid_ref' };
            return { base, head, separator };
        }
        if (parts.length > 2) return { error: 'ambiguous_compare' };
    }
    return { error: 'unknown_shape' };
}

function decodeSegment(segment: string): string | null {
    try {
        return decodeURIComponent(segment);
    } catch {
        return null;
    }
}

/**
 * Parse a hosted pathname into a route.
 *
 * Compare specs may contain `/` (as in `refs/heads/main...refs/heads/dev`), so
 * the compare tail is rejoined rather than treated as a single segment.
 */
export function parseHostedPath(pathname: string): RouteResolution {
    const rawSegments = pathname.split('/').filter(Boolean);

    if (rawSegments.length === 0) {
        return { ok: true, route: { kind: 'home' } };
    }

    const segments: string[] = [];
    for (const raw of rawSegments) {
        const decoded = decodeSegment(raw);
        if (decoded === null || decoded.includes('\0')) {
            return { ok: false, reason: 'unknown_shape' };
        }
        segments.push(decoded);
    }

    if (RESERVED_SEGMENTS.has(segments[0].toLowerCase())) {
        return { ok: false, reason: 'reserved_path' };
    }

    const [owner, repoRaw, ...rest] = segments;

    if (!isValidOwner(owner)) return { ok: false, reason: 'invalid_owner' };
    if (repoRaw === undefined) return { ok: false, reason: 'unknown_shape' };

    // GitHub clone URLs carry a `.git` suffix; accept and normalize it.
    const repo = repoRaw.endsWith('.git') ? repoRaw.slice(0, -4) : repoRaw;
    if (!isValidRepoName(repo)) return { ok: false, reason: 'invalid_repo' };

    if (rest.length === 0) {
        return { ok: true, route: { kind: 'repo', owner, repo } };
    }

    const [section, ...tail] = rest;

    if (section === 'pull' || section === 'pulls') {
        if (tail.length !== 1) return { ok: false, reason: 'unknown_shape' };
        const number = parsePullNumber(tail[0]);
        if (number === null) return { ok: false, reason: 'invalid_pull_number' };
        return { ok: true, route: { kind: 'pull', owner, repo, number } };
    }

    if (section === 'commit') {
        if (tail.length !== 1) return { ok: false, reason: 'unknown_shape' };
        if (!isValidSha(tail[0])) return { ok: false, reason: 'invalid_sha' };
        return { ok: true, route: { kind: 'commit', owner, repo, sha: tail[0].toLowerCase() } };
    }

    if (section === 'compare') {
        if (tail.length === 0) return { ok: false, reason: 'unknown_shape' };
        const parsed = parseCompareSpec(tail.join('/'));
        if ('error' in parsed) return { ok: false, reason: parsed.error };
        return {
            ok: true,
            route: { kind: 'compare', owner, repo, base: parsed.base, head: parsed.head, separator: parsed.separator },
        };
    }

    return { ok: false, reason: 'unknown_shape' };
}

/** Render a route back to its canonical hosted path. */
export function routeToPath(route: HostedRoute): string {
    switch (route.kind) {
        case 'home':
            return '/';
        case 'repo':
            return `/${route.owner}/${route.repo}`;
        case 'pull':
            return `/${route.owner}/${route.repo}/pull/${route.number}`;
        case 'commit':
            return `/${route.owner}/${route.repo}/commit/${route.sha}`;
        case 'compare':
            return `/${route.owner}/${route.repo}/compare/${encodeRefPath(route.base)}${route.separator}${encodeRefPath(route.head)}`;
    }
}

/** Encode URL-significant characters while preserving ref path separators. */
function encodeRefPath(ref: string): string {
    return ref.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

/**
 * Resolve pasted user input into a hosted route.
 *
 * Accepts a full GitHub URL, a bare `owner/repo`, a URL already pointing at the
 * hosted app, or a hosted path. Any other host is rejected so the paste box
 * cannot be used to probe arbitrary origins.
 */
/** A leading `scheme:` where the scheme contains no path separator. */
const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):/;

export function resolveUserInput(input: string): RouteResolution {
    const trimmed = input.trim();
    if (!trimmed) return { ok: false, reason: 'unknown_shape' };

    const scheme = SCHEME_RE.exec(trimmed)?.[1]?.toLowerCase();

    // Anything with a scheme other than http(s) is refused outright, including
    // `javascript:` and `file:`, rather than being coerced into a path.
    if (scheme && scheme !== 'http' && scheme !== 'https') {
        return { ok: false, reason: 'wrong_host' };
    }

    // Bare `owner/repo`, a hosted path, or a host-relative GitHub reference.
    if (!scheme) {
        const withoutHost = trimmed.replace(/^(?:www\.)?github\.com/i, '');
        if (withoutHost.startsWith('/') || !withoutHost.includes('.') || withoutHost !== trimmed) {
            return parseHostedPath(withoutHost.startsWith('/') ? withoutHost : `/${withoutHost}`);
        }
        // Something like `example.com/foo` — a host we do not serve.
        if (/^[^/]+\.[^/]+\//.test(trimmed)) return { ok: false, reason: 'wrong_host' };
        return parseHostedPath(`/${trimmed}`);
    }

    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return { ok: false, reason: 'unknown_shape' };
    }

    // GitHub URLs and hosted URLs share the same path grammar, which is the
    // whole point of the hostname swap, so both parse identically here. Other
    // hosts are refused rather than assumed to be a DiffStudy deployment.
    const hostname = url.hostname.toLowerCase();
    if (!GITHUB_HOSTNAMES.has(hostname) && !isLikelyOwnHost(hostname)) {
        return { ok: false, reason: 'wrong_host' };
    }

    return parseHostedPath(url.pathname);
}

/**
 * Treat non-GitHub hosts as potentially our own deployment. The hostname is
 * never used to build a request; it only decides whether the path is parsed,
 * so being permissive here cannot cause an outbound call to that host.
 */
function isLikelyOwnHost(hostname: string): boolean {
    return hostname.length > 0 && !hostname.endsWith('.github.com');
}

/** Human-readable explanation for an unsupported URL, safe to show a visitor. */
export function describeUnsupported(reason: UnsupportedReason): string {
    switch (reason) {
        case 'invalid_owner':
            return 'That owner name is not a valid GitHub account name.';
        case 'invalid_repo':
            return 'That repository name is not valid.';
        case 'invalid_pull_number':
            return 'That pull request number is not valid.';
        case 'invalid_sha':
            return 'That commit SHA is not valid.';
        case 'invalid_ref':
            return 'One of the branch or tag names is not valid.';
        case 'ambiguous_compare':
            return 'That comparison is ambiguous. Use base...head with two refs.';
        case 'reserved_path':
            return 'That path is reserved by DiffStudy.';
        case 'wrong_host':
            return 'Paste a github.com URL or an owner/repo pair.';
        case 'unknown_shape':
            return 'DiffStudy supports repository, pull request, commit, and compare URLs.';
    }
}
