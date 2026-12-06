import type { Config } from '../config';
import { getProviderEnvKey } from '../config';
import {
    describeAuth,
    getHarnessSnapshots,
    isHarnessUsable,
    type GetHarnessSnapshotsOptions,
    type HarnessSnapshot,
} from '../harness/registry';
import type { Surface } from '../git/target';

/** Exit code for "not configured" (sysexits EX_CONFIG). */
export const EXIT_NOT_CONFIGURED = 78;

export interface FoundHarness {
    id: string;
    name: string;
    /** "signed in", "signed out", "signed in (ChatGPT)"... */
    status: string;
    usable: boolean;
}

/**
 * What every surface says when DiffStudy's own model is not set up. One
 * source so the CLI, terminal UI, Web, and MCP never drift apart.
 */
export interface UnavailableNotice {
    title: string;
    /** Only when a provider was chosen and its key is missing. */
    reason?: string;
    found: FoundHarness[];
    /** "Found Codex (signed in) and Claude Code (signed out)." */
    foundLine: string | null;
    fix: string;
    fixCommand: string;
}

function joinList(parts: string[]): string {
    if (parts.length <= 1) return parts[0] ?? '';
    return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** Why the configured provider cannot run, in one sentence, or `undefined` when nothing was set up. */
export function unavailableReason(config?: Config): string | undefined {
    if (!config || config.providerSource !== 'chosen') return undefined;
    const envKey = getProviderEnvKey(config.provider);
    return envKey ? `${config.provider} is selected, but ${envKey} is not set.` : undefined;
}

export function noticeFromSnapshots(snapshots: HarnessSnapshot[], config?: Config): UnavailableNotice {
    const found = snapshots
        .filter((snapshot) => snapshot.installed)
        .map((snapshot): FoundHarness => ({
            id: snapshot.id,
            name: snapshot.displayName,
            status: describeAuth(snapshot),
            usable: snapshot.status === 'ready' && isHarnessUsable(snapshot),
        }))
        .sort((a, b) => Number(b.usable) - Number(a.usable));

    return {
        title: 'No AI provider is set up yet.',
        reason: unavailableReason(config),
        found,
        foundLine: found.length > 0 ? `Found ${joinList(found.map((harness) => `${harness.name} (${harness.status})`))}.` : null,
        fix: found.some((harness) => harness.usable)
            ? `Use one of them: diffstudy config`
            : 'Set one up: diffstudy config',
        fixCommand: 'diffstudy config',
    };
}

/**
 * Build the notice. Harness snapshots come from the shared cache, so this is
 * fast after the first probe; probing failures never block the notice.
 */
export async function buildUnavailableNotice(
    config?: Config,
    options: GetHarnessSnapshotsOptions = { staleWhileRevalidate: true },
): Promise<UnavailableNotice> {
    let snapshots: HarnessSnapshot[] = [];
    try {
        snapshots = await getHarnessSnapshots(options);
    } catch {
        snapshots = [];
    }
    return noticeFromSnapshots(snapshots, config);
}

export interface FormatUnavailableOptions {
    surface: Surface;
    /**
     * How to get the same result without DiffStudy's model, e.g.
     * `diffstudy brief security-check --base main` (CLI) or the
     * `get_skill_brief` arguments (MCP).
     */
    fallback?: string;
    /** "Matched Security check, not run." for routed questions. */
    matched?: string;
}

/** Plain-text notice for terminals and MCP results. */
export function formatUnavailable(notice: UnavailableNotice, options: FormatUnavailableOptions): string {
    const lines = [notice.title];
    if (options.matched) lines.push(options.matched);
    if (notice.reason) lines.push(notice.reason);
    if (notice.foundLine) lines.push(notice.foundLine);
    lines.push(notice.fix);
    if (options.fallback) {
        lines.push(options.surface === 'mcp'
            ? `Build it yourself instead: ${options.fallback}`
            : `Or let your AI app do it: ${options.fallback}`);
    }
    return lines.join('\n');
}

/** JSON shape the API returns alongside `llmAvailable: false`. */
export function serializeNotice(notice: UnavailableNotice, extra: { matched?: string; briefCommand?: string } = {}) {
    return { ...notice, ...extra };
}
