// REST client for docs/specs/api.md. Every call resolves to the envelope
// `{ success, data }` or `{ success: false, error, hint?, code? }`; it never throws.

let demoHandler = null;
let repoParam = '';

/** While the demo runs, diff-scoped endpoints are answered from the fixture. */
export function setDemoHandler(handler) {
    demoHandler = handler;
}

export function setRepo(repo) {
    repoParam = repo || '';
}

export function getRepo() {
    return repoParam;
}

const DEMO_PATHS = new Set(['/diff', '/skills/suggest', '/skills/cached', '/explain', '/run', '/check', '/review', '/summary', '/ask', '/brief', '/artifacts']);

/** Request parameters for a target, as the REST contract names them. */
export function targetParams(target) {
    const params = {};
    if (!target) return params;
    switch (target.kind) {
        case 'staged':
            params.staged = true;
            break;
        case 'commit':
            params.commit = target.commit;
            if (target.compare) params.compare = target.compare;
            break;
        case 'branch':
            params.base = target.base;
            if (target.head) params.head = target.head;
            if (target.direct) params.direct = true;
            break;
        case 'project':
            params.project = true;
            break;
        default:
            break;
    }
    return params;
}

function withRepo(params) {
    return repoParam ? { ...params, repo: repoParam } : params;
}

const UNREACHABLE = {
    success: false,
    error: 'Could not reach the DiffStudy server.',
    hint: 'Check that `diffstudy web` is still running, then reload.',
    code: 'unreachable',
};

async function parse(response) {
    const type = response.headers.get('Content-Type') || '';
    if (!type.includes('application/json')) {
        if (response.ok) return { success: true, data: await response.text() };
        return { success: false, error: `The server answered ${response.status}.`, code: 'http' };
    }
    const json = await response.json().catch(() => null);
    if (!json || typeof json !== 'object') return { success: false, error: 'The server sent an unreadable answer.' };
    if (json.success === undefined) return { success: response.ok, data: json };
    return json;
}

export async function apiGet(path, params = {}) {
    const query = withRepo(params);
    if (demoHandler && DEMO_PATHS.has(path)) return demoHandler(path, query);
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === false || value === '') continue;
        search.set(key, value === true ? '1' : String(value));
    }
    const url = search.size ? `${path}?${search}` : path;
    try {
        return await parse(await fetch(url, { headers: { Accept: 'application/json' } }));
    } catch {
        return UNREACHABLE;
    }
}

export async function apiPost(path, body = {}) {
    const payload = withRepo(body);
    if (demoHandler && DEMO_PATHS.has(path)) return demoHandler(path, payload);
    try {
        const response = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(payload),
        });
        return await parse(response);
    } catch {
        return UNREACHABLE;
    }
}

/** Raw text (Markdown export, Markdown results). */
export async function apiText(path, params = {}) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(withRepo(params))) {
        if (value === undefined || value === null || value === false || value === '') continue;
        search.set(key, value === true ? '1' : String(value));
    }
    const url = search.size ? `${path}?${search}` : path;
    try {
        const response = await fetch(url);
        if (!response.ok) return parse(response);
        return { success: true, data: await response.text() };
    } catch {
        return UNREACHABLE;
    }
}
