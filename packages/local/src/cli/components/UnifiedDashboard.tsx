import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Box, Text, useInput, useApp, useStdout } from 'ink';
import TextInput from 'ink-text-input';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import {
    DIFF_BUDGETS,
    DiffFormatter,
    GitExtractor,
    describeTarget,
    findGitRoot,
    fitDiffsToBudget,
    formatCliCommand,
    formatOmittedSection,
    getTargetDiffs,
    resolveTargetRefs,
    toUserError,
    type BranchInfo,
    type CommitInfo,
    type DiffTarget,
    type ParsedDiff,
} from '@diffstudy/shared/git';
import { LLMClient, type ChatMessage } from '@diffstudy/shared/llm';
import { createExplainPrompt, createQuestionPrompt, createReviewPrompt, createSummaryPrompt, SYSTEM_PROMPT } from '@diffstudy/shared/llm/prompts';
import { loadConfig, isLLMAvailable, modelLabel, type Config } from '@diffstudy/shared/config';
import { buildUnavailableNotice, formatUnavailable, type UnavailableNotice } from '@diffstudy/shared/llm/unavailable';
import { formatProvenance, provenanceFrom } from '@diffstudy/shared/llm/provenance';
import {
    ADVERTISED_ROUTES,
    SKILL_REGISTRY,
    buildArtifactLabel,
    formatLocalDateTime,
    getFollowUpSkills,
    getSkillEntry,
    getSkillsBackgroundMode,
    hashDiffs,
    listArtifacts,
    routeQuestion,
    saveSkillArtifact,
    suggestSkills,
    type ArtifactEntry,
    type SkillEntry,
} from '@diffstudy/shared/skills';
import { formatCheckResult, peekSkillResult, planCheck, runCheck, runSkillOnDiffs, type ChatCapable } from '@diffstudy/shared/skills/runner';
import { SLASH_COMMANDS, findSlashCommand, getMatchingCommands, type SlashCommand } from '../slashCommands';
import { checkForUpdates, formatUpdateMessage, type UpdateInfo } from '../../update';
import {
    boxSafe,
    buildFileRows,
    filePath,
    fitLine,
    fileStatus,
    renderMarkdown,
    terminalSafe,
    windowStart,
    wrapStyled,
    type Segment,
    type StyledLine,
} from './styledText';

/** Replaceable side effects, so tests and embedders can run the dashboard without a real model, browser or network. */
export interface DashboardServices {
    loadConfig?: () => Config;
    createLLM?: (config: Config) => ChatCapable;
    unavailableNotice?: (config: Config | undefined) => Promise<UnavailableNotice>;
    openPath?: (target: string) => void;
    checkForUpdates?: () => Promise<UpdateInfo | null>;
    /** Start the Web UI and return its URL. */
    startWeb?: () => Promise<string>;
}

interface UnifiedDashboardProps {
    repoPath?: string;
    initialTarget?: DiffTarget;
    services?: DashboardServices;
}

type DiffViewId = 'local' | 'staged' | 'target';
type ViewId = DiffViewId | 'history' | 'chat';
type Overlay = 'help' | 'library' | 'compare-commit' | 'compare-branch';
type Tone = 'info' | 'warn' | 'error' | 'success';

interface DiffCursor {
    file: number;
    open: boolean;
    scroll: number;
}

interface Entry {
    role: 'user' | 'assistant' | 'system';
    text: string;
    tone?: Tone;
    /** "↳ Answered with …" above a routed answer. */
    note?: string;
    /** Library path of the saved result. */
    saved?: string;
    /** Provenance footer under a model answer. */
    meta?: string;
}

interface SectionProgress {
    id: string;
    label: string;
    icon: string;
    state: 'running' | 'done' | 'cached' | 'failed';
}

interface Busy {
    label: string;
    startedAt: number;
    sections?: SectionProgress[];
}

interface PendingConfirm {
    entry: SkillEntry;
    query: string;
    matched: string;
}

interface Quiz {
    diffs: ParsedDiff[];
    scope: string;
    history: ChatMessage[];
}

const LOCAL: DiffTarget = { kind: 'local' };
const STAGED: DiffTarget = { kind: 'staged' };
const FIRST_CURSOR: DiffCursor = { file: 0, open: false, scroll: 0 };
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const MAX_COMMAND_ROWS = 8;
const HISTORY_LIMIT = 200;
const CHECK_LABEL = '✅ Check';

const skillsBackgroundMode = getSkillsBackgroundMode();

const TONE_COLORS: Record<Tone, string> = { info: 'white', warn: 'yellow', error: 'redBright', success: 'greenBright' };

function defaultOpenPath(target: string): void {
    const command = process.platform === 'darwin' ? ['open', target]
        : process.platform === 'win32' ? ['cmd', '/c', 'start', '', target]
            : ['xdg-open', target];
    Bun.spawn(command, { stdout: 'ignore', stderr: 'ignore' });
}

async function defaultStartWeb(): Promise<string> {
    const { startAPIServer } = await import('../../api/server');
    const { port, hostname } = await startAPIServer();
    return `http://${hostname === '0.0.0.0' || hostname === '::' ? 'localhost' : hostname}:${port}`;
}

function budgetedPrompt(diffs: ParsedDiff[], build: (fitted: ParsedDiff[]) => string): string {
    const fitted = fitDiffsToBudget(diffs, DIFF_BUDGETS.model);
    return [build(fitted.diffs), formatOmittedSection(fitted.omitted, { heading: 'Files left out of this prompt' })].filter(Boolean).join('\n\n');
}

function followUpHint(excludeId?: string): string {
    return `Go deeper: ${getFollowUpSkills(excludeId).map((s) => `\`${s.command}\` ${s.label.toLowerCase()}`).join(' · ')}`;
}

function totals(diffs: ParsedDiff[]): { additions: number; deletions: number } {
    return diffs.reduce((sum, d) => ({ additions: sum.additions + d.additions, deletions: sum.deletions + d.deletions }), { additions: 0, deletions: 0 });
}

function plural(count: number, word: string): string {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function firstLine(message: string): string {
    return message.split('\n')[0];
}

function errorText(error: unknown, target?: DiffTarget, repo?: string): string {
    const err = toUserError(error, { target, repo, surface: 'cli' });
    return 'toText' in err && typeof err.toText === 'function' ? err.toText() : err.message;
}

function entryRows(entry: Entry, width: number): StyledLine[] {
    if (entry.role === 'user') {
        return wrapStyled([{ text: '❯ ', color: 'cyan', bold: true }, { text: entry.text, bold: true }], width, { indent: { text: '  ' } });
    }
    const rows: StyledLine[] = [];
    if (entry.note) rows.push(...wrapStyled([{ text: entry.note, color: 'magenta', italic: true }], width));
    rows.push(...renderMarkdown(entry.text, width, entry.role === 'system' ? { color: TONE_COLORS[entry.tone ?? 'info'] } : {}));
    if (entry.saved) {
        rows.push([{ text: 'Saved · press o to open', color: 'greenBright', bold: true }]);
        rows.push(...wrapStyled([{ text: entry.saved, dim: true }], width, { hard: true }));
    }
    if (entry.meta) rows.push(...wrapStyled([{ text: entry.meta, dim: true }], width));
    return rows;
}

const Row: React.FC<{ line: StyledLine; width: number; boxed?: boolean }> = ({ line, width, boxed }) => (
    <Text wrap="truncate-end">
        {line.length === 0 ? ' ' : fitLine(boxed ? line.map((s) => ({ ...s, text: boxSafe(s.text) })) : line, width).map((segment, i) => (
            <Text key={i} color={segment.color} bold={segment.bold} dimColor={segment.dim} italic={segment.italic} inverse={segment.inverse}>
                {terminalSafe(segment.text)}
            </Text>
        ))}
    </Text>
);

const Rows: React.FC<{ rows: StyledLine[]; width: number }> = ({ rows, width }) => (
    <>
        {rows.map((line, i) => <Row key={i} line={line} width={width} />)}
    </>
);

const KEY_HELP: Array<[string, string]> = [
    ['/', 'Ask a question or type a command'],
    ['Esc', 'Leave the input, go back, or close'],
    ['j k ↑ ↓', 'Move in lists, scroll diffs and chat'],
    ['PgUp PgDn', 'Scroll a page'],
    ['Enter', 'Open the selected file, commit, or result'],
    ['Tab ]', 'Next view'],
    ['[', 'Previous view'],
    ['o', 'Open the latest saved result'],
    ['l', 'Library: pick a saved result'],
    ['?', 'This help'],
    ['q', 'Quit'],
];

export const UnifiedDashboard: React.FC<UnifiedDashboardProps> = ({
    repoPath = process.cwd(),
    initialTarget,
    services = {},
}) => {
    const { exit } = useApp();
    const { stdout } = useStdout();
    const svc = useRef(services).current;
    const git = useMemo(() => new GitExtractor(repoPath), [repoPath]);
    const repoRoot = useMemo(() => findGitRoot(repoPath) ?? repoPath, [repoPath]);
    const projectName = path.basename(repoRoot);

    const [size, setSize] = useState({ columns: stdout.columns || 80, rows: stdout.rows || 24 });
    useEffect(() => {
        const onResize = () => setSize({ columns: stdout.columns || 80, rows: stdout.rows || 24 });
        stdout.on('resize', onResize);
        return () => {
            stdout.off('resize', onResize);
        };
    }, [stdout]);

    // Repository data
    const [loading, setLoading] = useState(true);
    const [fatal, setFatal] = useState<string | null>(null);
    const [localDiffs, setLocalDiffs] = useState<ParsedDiff[]>([]);
    const [stagedDiffs, setStagedDiffs] = useState<ParsedDiff[]>([]);
    const [commits, setCommits] = useState<CommitInfo[]>([]);
    const [branches, setBranches] = useState<BranchInfo[]>([]);
    const [currentBranch, setCurrentBranch] = useState('');
    const opensTarget = initialTarget?.kind === 'commit' || initialTarget?.kind === 'branch';
    const [target, setTarget] = useState<DiffTarget | null>(opensTarget && initialTarget ? initialTarget : null);
    const [targetTitle, setTargetTitle] = useState(opensTarget && initialTarget ? describeTarget(initialTarget).scope : '');
    const [targetDiffs, setTargetDiffs] = useState<ParsedDiff[]>([]);
    const [targetLoading, setTargetLoading] = useState(opensTarget);
    const [targetError, setTargetError] = useState<string | null>(null);
    const [targetOrigin, setTargetOrigin] = useState<ViewId | null>(null);

    // Provider
    const [config, setConfig] = useState<Config | undefined>();
    const [llm, setLlm] = useState<ChatCapable | null>(null);
    const [configChecked, setConfigChecked] = useState(false);
    const noticeRef = useRef<Promise<UnavailableNotice> | null>(null);

    // Navigation
    const initialView: DiffViewId = initialTarget?.kind === 'staged' ? 'staged' : opensTarget ? 'target' : 'local';
    const [view, setView] = useState<ViewId>(initialView);
    const [subject, setSubject] = useState<DiffViewId>(initialView);
    const [cursors, setCursors] = useState<Record<DiffViewId, DiffCursor>>({ local: FIRST_CURSOR, staged: FIRST_CURSOR, target: FIRST_CURSOR });
    const [historyIndex, setHistoryIndex] = useState(0);
    const [overlay, setOverlay] = useState<Overlay | null>(null);
    const [overlayIndex, setOverlayIndex] = useState(0);
    const [libraryItems, setLibraryItems] = useState<ArtifactEntry[]>([]);

    // Conversation
    const [typing, setTyping] = useState(false);
    const [draft, setDraft] = useState('');
    const [commandIndex, setCommandIndex] = useState(0);
    const [entries, setEntries] = useState<Entry[]>([]);
    const [chatOffset, setChatOffset] = useState(0);
    const [busy, setBusy] = useState<Busy | null>(null);
    const [pending, setPending] = useState<PendingConfirm | null>(null);
    const [quiz, setQuiz] = useState<Quiz | null>(null);
    const [status, setStatus] = useState<string | null>(null);
    const [lastSaved, setLastSaved] = useState<string | null>(null);
    const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
    const [, setTick] = useState(0);
    const [cacheVersion, setCacheVersion] = useState(0);
    const backgroundRuns = useRef(new Set<string>());
    const webUrl = useRef<string | null>(null);

    const openPath = svc.openPath ?? defaultOpenPath;
    const getNotice = (fresh = false): Promise<UnavailableNotice> => {
        if (fresh || !noticeRef.current) {
            noticeRef.current = (svc.unavailableNotice ?? ((c) => buildUnavailableNotice(c)))(config);
        }
        return noticeRef.current;
    };

    const applyConfig = (next: Config | undefined): boolean => {
        setConfig(next);
        if (next && isLLMAvailable(next)) {
            setLlm(() => (svc.createLLM ?? ((c: Config) => new LLMClient(c)))(next));
            return true;
        }
        setLlm(null);
        return false;
    };

    const readConfig = (): { config?: Config; error?: string } => {
        try {
            return { config: (svc.loadConfig ?? loadConfig)() };
        } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) };
        }
    };

    const say = (entry: Entry) => {
        setEntries((prev) => [...prev, entry]);
        setChatOffset(0);
        setView('chat');
    };
    const sayInfo = (text: string, tone: Tone = 'info') => say({ role: 'system', text, tone });
    const echo = (text: string) => {
        setEntries((prev) => [...prev, { role: 'user', text }]);
        setChatOffset(0);
        setView('chat');
    };

    const openTarget = async (next: DiffTarget, origin: ViewId | null) => {
        setTarget(next);
        setTargetTitle(describeTarget(next).scope);
        setTargetDiffs([]);
        setTargetError(null);
        setTargetLoading(true);
        setTargetOrigin(origin);
        setCursors((prev) => ({ ...prev, target: FIRST_CURSOR }));
        setView('target');
        setSubject('target');
        try {
            const resolved = await resolveTargetRefs(git, next).catch(() => next);
            const diffs = await getTargetDiffs(git, resolved, 'cli');
            setTarget(resolved);
            let title = describeTarget(resolved).scope;
            if (resolved.kind === 'commit' && !resolved.compare) {
                const subjectLine = await git.getCommitSubject(resolved.commit).catch(() => null);
                if (subjectLine) title = `${title} · ${subjectLine}`;
            }
            setTargetTitle(title);
            setTargetDiffs(diffs);
        } catch (error) {
            setTargetError(errorText(error, next, repoPath));
        } finally {
            setTargetLoading(false);
        }
    };

    const reloadWorkingTree = async () => {
        const [local, staged] = await Promise.all([
            getTargetDiffs(git, LOCAL, 'cli').catch(() => null),
            getTargetDiffs(git, STAGED, 'cli').catch(() => null),
        ]);
        if (local) setLocalDiffs(local);
        if (staged) setStagedDiffs(staged);
    };

    useEffect(() => {
        let cancelled = false;
        const init = async () => {
            const loaded = readConfig();
            applyConfig(loaded.config);
            setConfigChecked(true);
            if (loaded.error) sayInfo(loaded.error, 'error');

            if (!await git.isRepo()) {
                if (!cancelled) {
                    setFatal(errorText(new Error('not a git repository'), undefined, repoPath));
                    setLoading(false);
                }
                return;
            }

            const [local, staged, history, branchList, branch] = await Promise.all([
                getTargetDiffs(git, LOCAL, 'cli').catch(() => [] as ParsedDiff[]),
                getTargetDiffs(git, STAGED, 'cli').catch(() => [] as ParsedDiff[]),
                git.getCommitHistory(HISTORY_LIMIT).catch(() => [] as CommitInfo[]),
                git.getBranches().catch(() => [] as BranchInfo[]),
                git.getCurrentBranch().catch(() => ''),
            ]);
            if (cancelled) return;
            setLocalDiffs(local);
            setStagedDiffs(staged);
            setCommits(history);
            setBranches(branchList);
            setCurrentBranch(branch);
            setLoading(false);

            if (opensTarget && initialTarget) {
                void openTarget(initialTarget, null);
            } else if (initialTarget?.kind === 'project') {
                setStatus('The terminal UI shows diffs. For the whole project: diffstudy brief study --project');
            }

            void (svc.checkForUpdates ?? checkForUpdates)().then((info) => {
                if (info && !cancelled) setUpdateInfo(info);
            }).catch(() => {
                // An offline update check is not worth a message.
            });
        };
        void init();
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [repoPath]);

    useEffect(() => {
        if (!busy) return;
        const timer = setInterval(() => setTick((t) => t + 1), 100);
        return () => clearInterval(timer);
    }, [busy]);

    useEffect(() => {
        if (!status) return;
        const timer = setTimeout(() => setStatus(null), 8000);
        return () => clearTimeout(timer);
    }, [status]);

    // What questions and commands apply to: the last diff view the user looked at.
    const subjectView: DiffViewId = subject === 'target' && !target ? 'local' : subject;
    const subjectTarget: DiffTarget = subjectView === 'local' ? LOCAL : subjectView === 'staged' ? STAGED : target ?? LOCAL;
    const subjectDiffs = subjectView === 'local' ? localDiffs : subjectView === 'staged' ? stagedDiffs : targetDiffs;
    const subjectDesc = describeTarget(subjectTarget);
    const subjectLabel = `${subjectDesc.scope.charAt(0).toLowerCase()}${subjectDesc.scope.slice(1)}`;

    const diffsFor = (id: DiffViewId) => (id === 'local' ? localDiffs : id === 'staged' ? stagedDiffs : targetDiffs);

    const views: ViewId[] = ['local', 'staged', 'history', ...(target ? ['target' as const] : []), 'chat'];

    const suggestions = useMemo(() => suggestSkills(subjectDiffs, skillsBackgroundMode), [subjectDiffs]);
    const readySkillIds = useMemo(
        () => new Set(suggestions.filter((s) => peekSkillResult(s.skillId, subjectDiffs, { cacheIdentity: llm?.cacheIdentity })).map((s) => s.skillId)),
        // cacheVersion bumps when a background run lands in the shared cache
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [suggestions, subjectDiffs, cacheVersion, llm],
    );

    useEffect(() => {
        if (!llm || !suggestions.some((s) => s.autoRun)) return;
        const diffHash = hashDiffs(subjectDiffs);
        for (const suggestion of suggestions) {
            if (!suggestion.autoRun || readySkillIds.has(suggestion.skillId)) continue;
            const runKey = `${suggestion.skillId}|${diffHash}`;
            if (backgroundRuns.current.has(runKey)) continue;
            backgroundRuns.current.add(runKey);
            void runSkillOnDiffs(llm, suggestion.skillId, subjectDiffs, { format: 'markdown', scope: subjectDesc.scope })
                .then(() => setCacheVersion((v) => v + 1))
                .catch(() => {
                    // Background runs are best-effort; the user can still run the skill explicitly.
                })
                .finally(() => backgroundRuns.current.delete(runKey));
        }
    }, [llm, suggestions, readySkillIds, subjectDiffs, subjectDesc.scope]);

    // ---- Layout ----
    // One spare column, because Ink and terminals still disagree on a few symbols' widths.
    const width = Math.max(20, size.columns - 2);
    const inputWidth = Math.max(16, size.columns - 5);
    const commandMatches = typing && draft.startsWith('/') ? getMatchingCommands(draft) : [];
    const commandRows = typing && draft.startsWith('/') ? 1 + Math.min(MAX_COMMAND_ROWS, commandMatches.length) : 0;
    const showSuggestions = (view === 'local' || view === 'staged' || view === 'target') && view === subjectView && suggestions.length > 0;
    const suggestionRows = showSuggestions ? Math.min(2, suggestions.length) : 0;
    // header, tabs, input box (3), footer, one spare row so Ink never scrolls the terminal
    const mainHeight = Math.max(4, size.rows - 1 - 1 - (3 + commandRows) - 1 - 1);
    const bodyHeight = Math.max(2, mainHeight - 1 - suggestionRows);

    const openRows = useMemo(() => {
        if (view !== 'local' && view !== 'staged' && view !== 'target') return [];
        const cursor = cursors[view];
        const diff = diffsFor(view)[cursor.file];
        return cursor.open && diff ? buildFileRows(diff, width) : [];
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [view, cursors, localDiffs, stagedDiffs, targetDiffs, width]);

    const transcriptRows = useMemo(() => {
        const rows: StyledLine[] = [];
        entries.forEach((entry, i) => {
            if (i > 0) rows.push([]);
            rows.push(...entryRows(entry, width));
        });
        return rows;
    }, [entries, width]);

    const chatTail = (): StyledLine[] => {
        const rows: StyledLine[] = [];
        if (busy) {
            const frame = SPINNER[Math.floor(Date.now() / 100) % SPINNER.length];
            const seconds = Math.floor((Date.now() - busy.startedAt) / 1000);
            rows.push([], [{ text: `${frame} ${busy.label}`, color: 'cyan' }, { text: ` · ${seconds}s`, dim: true }]);
            for (const section of busy.sections ?? []) {
                const mark = section.state === 'running' ? frame : section.state === 'failed' ? '✗' : '✓';
                const color = section.state === 'running' ? 'cyan' : section.state === 'failed' ? 'redBright' : 'greenBright';
                const suffix = section.state === 'cached' ? ' (cached)' : section.state === 'failed' ? ' (failed)' : section.state === 'running' ? '…' : '';
                rows.push([{ text: `  ${mark} `, color }, { text: `${section.icon} ${section.label}${suffix}` }]);
            }
        }
        if (pending) {
            rows.push([], [{ text: `Run ${pending.entry.icon} ${pending.entry.label}? `, color: 'yellow', bold: true }, { text: 'Enter · Esc for a plain answer', color: 'yellow' }]);
        }
        if (quiz && !busy && !pending) {
            rows.push([], [{ text: '🎓 Quiz in progress · reply to answer · /end to stop', color: 'magenta' }]);
        }
        return rows;
    };

    // ---- Actions ----
    const briefCommand = (name: string) => formatCliCommand(`brief ${name}`, subjectTarget, path.resolve(repoPath) === process.cwd() ? undefined : repoPath);

    const showNotice = async (options: { matched?: string; fallback?: string }) => {
        const notice = await getNotice();
        sayInfo(formatUnavailable(notice, { surface: 'cli', matched: options.matched, fallback: options.fallback }), 'warn');
    };

    const emptyMessage = () => `No changes in ${subjectLabel}.\nPick a commit in History (Tab), switch with /local or /staged, or /compare a branch.`;

    const provenance = (result: { cached?: boolean; usage?: { inputTokens: number; outputTokens: number } }, durationMs?: number) =>
        config ? formatProvenance(provenanceFrom(config, result, durationMs)) : undefined;

    const saveResult = (skillId: string, body: { html?: string; content?: string }, focus?: string): string => {
        const savedPath = saveSkillArtifact({
            skillId,
            ...(body.html !== undefined ? { html: body.html } : { content: body.content, extension: 'md' }),
            label: buildArtifactLabel(projectName, subjectDesc.slug, focus),
            metadata: {
                source: 'diffstudy',
                model: config ? modelLabel(config) : undefined,
                repo: repoRoot,
                project: projectName,
                scope: subjectDesc.scope,
                focus,
            },
        });
        setLastSaved(savedPath);
        setStatus('Saved · press o to open');
        setTyping(false);
        return savedPath;
    };

    const runTask = async (label: string, work: () => Promise<void>, sections?: SectionProgress[]) => {
        setBusy({ label, startedAt: Date.now(), sections });
        try {
            await work();
        } catch (error) {
            sayInfo(firstLine(errorText(error, subjectTarget, repoPath)), 'error');
        } finally {
            setBusy(null);
        }
    };

    const askPlain = (model: ChatCapable, label: string, prompt: string, extra: { note?: string; after?: string } = {}) =>
        runTask(label, async () => {
            const started = Date.now();
            const response = await model.chat([
                { role: 'system', content: SYSTEM_PROMPT },
                { role: 'user', content: prompt },
            ]);
            say({
                role: 'assistant',
                text: extra.after ? `${response.content}\n\n${extra.after}` : response.content,
                note: extra.note,
                meta: provenance({ usage: response.usage }, Date.now() - started),
            });
        });

    const runSkill = (model: ChatCapable, entry: SkillEntry, options: { focus?: string; note?: string } = {}) => {
        const diffs = subjectDiffs;
        const scope = subjectDesc.scope;
        return runTask(`${entry.icon} ${entry.label}`, async () => {
            if (entry.id === 'socratic-tutor') {
                const result = await runSkillOnDiffs(model, entry.id, diffs, { scope, focus: options.focus });
                setQuiz({ diffs, scope, history: [{ role: 'assistant', content: result.content }] });
                say({ role: 'assistant', text: result.content, note: options.note, meta: provenance(result, result.durationMs) });
                return;
            }
            const result = await runSkillOnDiffs(model, entry.id, diffs, { format: entry.output, scope, focus: options.focus });
            const meta = provenance(result, result.durationMs);
            if (entry.output === 'html') {
                if (!result.html) {
                    say({ role: 'assistant', text: result.content, note: options.note, meta });
                    sayInfo('The model did not return a complete HTML page, so nothing was saved. Try again.', 'warn');
                    return;
                }
                const saved = saveResult(entry.id, { html: result.html }, options.focus);
                say({ role: 'assistant', text: `${entry.icon} **${entry.label}** is ready.\n\n${followUpHint(entry.id)}`, note: options.note, saved, meta });
                return;
            }
            const saved = saveResult(entry.id, { content: result.content }, options.focus);
            say({ role: 'assistant', text: result.content, note: options.note, saved, meta });
        });
    };

    const runFullCheck = (model: ChatCapable, note?: string) => {
        const diffs = subjectDiffs;
        const plan = planCheck(diffs);
        const sections: SectionProgress[] = [
            { id: 'review', label: 'Code review', icon: '📋', state: 'running' },
            ...plan.run.map((id) => {
                const entry = getSkillEntry(id);
                return { id, label: entry?.label ?? id, icon: entry?.icon ?? '🧩', state: 'running' as const };
            }),
        ];
        return runTask(CHECK_LABEL, async () => {
            const started = Date.now();
            const result = await runCheck(model, diffs, {
                scope: subjectDesc.scope,
                onSectionDone: (section) => setBusy((prev) => prev && {
                    ...prev,
                    sections: prev.sections?.map((s) => (s.id === section.id
                        ? { ...s, state: section.error ? 'failed' : section.cached ? 'cached' : 'done' }
                        : s)),
                }),
            });
            setCacheVersion((v) => v + 1);
            const content = formatCheckResult(result);
            const saved = saveResult('check', { content });
            const allCached = result.sections.every((s) => s.cached);
            say({
                role: 'assistant',
                text: `## ${CHECK_LABEL}\n\n${content}`,
                note,
                saved,
                meta: provenance({ cached: allCached }, Date.now() - started),
            });
        }, sections);
    };

    const quizTurn = (model: ChatCapable, current: Quiz, message: string) => runTask('🎓 Quiz me', async () => {
        const result = await runSkillOnDiffs(model, 'socratic-tutor', current.diffs, {
            scope: current.scope,
            history: current.history,
            message,
        });
        setQuiz((prev) => prev && {
            ...prev,
            history: [...prev.history, { role: 'user', content: message }, { role: 'assistant', content: result.content }],
        });
        say({ role: 'assistant', text: result.content, meta: provenance(result, result.durationMs) });
    });

    const fallbackFor = (command: SlashCommand): string | undefined => {
        if (command.skillId) return briefCommand(getSkillEntry(command.skillId)?.name ?? command.skillId);
        if (command.cmd === '/check' || command.cmd === '/review') return briefCommand('check');
        if (command.cmd === '/explain') return briefCommand('study');
        return undefined;
    };

    const runModelCommand = async (command: SlashCommand) => {
        echo(command.cmd);
        if (!llm) {
            await showNotice({ fallback: fallbackFor(command) });
            return;
        }
        if (busy) {
            sayInfo(`Still working on ${busy.label}. Wait for it to finish.`, 'warn');
            return;
        }
        if (subjectDiffs.length === 0) {
            sayInfo(emptyMessage(), 'warn');
            return;
        }
        const diffs = subjectDiffs;
        switch (command.cmd) {
            case '/explain':
                return askPlain(llm, '💡 Explain', budgetedPrompt(diffs, createExplainPrompt), { after: followUpHint() });
            case '/review':
                return askPlain(llm, '📋 Code review', budgetedPrompt(diffs, createReviewPrompt));
            case '/summary':
                return askPlain(llm, '📝 Summary', budgetedPrompt(diffs, createSummaryPrompt));
            case '/check':
                return runFullCheck(llm);
        }
        const entry = command.skillId ? getSkillEntry(command.skillId) : undefined;
        if (entry) return runSkill(llm, entry);
    };

    const ask = async (query: string) => {
        echo(query);
        if (quiz) {
            if (!llm) return showNotice({ fallback: briefCommand('quiz') });
            if (busy) return sayInfo(`Still working on ${busy.label}. Wait for it to finish.`, 'warn');
            return quizTurn(llm, quiz, query);
        }

        const route = routeQuestion(query);
        if (!llm) {
            const label = route?.kind === 'skill' ? route.entry.label : route?.kind === 'check' ? 'Check' : undefined;
            const name = route?.kind === 'skill' ? route.entry.name : route?.kind === 'check' ? 'check' : 'study';
            return showNotice({ matched: label ? `Matched ${label}, not run.` : undefined, fallback: briefCommand(name) });
        }
        if (busy) return sayInfo(`Still working on ${busy.label}. Wait for it to finish.`, 'warn');
        if (subjectDiffs.length === 0) return sayInfo(emptyMessage(), 'warn');

        if (route?.kind === 'check') {
            return runFullCheck(llm, `↳ Answered with ${CHECK_LABEL} (matched "${route.matched}")`);
        }
        if (route?.kind === 'skill') {
            if (route.entry.cost === 'high') {
                setPending({ entry: route.entry, query, matched: route.matched });
                setTyping(false);
                return;
            }
            return runSkill(llm, route.entry, { focus: query, note: `↳ Answered with ${route.entry.icon} ${route.entry.label} (matched "${route.matched}")` });
        }
        return askPlain(llm, 'Answering', budgetedPrompt(subjectDiffs, (d) => createQuestionPrompt(d, query)));
    };

    const confirmPending = (run: boolean) => {
        const current = pending;
        setPending(null);
        if (!current || !llm) return;
        setTyping(true);
        if (run) {
            void runSkill(llm, current.entry, {
                focus: current.query,
                note: `↳ Answered with ${current.entry.icon} ${current.entry.label} (matched "${current.matched}")`,
            });
        } else {
            void askPlain(llm, 'Answering', budgetedPrompt(subjectDiffs, (d) => createQuestionPrompt(d, current.query)));
        }
    };

    const showView = (next: ViewId) => {
        setView(next);
        if (next === 'local' || next === 'staged' || next === 'target') setSubject(next);
    };

    const openLibrary = () => {
        setLibraryItems(listArtifacts({ limit: 0 }));
        setOverlay('library');
        setOverlayIndex(0);
        setTyping(false);
    };

    const openLatest = () => {
        const latest = lastSaved ?? listArtifacts({ limit: 1 })[0]?.path;
        if (!latest) {
            setStatus('Nothing saved yet. /study, /diagram and /check save results to the library.');
            return;
        }
        openPath(latest);
        setStatus(`Opened ${path.basename(latest)}`);
    };

    const startCompare = () => {
        setTyping(false);
        if (subjectView === 'target' && target?.kind === 'commit') {
            const anchor = commits.findIndex((c) => c.hash.startsWith(target.commit));
            setOverlay('compare-commit');
            setOverlayIndex(Math.max(0, anchor + 1 < commits.length ? anchor + 1 : 0));
            return;
        }
        if (branches.filter((b) => b.name !== currentBranch).length === 0) {
            sayInfo('No other local branches to compare with. Open a commit from History, then /compare to compare two commits.', 'warn');
            return;
        }
        setOverlay('compare-branch');
        setOverlayIndex(0);
    };

    const exportDiff = () => {
        echo('/export');
        if (subjectDiffs.length === 0) {
            sayInfo(emptyMessage(), 'warn');
            return;
        }
        try {
            const dir = path.join(process.env.HOME || os.homedir(), 'Downloads');
            fs.mkdirSync(dir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const file = path.join(dir, `diffstudy-${subjectDesc.slug.replace(/[^\w.-]+/g, '-')}-${stamp}.md`);
            fs.writeFileSync(file, new DiffFormatter().toMarkdown(subjectDiffs));
            sayInfo(`📤 Exported ${subjectLabel} (${plural(subjectDiffs.length, 'file')}) to:\n${file}`, 'success');
        } catch (error) {
            sayInfo(`Export failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
        }
    };

    const startWeb = async () => {
        echo('/web');
        try {
            if (!webUrl.current) {
                sayInfo('🌐 Starting the Web UI…');
                webUrl.current = await (svc.startWeb ?? defaultStartWeb)();
            }
            openPath(webUrl.current);
            sayInfo(`🌐 Web UI running at ${webUrl.current}`, 'success');
        } catch (error) {
            sayInfo(`Could not start the Web UI: ${error instanceof Error ? error.message : String(error)}`, 'error');
        }
    };

    const recheckConfig = async () => {
        echo('/config');
        const loaded = readConfig();
        if (loaded.error) {
            applyConfig(undefined);
            sayInfo(`${loaded.error}\nFix it with diffstudy config, then run /config here again.`, 'error');
            return;
        }
        if (applyConfig(loaded.config) && loaded.config) {
            sayInfo(`🤖 Using ${modelLabel(loaded.config)}.\nTo change it, run diffstudy config in another terminal, then /config here to re-check.`, 'success');
            return;
        }
        noticeRef.current = (svc.unavailableNotice ?? ((c) => buildUnavailableNotice(c)))(loaded.config);
        const notice = await noticeRef.current;
        sayInfo(`${formatUnavailable(notice, { surface: 'cli' })}\nRun it in another terminal, then /config here to re-check.`, 'warn');
    };

    const checkUpdates = () => {
        echo('/update');
        sayInfo('Checking for updates…');
        void (svc.checkForUpdates ?? checkForUpdates)().then((info) => {
            if (info) {
                setUpdateInfo(info);
                sayInfo(formatUpdateMessage(info));
            } else {
                sayInfo('Could not check for updates. Are you online?', 'warn');
            }
        }).catch((error) => sayInfo(`Update check failed: ${error instanceof Error ? error.message : String(error)}`, 'error'));
    };

    const routeLabel = (targetId: string) => {
        if (targetId === 'check') return CHECK_LABEL;
        const entry = getSkillEntry(targetId);
        return entry ? `${entry.icon} ${entry.label}` : targetId;
    };

    const listSkillsText = () => [
        `## What DiffStudy can make for ${subjectLabel}`,
        '',
        `- ${CHECK_LABEL} \`/check\`: code review plus the audits this diff needs, with a verdict`,
        ...SKILL_REGISTRY.map((s) => `- ${s.icon} ${s.label} \`${s.command}\`: ${s.summary}`),
        '',
        `Or just ask: ${ADVERTISED_ROUTES.map((r) => `"${r.phrase}"`).join(' · ')}`,
        ...(llm ? [] : ['', `No AI provider yet: set one up with \`diffstudy config\`, or let your AI app do it with \`diffstudy brief <name>\`.`]),
    ].join('\n');

    const guideText = () => [
        '# DiffStudy quick guide',
        '',
        '## Two goals',
        '- **Understand**: `/explain` for a plain explanation, then `/study` (Study guide), `/diagram` (Visual diagram), or `/quiz` (Quiz me).',
        '- **Check**: `/check` runs Code review plus the Security and State & workflow checks the diff calls for, with a verdict.',
        '',
        '## Ask in your own words',
        ...ADVERTISED_ROUTES.map((r) => `- "${r.phrase}" → ${routeLabel(r.target)}`),
        '- Anything else gets a plain answer about the changes.',
        '',
        '## Move around',
        '- `Tab` or `]` next view, `[` previous view: Local, Staged, History, an opened commit or branch, Chat',
        '- `j`/`k` or arrows move, `Enter` opens, `Esc` goes back, `PgUp`/`PgDn` scroll',
        '- `o` opens the latest saved result, `l` opens the library, `?` lists every key',
        '',
        '## Commands',
        SLASH_COMMANDS.map((c) => `\`${c.cmd}\``).join(' '),
        '',
        'For interactive tutorials, recorded demos and diagrams, run `/web` and click **Guide** (or press `?`). See `docs/README.md` for tutorials.',
    ].join('\n');

    const runCommand = async (command: SlashCommand) => {
        switch (command.cmd) {
            case '/local':
            case '/staged':
                setTyping(false);
                showView(command.cmd === '/local' ? 'local' : 'staged');
                void reloadWorkingTree();
                return;
            case '/history':
                setTyping(false);
                showView('history');
                return;
            case '/library':
                return openLibrary();
            case '/compare':
                return startCompare();
            case '/export':
                return exportDiff();
            case '/web':
                return startWeb();
            case '/config':
                return recheckConfig();
            case '/update':
                return checkUpdates();
            case '/skills':
                echo('/skills');
                return sayInfo(listSkillsText());
            case '/guide':
                echo('/guide');
                return sayInfo(guideText());
            case '/help':
                setTyping(false);
                setOverlay('help');
                setOverlayIndex(0);
                return;
            case '/clear':
                setEntries([]);
                setQuiz(null);
                setChatOffset(0);
                setStatus('Conversation cleared');
                return;
            case '/end':
                if (!quiz) {
                    setStatus('No quiz in progress');
                    return;
                }
                setQuiz(null);
                sayInfo('🎓 Quiz ended. Start another with /quiz.');
                return;
        }
        if (command.needsModel) await runModelCommand(command);
    };

    const handleSubmit = (value: string) => {
        const query = value.trim();
        if (!query) return;
        if (query.startsWith('/')) {
            const command = findSlashCommand(query);
            if (!command) {
                const matches = getMatchingCommands(query);
                if (matches.length > 0) {
                    setDraft(matches[Math.min(commandIndex, matches.length - 1)].cmd);
                    setCommandIndex(0);
                    return;
                }
                setDraft('');
                sayInfo(`Unknown command ${query}. Type / to see the commands.`, 'warn');
                return;
            }
            setDraft('');
            setCommandIndex(0);
            void runCommand(command);
            return;
        }
        setDraft('');
        void ask(query);
    };

    // ---- Keys ----
    const moveDiff = (id: DiffViewId, delta: number) => {
        setCursors((prev) => {
            const cursor = prev[id];
            if (cursor.open) {
                const maxScroll = Math.max(0, openRows.length - bodyHeight);
                return { ...prev, [id]: { ...cursor, scroll: Math.max(0, Math.min(maxScroll, cursor.scroll + delta)) } };
            }
            const count = diffsFor(id).length;
            return { ...prev, [id]: { ...cursor, file: Math.max(0, Math.min(count - 1, cursor.file + delta)) } };
        });
    };

    const move = (delta: number) => {
        if (view === 'local' || view === 'staged' || view === 'target') {
            moveDiff(view, delta);
        } else if (view === 'history') {
            setHistoryIndex((i) => Math.max(0, Math.min(commits.length - 1, i + delta)));
        } else {
            const tail = chatTail().length;
            const maxOffset = Math.max(0, transcriptRows.length + tail - bodyHeight);
            setChatOffset((offset) => Math.max(0, Math.min(maxOffset, offset - delta)));
        }
    };

    const overlayCount = () => {
        if (overlay === 'library') return libraryItems.length;
        if (overlay === 'compare-commit') return commits.length;
        if (overlay === 'compare-branch') return branches.filter((b) => b.name !== currentBranch).length;
        return helpRows.length;
    };

    const selectOverlay = () => {
        if (overlay === 'library') {
            const item = libraryItems[overlayIndex];
            setOverlay(null);
            if (item) {
                openPath(item.path);
                setStatus(`Opened ${item.name}`);
            }
            return;
        }
        if (overlay === 'compare-commit' && target?.kind === 'commit') {
            const picked = commits[overlayIndex];
            if (!picked) return;
            const anchorIndex = commits.findIndex((c) => c.hash.startsWith(target.commit));
            if (anchorIndex === overlayIndex) {
                setStatus('Pick a different commit to compare with.');
                return;
            }
            const pickedRef = picked.hash.slice(0, 7);
            const anchorRef = target.commit;
            const pickedIsOlder = anchorIndex === -1 || overlayIndex > anchorIndex;
            setOverlay(null);
            void openTarget({
                kind: 'commit',
                commit: pickedIsOlder ? pickedRef : anchorRef,
                compare: pickedIsOlder ? anchorRef : pickedRef,
            }, targetOrigin);
            return;
        }
        if (overlay === 'compare-branch') {
            const picked = branches.filter((b) => b.name !== currentBranch)[overlayIndex];
            setOverlay(null);
            if (picked) void openTarget({ kind: 'branch', base: picked.name, head: 'HEAD', direct: false }, view);
            return;
        }
        setOverlay(null);
    };

    useInput((input, key) => {
        if (typing) {
            if (key.escape) {
                setTyping(false);
                return;
            }
            if (commandMatches.length > 0) {
                if (key.upArrow) setCommandIndex((i) => Math.max(0, i - 1));
                else if (key.downArrow) setCommandIndex((i) => Math.min(commandMatches.length - 1, i + 1));
                else if (key.tab) {
                    setDraft(commandMatches[Math.min(commandIndex, commandMatches.length - 1)].cmd);
                    setCommandIndex(0);
                }
            }
            return;
        }

        if (pending) {
            if (key.return) confirmPending(true);
            else if (key.escape) confirmPending(false);
            return;
        }

        const up = key.upArrow || input === 'k';
        const down = key.downArrow || input === 'j';
        const page = Math.max(1, bodyHeight - 1);

        if (overlay) {
            const count = overlayCount();
            if (key.escape || (overlay === 'help' && input === '?')) setOverlay(null);
            else if (up) setOverlayIndex((i) => Math.max(0, i - 1));
            else if (down) setOverlayIndex((i) => Math.min(Math.max(0, count - 1), i + 1));
            else if (key.pageUp) setOverlayIndex((i) => Math.max(0, i - page));
            else if (key.pageDown) setOverlayIndex((i) => Math.min(Math.max(0, count - 1), i + page));
            else if (key.return) selectOverlay();
            return;
        }

        if (input === 'q') {
            exit();
            return;
        }
        if (input === '/') {
            setTyping(true);
            return;
        }
        if (input === '?') {
            setOverlay('help');
            setOverlayIndex(0);
            return;
        }
        if (input === 'o') {
            openLatest();
            return;
        }
        if (input === 'l') {
            openLibrary();
            return;
        }
        if (key.tab || input === ']' || input === '[') {
            const step = input === '[' ? -1 : 1;
            const index = views.indexOf(view);
            showView(views[(index + step + views.length) % views.length]);
            return;
        }
        if (up) return move(-1);
        if (down) return move(1);
        if (key.pageUp) return move(-page);
        if (key.pageDown) return move(page);

        if (key.return) {
            if (view === 'local' || view === 'staged' || view === 'target') {
                if (!cursors[view].open && diffsFor(view).length > 0) {
                    setCursors((prev) => ({ ...prev, [view]: { ...prev[view], open: true, scroll: 0 } }));
                }
            } else if (view === 'history') {
                const commit = commits[historyIndex];
                if (commit) void openTarget({ kind: 'commit', commit: commit.hash.slice(0, 7) }, 'history');
            } else {
                setTyping(true);
            }
            return;
        }

        if (key.escape) {
            if ((view === 'local' || view === 'staged' || view === 'target') && cursors[view].open) {
                setCursors((prev) => ({ ...prev, [view]: { ...prev[view], open: false } }));
            } else if (view === 'target' && targetOrigin) {
                showView(targetOrigin);
            } else if (view === 'chat') {
                showView(subjectView);
            }
        }
    });

    // ---- Rendering ----
    const helpRows: StyledLine[] = useMemo(() => [
        [{ text: 'Keys', bold: true, color: 'cyan' }],
        ...KEY_HELP.map(([keys, what]): StyledLine => [{ text: `  ${keys.padEnd(11)}`, color: 'yellow' }, { text: what }]),
        [{ text: '  Shortcuts are off while you type; Esc leaves the input.', dim: true }],
        [],
        [{ text: 'Commands', bold: true, color: 'cyan' }],
        ...SLASH_COMMANDS.map((c): StyledLine => [{ text: `  ${c.cmd.padEnd(16)}`, color: 'yellow' }, { text: `${c.label} · ${c.summary}` }]),
    ], []);

    const renderList = <T,>(items: T[], index: number, height: number, render: (item: T, selected: boolean) => StyledLine, boxed = false) => {
        const start = windowStart(index, items.length, height);
        return items.slice(start, start + height).map((item, i) => (
            <Row key={start + i} line={render(item, start + i === index)} width={boxed ? inputWidth : width} boxed={boxed} />
        ));
    };

    const marker = (selected: boolean): Segment => ({ text: selected ? '▸ ' : '  ', color: 'cyan', bold: true });

    const renderTitle = (title: Segment[], right?: string) => (
        <Row line={right ? [...title, { text: `  ${right}`, dim: true }] : title} width={width} />
    );

    const renderDiffView = (id: DiffViewId) => {
        const diffs = diffsFor(id);
        const cursor = cursors[id];
        const name = id === 'local' ? 'Local changes' : id === 'staged' ? 'Staged changes' : targetTitle || 'Diff';
        const sum = totals(diffs);

        if (id === 'target' && (targetLoading || targetError)) {
            return (
                <Box flexDirection="column" height={mainHeight}>
                    {renderTitle([{ text: name, bold: true, color: 'magenta' }])}
                    {targetLoading
                        ? <Text color="cyan">Loading {name.toLowerCase()}…</Text>
                        : <Rows rows={(targetError ?? '').split('\n').map((line, i) => [{ text: line, color: i === 0 ? 'redBright' : 'gray' }])} width={width} />}
                </Box>
            );
        }

        const header: Segment[] = [
            { text: name, bold: true, color: 'magenta' },
            { text: ` · ${plural(diffs.length, 'file')} · ` },
            { text: `+${sum.additions}`, color: 'greenBright' },
            { text: '/' },
            { text: `-${sum.deletions}`, color: 'redBright' },
        ];

        let body: React.ReactNode;
        let right: string | undefined;
        if (loading && id !== 'target') {
            body = <Text color="cyan">Loading…</Text>;
        } else if (diffs.length === 0) {
            body = (
                <Rows rows={[
                    [{ text: `No changes in ${name.toLowerCase()}.`, color: 'yellow' }],
                    [{ text: 'Press Tab for History to open a commit, or /compare to compare branches.', dim: true }],
                ]} width={width} />
            );
        } else if (cursor.open && diffs[cursor.file]) {
            const maxScroll = Math.max(0, openRows.length - bodyHeight);
            const scroll = Math.min(cursor.scroll, maxScroll);
            const visible = openRows.slice(scroll, scroll + bodyHeight);
            right = `file ${cursor.file + 1}/${diffs.length} · ${openRows.length <= bodyHeight ? 'all' : `${scroll + 1}-${scroll + visible.length} of ${openRows.length}`} · Esc files`;
            body = <Rows rows={visible} width={width} />;
        } else {
            right = 'Enter opens a file';
            body = renderList(diffs, cursor.file, bodyHeight, (diff, selected) => {
                const status = fileStatus(diff);
                return [
                    marker(selected),
                    { text: `[${status.tag}] `, color: status.color },
                    { text: filePath(diff), bold: selected },
                    { text: '  ' },
                    { text: `+${diff.additions}`, color: 'greenBright' },
                    { text: '/', dim: true },
                    { text: `-${diff.deletions}`, color: 'redBright' },
                ];
            });
        }

        return (
            <Box flexDirection="column" height={mainHeight}>
                {renderTitle(header, right)}
                <Box flexDirection="column" height={bodyHeight}>{body}</Box>
                {showSuggestions && id === subjectView && suggestions.slice(0, suggestionRows).map((s) => {
                    const entry = getSkillEntry(s.skillId);
                    const ready = readySkillIds.has(s.skillId);
                    return (
                        <Row key={s.skillId} line={[
                            { text: ready ? '✓ ' : '💡 ', color: ready ? 'greenBright' : 'yellow' },
                            { text: `${s.reason} `, dim: true },
                            { text: `→ ${entry?.command ?? s.skillId}`, color: 'cyan' },
                            { text: ready ? ` (${s.label.toLowerCase()} ready)` : ` (${s.label.toLowerCase()})`, dim: true },
                        ]} width={width} />
                    );
                })}
            </Box>
        );
    };

    const renderHistory = () => (
        <Box flexDirection="column" height={mainHeight}>
            {renderTitle([{ text: 'History', bold: true, color: 'magenta' }, { text: ` · ${plural(commits.length, 'commit')}` }], 'Enter opens a commit')}
            <Box flexDirection="column" height={mainHeight - 1}>
                {commits.length === 0
                    ? <Text color="yellow">{loading ? 'Loading…' : 'No commits yet.'}</Text>
                    : renderList(commits, historyIndex, mainHeight - 1, (commit, selected) => [
                        marker(selected),
                        { text: commit.hash.slice(0, 7), color: 'yellow' },
                        { text: ` ${firstLine(commit.message)}`, bold: selected },
                        { text: `  ${commit.author} · ${new Date(commit.date).toLocaleDateString()}`, dim: true },
                    ])}
            </Box>
        </Box>
    );

    const renderChat = () => {
        const all = [...transcriptRows, ...chatTail()];
        const height = mainHeight - 1;
        const maxOffset = Math.max(0, all.length - height);
        const offset = Math.min(chatOffset, maxOffset);
        const start = Math.max(0, all.length - height - offset);
        const visible = all.slice(start, start + height);
        const right = all.length > height ? `${start > 0 ? `↑ ${start} more` : 'top'}${offset > 0 ? ` · ↓ ${offset} more` : ''}` : undefined;
        return (
            <Box flexDirection="column" height={mainHeight}>
                {renderTitle([{ text: 'Chat', bold: true, color: 'magenta' }, { text: ` · about ${subjectLabel}`, dim: true }], right)}
                <Box flexDirection="column" height={height}>
                    {all.length === 0
                        ? <Rows rows={[
                            [{ text: `Ask about ${subjectLabel} in your own words, or type / for commands.`, dim: true }],
                            [{ text: `Try: ${ADVERTISED_ROUTES.slice(0, 4).map((r) => `"${r.phrase}"`).join(' · ')}`, dim: true }],
                        ]} width={width} />
                        : <Rows rows={visible} width={width} />}
                </Box>
            </Box>
        );
    };

    const renderOverlay = () => {
        const height = mainHeight - 1;
        if (overlay === 'help') {
            const start = Math.min(overlayIndex, Math.max(0, helpRows.length - height));
            return (
                <Box flexDirection="column" height={mainHeight}>
                    {renderTitle([{ text: 'Keyboard help', bold: true, color: 'magenta' }], 'Esc closes')}
                    <Box flexDirection="column" height={height}><Rows rows={helpRows.slice(start, start + height)} width={width} /></Box>
                </Box>
            );
        }
        if (overlay === 'library') {
            return (
                <Box flexDirection="column" height={mainHeight}>
                    {renderTitle([{ text: 'Library', bold: true, color: 'magenta' }, { text: ` · ${plural(libraryItems.length, 'saved result')}` }], 'Enter opens · Esc closes')}
                    <Box flexDirection="column" height={height}>
                        {libraryItems.length === 0
                            ? <Text color="yellow">Nothing saved yet. Results from /study, /diagram and /check are saved here.</Text>
                            : renderList(libraryItems, overlayIndex, height, (item, selected) => [
                                marker(selected),
                                { text: formatLocalDateTime(item.modifiedAt), dim: true },
                                { text: `  ${item.label}`, color: 'cyan', bold: selected },
                                { text: `  ${[item.project, item.scope].filter(Boolean).join(' · ') || item.name}` },
                            ])}
                    </Box>
                </Box>
            );
        }
        if (overlay === 'compare-commit' && target?.kind === 'commit') {
            return (
                <Box flexDirection="column" height={mainHeight}>
                    {renderTitle([{ text: `Compare ${target.commit} with…`, bold: true, color: 'magenta' }], 'the older commit is the base · Enter picks · Esc closes')}
                    <Box flexDirection="column" height={height}>
                        {renderList(commits, overlayIndex, height, (commit, selected) => [
                            marker(selected),
                            { text: commit.hash.slice(0, 7), color: 'yellow' },
                            { text: ` ${firstLine(commit.message)}`, bold: selected },
                            { text: commit.hash.startsWith(target.commit) ? '  (this commit)' : `  ${new Date(commit.date).toLocaleDateString()}`, dim: true },
                        ])}
                    </Box>
                </Box>
            );
        }
        const others = branches.filter((b) => b.name !== currentBranch);
        return (
            <Box flexDirection="column" height={mainHeight}>
                {renderTitle([{ text: `Compare ${currentBranch || 'HEAD'} with…`, bold: true, color: 'magenta' }], 'shows what this branch adds · Enter picks · Esc closes')}
                <Box flexDirection="column" height={height}>
                    {renderList(others, overlayIndex, height, (branch, selected) => [
                        marker(selected),
                        { text: branch.name, color: 'yellow', bold: selected },
                        { text: `  ${branch.commit.slice(0, 7)}`, dim: true },
                    ])}
                </Box>
            </Box>
        );
    };

    const renderMain = () => {
        if (fatal) {
            return (
                <Box flexDirection="column" height={mainHeight}>
                    <Rows rows={fatal.split('\n').map((line, i) => [{ text: line, color: i === 0 ? 'redBright' : 'gray' }])} width={width} />
                </Box>
            );
        }
        if (overlay) return renderOverlay();
        if (view === 'history') return renderHistory();
        if (view === 'chat') return renderChat();
        return renderDiffView(view);
    };

    const tabLabel = (id: ViewId): string => {
        if (id === 'local') return `Local ${localDiffs.length}`;
        if (id === 'staged') return `Staged ${stagedDiffs.length}`;
        if (id === 'history') return 'History';
        if (id === 'target') return target ? describeTarget(target).scope : 'Diff';
        return entries.length > 0 ? `Chat ${entries.filter((e) => e.role === 'user').length}` : 'Chat';
    };

    const aiLabel = !configChecked ? '…' : llm && config ? `🤖 ${modelLabel(config)}` : 'No AI · /config';

    const footer = (): { text: string; color?: string } => {
        if (typing) {
            return { text: commandMatches.length > 0 ? 'Enter run · Tab complete · ↑↓ choose · Esc leave input' : 'Enter send · Esc leave input', color: 'cyan' };
        }
        if (pending) return { text: 'Enter run · Esc plain answer', color: 'yellow' };
        if (status) return { text: status, color: 'greenBright' };
        if (busy && view !== 'chat') {
            const frame = SPINNER[Math.floor(Date.now() / 100) % SPINNER.length];
            return { text: `${frame} ${busy.label} · ${Math.floor((Date.now() - busy.startedAt) / 1000)}s · Tab to Chat`, color: 'cyan' };
        }
        if (overlay) return { text: 'j/k move · Enter select · Esc close' };
        return { text: '/ ask · j/k move · Enter open · Esc back · Tab view · o open result · l library · ? keys · q quit' };
    };

    const placeholder = quiz
        ? 'Answer the quiz question, or /end to stop'
        : typing
            ? `Ask about ${subjectLabel} (${plural(subjectDiffs.length, 'file')}), or type / for commands`
            : `Press / to ask about ${subjectLabel} (${plural(subjectDiffs.length, 'file')})`;

    const renderCommands = () => {
        if (!typing || !draft.startsWith('/')) return null;
        if (commandMatches.length === 0) {
            return <Text color="yellow">No command matches. /help lists them all.</Text>;
        }
        const index = Math.min(commandIndex, commandMatches.length - 1);
        return (
            <Box flexDirection="column">
                <Text dimColor>{`Commands · ${commandMatches.length === SLASH_COMMANDS.length ? 'all' : `${commandMatches.length} of ${SLASH_COMMANDS.length}`}`}</Text>
                {renderList(commandMatches, index, MAX_COMMAND_ROWS, (c, selected) => [
                    marker(selected),
                    { text: c.cmd.padEnd(16), color: selected ? 'greenBright' : 'cyan', bold: true },
                    { text: c.label, bold: selected },
                    { text: ` · ${c.summary}`, dim: true },
                    ...(c.needsModel && !llm ? [{ text: ' · needs AI', color: 'yellow' }] : []),
                ], true)}
            </Box>
        );
    };

    const foot = footer();
    const headerLine: StyledLine = [
        { text: '🔍 DiffStudy', color: 'magenta', bold: true },
        { text: ' · ', dim: true },
        { text: projectName, bold: true },
        ...(currentBranch ? [{ text: ' · ', dim: true }, { text: `⎇ ${currentBranch}`, color: 'cyan' }] : []),
        { text: ' · ', dim: true },
        { text: aiLabel, color: llm ? 'greenBright' : 'yellow' },
        ...(updateInfo?.updateAvailable ? [{ text: ' · ', dim: true }, { text: `🆕 v${updateInfo.latestVersion} · /update`, color: 'yellow' }] : []),
    ];
    const tabsLine: StyledLine = views.flatMap((id, i): StyledLine => [
        ...(i > 0 ? [{ text: ' │ ', dim: true }] : []),
        { text: ` ${tabLabel(id)} `, color: id === view ? 'cyan' : 'gray', bold: id === view, inverse: id === view },
    ]);

    return (
        <Box flexDirection="column" width={size.columns}>
            <Row line={headerLine} width={width} />
            <Row line={tabsLine} width={width} />
            {renderMain()}
            <Box flexDirection="column" borderStyle="round" borderColor={typing ? 'cyan' : 'gray'} paddingX={1}>
                <Box>
                    <Text color={typing ? 'cyan' : 'gray'}>{busy ? `${SPINNER[Math.floor(Date.now() / 100) % SPINNER.length]} ` : typing ? '❯ ' : '/ '}</Text>
                    <TextInput
                        value={draft}
                        onChange={(value) => {
                            setDraft(value);
                            setCommandIndex(0);
                        }}
                        onSubmit={handleSubmit}
                        focus={typing}
                        showCursor={typing}
                        placeholder={fitLine([{ text: placeholder }], inputWidth - 2).map((seg) => seg.text).join('')}
                    />
                </Box>
                {renderCommands()}
            </Box>
            <Row line={[{ text: foot.text, color: foot.color, dim: !foot.color }]} width={width} />
        </Box>
    );
};

export default UnifiedDashboard;
