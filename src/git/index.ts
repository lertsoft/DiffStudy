export {
    GitExtractor,
    type DiffOptions,
    type CommitInfo,
    type BranchInfo,
    type BranchKind,
    type BranchDiffMode,
    type BranchEntry,
    type EnsureBranchResult,
    type SwitchBranchOptions,
    type SwitchBranchResult,
} from './extractor';
export { DiffParser, type ParsedDiff, type ParsedHunk, type ParsedLine, type DiffStats } from './parser';
export { DiffFormatter, type OutputFormat, type FormatterOptions } from './formatter';
export {
    resolveRepoDir,
    resolveAllowedRepoDir,
    listAllowedFolders,
    findGitRoot,
    assertGitRepository,
    getGitExtractor,
    clearGitExtractorCache,
    gitExtractorCacheSize,
    MAX_CACHED_EXTRACTORS,
} from './repo';
export {
    parseTarget,
    describeTarget,
    resolveTargetRefs,
    targetToCliArgs,
    targetToArgs,
    formatCliCommand,
    expandHome,
    emptyDiffError,
    toUserError,
    getTargetDiffs,
    DiffStudyError,
    type DiffTarget,
    type TargetInput,
    type TargetDescription,
    type Surface,
    type DiffStudyErrorCode,
} from './target';
export {
    DIFF_BUDGETS,
    fitDiffsToBudget,
    formatOmittedSection,
    fileTier,
    isNeverInlined,
    renderedLineCount,
    type FittedDiffs,
    type OmittedFile,
    type OmitReason,
} from './budget';
