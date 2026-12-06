export {
    BUILTIN_SKILL_IDS,
    findSkillsDir,
    parseSkillFrontmatter,
    listSkills,
    loadSkill,
    loadSkillReference,
    type BuiltinSkillId,
    type SkillMetadata,
    type SkillDefinition,
} from './loader';

export {
    extractHtmlDocument,
    slugify,
    formatLocalDate,
    formatLocalDateTime,
    artifactKindFor,
    buildArtifactFilename,
    buildArtifactLabel,
    uniqueArtifactPath,
    reserveArtifactPath,
    getDefaultArtifactDir,
    saveSkillArtifact,
    writeArtifactMetadata,
    readArtifactMetadata,
    isLibraryFile,
    listArtifacts,
    resolveArtifact,
    readArtifact,
    normalizeArtifactKind,
    type SaveSkillArtifactOptions,
    type ArtifactEntry,
    type ArtifactMetadata,
    type ListArtifactsOptions,
} from './artifacts';

export {
    SKILL_REGISTRY,
    getSkillEntry,
    resolveSkill,
    requireSkill,
    unknownSkillError,
    describeSkillNames,
    findSkillByCommand,
    listSkillCommands,
    getFollowUpSkills,
    describeSkillEntry,
    type SkillEntry,
    type SkillGoal,
    type SkillOutput,
    type SkillCost,
    type SkillBackgroundPolicy,
} from './registry';

export { routeSkill, routeQuestion, ADVERTISED_ROUTES, type SkillRoute, type QuestionRoute } from './router';

export {
    AUTO_RUN_MAX_CHANGED_LINES,
    countChangedLines,
    detectDiffSignals,
    getSkillsBackgroundMode,
    parseSkillsBackgroundMode,
    suggestSkills,
    type DiffSignal,
    type DiffSignalKind,
    type SkillSuggestion,
    type SkillsBackgroundMode,
} from './signals';

export {
    hashDiffs,
    buildSkillCacheKey,
    SkillResultCache,
    type SkillCacheKeyParts,
} from './cache';
