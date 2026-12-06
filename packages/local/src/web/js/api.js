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

const STREAM_ENDED = {
    success: false,
    error: 'The connection to the DiffStudy server closed before the answer arrived.',
    hint: 'Check that `diffstudy web` is still running, then try again.',
    code: 'unreachable',
};

/**
 * A POST that takes its answer as a stream of events (docs/specs/api.md:
 * Check). `onEvent` gets each progress event as it arrives; the result is the
 * envelope on the last line. A server that answers with plain JSON instead
 * (errors, no provider, an /ask that is not a Check, the demo) is parsed as usual.
 */
export async function apiStream(path, body = {}, onEvent = () => {}) {
    const payload = withRepo(body);
    if (demoHandler && DEMO_PATHS.has(path)) return demoHandler(path, payload, onEvent);
    let response;
    try {
        response = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson, application/json' },
            body: JSON.stringify(payload),
        });
    } catch {
        return UNREACHABLE;
    }
    if (!(response.headers.get('Content-Type') || '').includes('application/x-ndjson') || !response.body) return parse(response);

    // Returns the envelope for the closing `done` line; reports anything else.
    const handle = (line) => {
        if (!line.trim()) return null;
        let event;
        try {
            event = JSON.parse(line);
        } catch {
            return null;
        }
        if (!event || typeof event !== 'object') return null;
        if (event.event === 'done') {
            const envelope = { ...event };
            delete envelope.event;
            return envelope;
        }
        try {
            onEvent(event);
        } catch (error) {
            console.error(error);
        }
        return null;
    };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let newline;
            while ((newline = buffer.indexOf('\n')) >= 0) {
                const envelope = handle(buffer.slice(0, newline));
                buffer = buffer.slice(newline + 1);
                if (envelope) return envelope;
            }
        }
        const envelope = handle(buffer + decoder.decode());
        if (envelope) return envelope;
    } catch {
        // The connection dropped mid-answer.
    }
    return STREAM_ENDED;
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
