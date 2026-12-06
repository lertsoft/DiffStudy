/**
 * Backward compatibility for the DiffLearn -> DiffStudy rename.
 *
 * Every `DIFFSTUDY_*` setting keeps working under its old `DIFFLEARN_*` name for
 * at least one release cycle. Without this an upgrade silently drops a user's
 * provider and model, and — worse for a server — silently narrows a bind
 * address, an origin allowlist, or a repository allowlist that the operator had
 * deliberately widened.
 *
 * The new name always wins. The legacy name is only consulted when the new one
 * is unset or empty.
 */

const CURRENT_PREFIX = 'DIFFSTUDY_';
const LEGACY_PREFIX = 'DIFFLEARN_';

const legacyNamesSeen = new Set<string>();
let noticeEmitted = false;
let noticeSuppressed = false;

/** The pre-rename name for a `DIFFSTUDY_*` variable, or `null` if there is none. */
export function legacyEnvName(name: string): string | null {
    if (!name.startsWith(CURRENT_PREFIX)) return null;
    return `${LEGACY_PREFIX}${name.slice(CURRENT_PREFIX.length)}`;
}

/**
 * Read a `DIFFSTUDY_*` variable, falling back to its `DIFFLEARN_*` alias.
 *
 * Empty strings count as unset so that `DIFFSTUDY_HOST=` does not mask a
 * still-configured `DIFFLEARN_HOST`.
 */
export function readEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const current = env[name];
    if (current !== undefined && current !== '') return current;

    const legacy = legacyEnvName(name);
    if (!legacy) return current;

    const value = env[legacy];
    if (value !== undefined && value !== '') {
        noteLegacySetting(legacy);
        return value;
    }

    return current;
}

/**
 * Record that a legacy setting was used and emit the deprecation notice.
 *
 * Only variable names are logged. A value could be a bind address, an origin,
 * or a filesystem path, none of which belong in output that may be captured.
 */
export function noteLegacySetting(name: string): void {
    legacyNamesSeen.add(name);
    if (noticeEmitted || noticeSuppressed) return;
    noticeEmitted = true;
    console.warn(
        'Note: DiffStudy is reading deprecated DiffLearn settings. '
        + 'Rename DIFFLEARN_* variables to DIFFSTUDY_* and ~/.difflearn to ~/.diffstudy; '
        + 'the old names will stop working in a future release.',
    );
}

/** Legacy names read so far this process, for diagnostics and tests. */
export function legacySettingsUsed(): string[] {
    return [...legacyNamesSeen].sort();
}

/**
 * Silence the deprecation notice. The hosted server sets this because its logs
 * are structured, and tests set it to keep output readable.
 */
export function setLegacyNoticeSuppressed(suppressed: boolean): void {
    noticeSuppressed = suppressed;
}

/** Reset the once-per-process notice state. Primarily for tests. */
export function resetLegacyEnvState(): void {
    legacyNamesSeen.clear();
    noticeEmitted = false;
    noticeSuppressed = false;
}
