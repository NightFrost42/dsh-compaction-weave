// Canonical single source of truth for compaction configuration bounds, enums,
// and declarative hot-setting descriptors shared across config.js & summary-config.js.
// Pure leaf module: zero internal imports.

export const MIN_THRESHOLD_RATIO = 0.5;
export const MAX_THRESHOLD_RATIO = 0.95;
export const MIN_REDUCTION_RATIO = 0.05;
export const MAX_REDUCTION_RATIO = 0.9;
export const MAX_TOKENS_LIMIT = 1_000_000;
export const MIN_STAGE1_MAX_CACHE_REWRITE_RATIO = 0.25;
export const MAX_STAGE1_MAX_CACHE_REWRITE_RATIO = 20;
export const MIN_STAGE1_MIN_SUFFIX_REWRITE_TOKENS = 0;
export const MAX_STAGE1_MIN_SUFFIX_REWRITE_TOKENS = MAX_TOKENS_LIMIT;
export const MIN_STAGE1_MIN_REDUCTION_RATIO = 0.05;
export const MAX_STAGE1_MIN_REDUCTION_RATIO = 0.8;
export const MIN_CACHE_MIN_PRESERVED_PREFIX_TOKENS = 0;
export const MAX_CACHE_MIN_PRESERVED_PREFIX_TOKENS = MAX_TOKENS_LIMIT;
export const MAX_ADVANCED_OVERRIDES_BYTES = 16384;
export const LARGE_WINDOW_THRESHOLD_TOKENS = 512000;
export const DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS = 600000;
export const MIN_LARGE_WINDOW_SOFT_CAP_TOKENS = 65536;
export const MAX_LARGE_WINDOW_SOFT_CAP_TOKENS = 4_000_000;

export const MAX_IDLE_COMPACTION_MINUTES = 30 * 24 * 60;
export const MIN_SUMMARY_CONCURRENCY = 1;
export const MAX_SUMMARY_CONCURRENCY = 6;
export const MIN_SUMMARY_CJK_TOKENS_PER_CHAR = 0.5;
export const MAX_SUMMARY_CJK_TOKENS_PER_CHAR = 1.5;

export const MAX_EXTRA_REFERENCE_SOURCE_KINDS = 64;
export const MAX_EXTRA_REFERENCE_PREFIXES = 64;
export const MIN_EXTRA_REFERENCE_PREFIX_LENGTH = 2;
export const MAX_EXTRA_REFERENCE_PREFIX_LENGTH = 200;

export const MIN_POST_COMPACT_REINJECT_MAX_FILES = 1;
export const MAX_POST_COMPACT_REINJECT_MAX_FILES = 20;
export const MIN_POST_COMPACT_REINJECT_MAX_BYTES = 1024;
export const MAX_POST_COMPACT_REINJECT_MAX_BYTES = 262144;
export const MIN_POST_COMPACT_REINJECT_MAX_FILE_BYTES = 512;
export const MAX_POST_COMPACT_REINJECT_MAX_FILE_BYTES = 65536;
export const MAX_REINJECT_EXCLUDE_GLOBS = 64;
export const MAX_REINJECT_EXCLUDE_GLOB_CHARS = 256;
export const MAX_REINJECT_WORKSPACE_OVERRIDES = 64;
export const MAX_REINJECT_WORKSPACE_OVERRIDE_KEY_CHARS = 512;

export const MIN_PERSISTED_OUTPUT_THRESHOLD_CHARS = 2048;
export const MAX_PERSISTED_OUTPUT_THRESHOLD_CHARS = 1048576;
export const MIN_PERSISTED_OUTPUT_HEAD_CHARS = 0;
export const MAX_PERSISTED_OUTPUT_HEAD_CHARS = 8192;
export const MIN_PERSISTED_OUTPUT_TAIL_CHARS = 0;
export const MAX_PERSISTED_OUTPUT_TAIL_CHARS = 8192;

export const MIN_MICROCOMPACT_KEEP_RECENT_TOOLS = 0;
export const MAX_MICROCOMPACT_KEEP_RECENT_TOOLS = 50;
export const MIN_MICROCOMPACT_THRESHOLD_CHARS = 500;
export const MAX_MICROCOMPACT_THRESHOLD_CHARS = 262144;
export const MIN_MICROCOMPACT_HEAD_CHARS = 0;
export const MAX_MICROCOMPACT_HEAD_CHARS = 4096;
export const MIN_MICROCOMPACT_TAIL_CHARS = 0;
export const MAX_MICROCOMPACT_TAIL_CHARS = 4096;
export const MIN_MICROCOMPACT_REPEATED_READ_MIN_CHARS = 500;
export const MAX_MICROCOMPACT_REPEATED_READ_MIN_CHARS = 262144;

export const MIN_SESSION_MEMORY_MIN_TOKENS = 4096;
export const MAX_SESSION_MEMORY_MIN_TOKENS = 1000000;
export const MIN_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS = 2048;
export const MAX_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS = 500000;
export const MIN_SESSION_MEMORY_UPDATE_INTERVAL_TURNS = 1;
export const MAX_SESSION_MEMORY_UPDATE_INTERVAL_TURNS = 100;
export const MIN_SESSION_MEMORY_COOLDOWN_MS = 0;
export const MAX_SESSION_MEMORY_COOLDOWN_MS = 3600000;
export const MIN_SESSION_MEMORY_MAX_BYTES = 2048;
export const MAX_SESSION_MEMORY_MAX_BYTES = 65536;
export const MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION = 1;
export const MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION = 100;

export const MIN_WINDOW_FALLBACK = 4096;
export const MAX_WINDOW_FALLBACK = 10_000_000;
export const MIN_WINDOW_PROVIDER_MAP_TOKENS = 4096;
export const MAX_WINDOW_PROVIDER_MAP_TOKENS = 10_000_000;
export const MAX_WINDOW_PROVIDER_MAP_ENTRIES = 128;
export const MAX_WINDOW_PROVIDER_MAP_KEY_CHARS = 160;

export const MIN_CONTEXT_COLLAPSE_MIN_TOKENS = 8192;
export const MAX_CONTEXT_COLLAPSE_MIN_TOKENS = 1000000;
export const MIN_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS = 4096;
export const MAX_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS = 500000;
export const MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS = 1024;
export const MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS = 200000;
export const MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS = 1;
export const MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS = 20;

export const MIN_SNIP_KEEP_RECENT_TURNS = 1;
export const MAX_SNIP_KEEP_RECENT_TURNS = 50;
export const MIN_SNIP_KEEP_RECENT_TOKENS = 512;
export const MAX_SNIP_KEEP_RECENT_TOKENS = 262144;
export const MIN_SNIP_MIN_SAVINGS_TOKENS = 0;
export const MAX_SNIP_MIN_SAVINGS_TOKENS = 131072;
export const MIN_SNIP_MAX_SPANS_PER_RESCUE = 1;
export const MAX_SNIP_MAX_SPANS_PER_RESCUE = 20;

export const DEFAULT_ARCHIVE_WARN_BYTES = 512 * 1024 * 1024;
export const MAX_ARCHIVE_WARN_BYTES = 100 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES = 16 * 1024 * 1024;
export const MIN_MAX_SEARCH_CACHE_SESSION_BYTES = 1024 * 1024;
export const MAX_MAX_SEARCH_CACHE_SESSION_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_VISIBLE_ATTACHMENT_BYTES = 16 * 1024 * 1024;
export const MAX_VISIBLE_ATTACHMENT_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_MAX_VISIBLE_IMAGES = 24;
export const MAX_VISIBLE_IMAGES = 500;

export const LANGUAGE_OPTIONS = Object.freeze(['auto', 'zh', 'en']);
export const REASONING_EFFORT_LADDER = Object.freeze([
  'max',
  'xhigh',
  'high',
  'medium',
  'low',
  'minimal',
  'none',
]);
export const SUMMARY_REASONING_EFFORTS = Object.freeze([
  'auto',
  'low',
  'none',
  'inherit',
  'minimal',
  'medium',
  'high',
  'xhigh',
  'max',
]);
export const PRESSURE_BREAKER_ACTIONS = Object.freeze(['confirm', 'degrade', 'block']);
export const AUDIT_EXHAUSTION_POLICIES = Object.freeze(['fallback', 'block']);
export const AUDIT_COVERAGE_SCOPES = Object.freeze(['recent', 'span-new', 'all']);
export const SESSION_MEMORY_MODES = Object.freeze(['off', 'jit', 'continuous']);

/**
 * Resolve the single effective session-memory mode (`'off' | 'jit' | 'continuous'`),
 * giving explicit `sessionMemoryMode` priority over legacy `sessionMemoryEnabled`.
 *
 * @param {any} source
 * @returns {'off' | 'jit' | 'continuous'}
 */
export function resolveSessionMemoryMode(source) {
  if (source && typeof source === 'object') {
    if (SESSION_MEMORY_MODES.includes(source.sessionMemoryMode)) {
      return source.sessionMemoryMode;
    }
    if (source.sessionMemoryEnabled === true) return 'continuous';
    if (source.sessionMemoryEnabled === false) return 'off';
  }
  return 'jit';
}

export const SUMMARY_RETRY_SETTINGS = Object.freeze({
  summaryRetryCount: Object.freeze({ min: 0, max: 4 }),
  summaryRetryDelayMs: Object.freeze({ min: 0, max: 30000 }),
  summaryTimeoutMs: Object.freeze({ min: 5000, max: 3600000 }),
});

export const UI_MANAGED_SETTINGS_KEYS = Object.freeze([
  'summarizationProvider', 'summarizationModel', 'maxTokens', ...Object.keys(SUMMARY_RETRY_SETTINGS),
  'summaryConcurrency', 'summaryReasoningEffort', 'summaryCjkTokensPerChar',
  'thresholdRatio', 'minimumReductionRatio', 'idleCompactionMinutes', 'idleNonHumanWakeupEnabled',
  'largeWindowSoftCapTokens', 'cachePreservePrefix', 'auditCoverageScope', 'pressureBreakerAction',
  'postCompactReinjectEnabled', 'postCompactReinjectExcludeGlobs', 'postCompactReinjectWorkspaceOverrides',
  'observationMaskingEnabled', 'persistedOutputEnabled', 'microcompactEnabled', 'sessionMemoryMode',
  'sessionMemoryEnabled', 'sessionMemoryMaxCallsPerSession', 'contextCollapseEnabled', 'snipEnabled',
  'archiveWarnBytes', 'maxVisibleAttachmentBytes', 'maxVisibleImages', 'windowFallback',
  'windowProviderMap', 'allowWindowMapAboveAdapter', 'modelPolicies',
]);
export const SECURITY_FORBIDDEN_OVERRIDE_KEYS = Object.freeze(['hooks', 'archiveDir', 'strictHostFingerprints']);

function integer(group, key, defaultValue, min, max) {
  return { group, key, type: 'integer', defaultValue, min, max, nullable: defaultValue === null };
}

export const CACHE_TUNING_SPECS = Object.freeze([
  { group: 'cache', key: 'stage1MaxCacheRewriteRatio', type: 'number', defaultValue: 2,
    min: MIN_STAGE1_MAX_CACHE_REWRITE_RATIO, max: MAX_STAGE1_MAX_CACHE_REWRITE_RATIO },
  integer('cache', 'stage1MinSuffixRewriteTokens', null, MIN_STAGE1_MIN_SUFFIX_REWRITE_TOKENS, MAX_STAGE1_MIN_SUFFIX_REWRITE_TOKENS),
  { group: 'cache', key: 'stage1MinReductionRatio', type: 'number', defaultValue: null, nullable: true,
    min: MIN_STAGE1_MIN_REDUCTION_RATIO, max: MAX_STAGE1_MIN_REDUCTION_RATIO },
  integer('cache', 'cacheMinPreservedPrefixTokens', null, MIN_CACHE_MIN_PRESERVED_PREFIX_TOKENS, MAX_CACHE_MIN_PRESERVED_PREFIX_TOKENS),
].map(Object.freeze));

// Ordered for the Settings reference. The JSON layer rejects values that the
// legacy engine row would silently round, clamp or coerce.
export const ADVANCED_OVERRIDE_SPECS = Object.freeze([
  { group: 'retention', key: 'retainRatio', type: 'number', defaultValue: 0.16, min: 0.01, max: 1 },
  integer('retention', 'retainTokens', null, 0),
  { group: 'retention', key: 'manualRetainRatio', type: 'number', defaultValue: null, nullable: true, min: 0, max: 0.99 },
  integer('retention', 'manualRetainTokens', null, 0),
  integer('retention', 'preserveRecentMessages', 4, 1, 100000),
  integer('retention', 'preserveRecentUserTokens', 960, 1),

  integer('cache', 'cacheMaxCheckpoints', 4, 1, 8),
  integer('cache', 'cacheMinSavingsTokens', 4096, 1024),
  ...CACHE_TUNING_SPECS,
  integer('cache', 'minGrowthTokens', 0, 0),

  integer('window-budget', 'headroomTokens', 33000, 0),
  integer('window-budget', 'windowClampMin', 65536, 1024),
  integer('window-budget', 'maxOverflowRetries', 1, 0, 8),
  { group: 'window-budget', key: 'summaryInputRatio', type: 'number', defaultValue: 0.85, min: 0.05, max: 1 },
  integer('window-budget', 'summaryInputMaxBytes', 2097152, 4096, 16777216),

  integer('idle', 'idleCompactionMinTokens', 0, 0),
  integer('idle', 'idleRetainTokens', 0, 0),
  { group: 'idle', key: 'idleFullSummaryEnabled', type: 'boolean', defaultValue: true },

  integer('observation-mask', 'observationMaskThresholdChars', 4000, 128),
  integer('observation-mask', 'observationMaskHeadChars', 300, 0, 4096),
  integer('observation-mask', 'observationMaskTailChars', 300, 0, 4096),

  integer('microcompact', 'microcompactKeepRecentTools', 4, MIN_MICROCOMPACT_KEEP_RECENT_TOOLS, MAX_MICROCOMPACT_KEEP_RECENT_TOOLS),
  integer('microcompact', 'microcompactThresholdChars', 2000, MIN_MICROCOMPACT_THRESHOLD_CHARS, MAX_MICROCOMPACT_THRESHOLD_CHARS),
  integer('microcompact', 'microcompactHeadChars', 200, MIN_MICROCOMPACT_HEAD_CHARS, MAX_MICROCOMPACT_HEAD_CHARS),
  integer('microcompact', 'microcompactTailChars', 200, MIN_MICROCOMPACT_TAIL_CHARS, MAX_MICROCOMPACT_TAIL_CHARS),
  integer('microcompact', 'microcompactRepeatedReadMinChars', 2000, MIN_MICROCOMPACT_REPEATED_READ_MIN_CHARS, MAX_MICROCOMPACT_REPEATED_READ_MIN_CHARS),

  integer('persisted-output', 'persistedOutputThresholdChars', 32768, MIN_PERSISTED_OUTPUT_THRESHOLD_CHARS, MAX_PERSISTED_OUTPUT_THRESHOLD_CHARS),
  integer('persisted-output', 'persistedOutputHeadChars', 1200, MIN_PERSISTED_OUTPUT_HEAD_CHARS, MAX_PERSISTED_OUTPUT_HEAD_CHARS),
  integer('persisted-output', 'persistedOutputTailChars', 1200, MIN_PERSISTED_OUTPUT_TAIL_CHARS, MAX_PERSISTED_OUTPUT_TAIL_CHARS),

  integer('snip', 'snipKeepRecentTurns', 2, MIN_SNIP_KEEP_RECENT_TURNS, MAX_SNIP_KEEP_RECENT_TURNS),
  integer('snip', 'snipKeepRecentTokens', 8192, MIN_SNIP_KEEP_RECENT_TOKENS, MAX_SNIP_KEEP_RECENT_TOKENS),
  integer('snip', 'snipMinSavingsTokens', 1024, MIN_SNIP_MIN_SAVINGS_TOKENS, MAX_SNIP_MIN_SAVINGS_TOKENS),
  integer('snip', 'snipMaxSpansPerRescue', 4, MIN_SNIP_MAX_SPANS_PER_RESCUE, MAX_SNIP_MAX_SPANS_PER_RESCUE),

  integer('context-collapse', 'contextCollapseMinTokens', 49152, MIN_CONTEXT_COLLAPSE_MIN_TOKENS, MAX_CONTEXT_COLLAPSE_MIN_TOKENS),
  integer('context-collapse', 'contextCollapseMaxSpanTokens', 32768, MIN_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS, MAX_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS),
  integer('context-collapse', 'contextCollapseKeepRecentTokens', 8192, MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS, MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS),
  integer('context-collapse', 'contextCollapseKeepRecentTurns', 2, MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS, MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS),

  { group: 'proactive-memory', key: 'proactiveEnabled', type: 'boolean', defaultValue: true },
  integer('proactive-memory', 'proactiveMinTokens', 8192, 1024),
  integer('proactive-memory', 'proactiveMinGrowthTokens', 4096, 512),
  integer('proactive-memory', 'sessionMemoryMinTokens', 24576, MIN_SESSION_MEMORY_MIN_TOKENS, MAX_SESSION_MEMORY_MIN_TOKENS),
  integer('proactive-memory', 'sessionMemoryUpdateIntervalTokens', 16384, MIN_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS, MAX_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS),
  integer('proactive-memory', 'sessionMemoryUpdateIntervalTurns', 4, MIN_SESSION_MEMORY_UPDATE_INTERVAL_TURNS, MAX_SESSION_MEMORY_UPDATE_INTERVAL_TURNS),
  integer('proactive-memory', 'sessionMemoryCooldownMs', 60000, MIN_SESSION_MEMORY_COOLDOWN_MS, MAX_SESSION_MEMORY_COOLDOWN_MS),
  integer('proactive-memory', 'sessionMemoryMaxBytes', 12288, MIN_SESSION_MEMORY_MAX_BYTES, MAX_SESSION_MEMORY_MAX_BYTES),

  integer('reinject', 'postCompactReinjectMaxFiles', 5, MIN_POST_COMPACT_REINJECT_MAX_FILES, MAX_POST_COMPACT_REINJECT_MAX_FILES),
  integer('reinject', 'postCompactReinjectMaxBytes', 24576, MIN_POST_COMPACT_REINJECT_MAX_BYTES, MAX_POST_COMPACT_REINJECT_MAX_BYTES),
  integer('reinject', 'postCompactReinjectMaxFileBytes', 6144, MIN_POST_COMPACT_REINJECT_MAX_FILE_BYTES, MAX_POST_COMPACT_REINJECT_MAX_FILE_BYTES),

  integer('continuation-misc', 'continuationMaxBytes', 98304, 4096, 262144),
  integer('continuation-misc', 'continuationMemoryBytes', 12288, 2048, 24576),
  integer('continuation-misc', 'continuationMaxExtraCalls', 4, 0, 32),
  integer('continuation-misc', 'failureThreshold', 3, 1, 20),
  integer('continuation-misc', 'maxSummaryChunks', 32, 1, 128),
  { group: 'continuation-misc', key: 'language', type: 'enum', defaultValue: 'auto', values: LANGUAGE_OPTIONS },
  { group: 'continuation-misc', key: 'debug', type: 'boolean', defaultValue: false },
].map(Object.freeze));

for (const key of SECURITY_FORBIDDEN_OVERRIDE_KEYS) {
  if (UI_MANAGED_SETTINGS_KEYS.includes(key)) throw new Error(`Forbidden UI setting: ${key}`);
}

const overrideSpecs = new Map();
for (const spec of ADVANCED_OVERRIDE_SPECS) {
  const { key } = spec;
  if (overrideSpecs.has(key) || UI_MANAGED_SETTINGS_KEYS.includes(key) || SECURITY_FORBIDDEN_OVERRIDE_KEYS.includes(key)) {
    throw new Error(`Duplicate or reserved advanced override key: ${key}`);
  }
  overrideSpecs.set(key, spec);
}

export function getAdvancedOverrideSpec(key) {
  return overrideSpecs.get(key);
}

export function overrideValueError(spec, value) {
  if (value === null && spec.nullable) return null;
  if (spec.type === 'boolean') return typeof value === 'boolean' ? null : 'ADVANCED_INVALID_TYPE';
  if (spec.type === 'enum') {
    if (typeof value !== 'string') return 'ADVANCED_INVALID_TYPE';
    return spec.values.includes(value) ? null : 'ADVANCED_OUT_OF_RANGE';
  }
  if (!Number.isFinite(value) || (spec.type === 'integer' && !Number.isInteger(value))) return 'ADVANCED_INVALID_TYPE';
  if (value < spec.min) return 'ADVANCED_OUT_OF_RANGE';
  return spec.max !== undefined && value > spec.max ? 'ADVANCED_OUT_OF_RANGE' : null;
}

export const HOT_BOOLEAN_TOGGLE_SPECS = Object.freeze([
  Object.freeze({
    key: 'idleNonHumanWakeupEnabled',
    defaultValue: false,
    errorCode: 'INVALID_IDLE_NON_HUMAN_WAKEUP_ENABLED',
    errorMessage: 'compaction-weave: idleNonHumanWakeupEnabled must be a boolean',
  }),
  Object.freeze({
    key: 'observationMaskingEnabled',
    defaultValue: true,
    errorCode: 'INVALID_OBSERVATION_MASKING_ENABLED',
    errorMessage: 'compaction-weave: observationMaskingEnabled must be a boolean',
  }),
  Object.freeze({
    key: 'postCompactReinjectEnabled',
    defaultValue: true,
    errorCode: 'INVALID_POST_COMPACT_REINJECT_ENABLED',
    errorMessage: 'compaction-weave: postCompactReinjectEnabled must be a boolean',
  }),
  Object.freeze({
    key: 'persistedOutputEnabled',
    defaultValue: true,
    errorCode: 'INVALID_PERSISTED_OUTPUT_ENABLED',
    errorMessage: 'compaction-weave: persistedOutputEnabled must be a boolean',
  }),
  Object.freeze({
    key: 'microcompactEnabled',
    defaultValue: true,
    errorCode: 'INVALID_MICROCOMPACT_ENABLED',
    errorMessage: 'compaction-weave: microcompactEnabled must be a boolean',
  }),
  Object.freeze({
    key: 'snipEnabled',
    defaultValue: true,
    errorCode: 'INVALID_SNIP_ENABLED',
    errorMessage: 'compaction-weave: snipEnabled must be a boolean',
  }),
  Object.freeze({
    key: 'sessionMemoryEnabled',
    defaultValue: true,
    errorCode: 'INVALID_SESSION_MEMORY_ENABLED',
    errorMessage: 'compaction-weave: sessionMemoryEnabled must be a boolean',
  }),
  Object.freeze({
    key: 'contextCollapseEnabled',
    defaultValue: false,
    errorCode: 'INVALID_CONTEXT_COLLAPSE_ENABLED',
    errorMessage: 'compaction-weave: contextCollapseEnabled must be a boolean',
  }),
]);

export const STANDALONE_BOOLEAN_SPECS = Object.freeze([
  Object.freeze({
    key: 'auditBlockOnLoss',
    defaultValue: true,
    errorCode: 'INVALID_AUDIT_BLOCK_ON_LOSS',
    errorMessage: 'auditBlockOnLoss must be a boolean',
  }),
  Object.freeze({
    key: 'auditProvenanceBlock',
    defaultValue: true,
    errorCode: 'INVALID_AUDIT_PROVENANCE_BLOCK',
    errorMessage: 'auditProvenanceBlock must be a boolean',
  }),
  Object.freeze({
    key: 'cachePreservePrefix',
    defaultValue: true,
    errorCode: 'INVALID_CACHE_PRESERVE_PREFIX',
    errorMessage: 'cachePreservePrefix must be a boolean',
  }),
  Object.freeze({
    key: 'slowCompactionNudgeDismissed',
    defaultValue: false,
    errorCode: 'INVALID_SLOW_COMPACTION_NUDGE_DISMISSED',
    errorMessage: 'slowCompactionNudgeDismissed must be a boolean',
  }),
  Object.freeze({
    key: 'allowWindowMapAboveAdapter',
    defaultValue: false,
    errorCode: 'INVALID_ALLOW_WINDOW_MAP_ABOVE_ADAPTER',
    errorMessage: 'allowWindowMapAboveAdapter must be a boolean',
  }),
]);

export const HOT_NUMERIC_FIELD_SPECS = Object.freeze([
  Object.freeze({
    key: 'largeWindowSoftCapTokens',
    defaultValue: DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS,
    min: MIN_LARGE_WINDOW_SOFT_CAP_TOKENS,
    max: MAX_LARGE_WINDOW_SOFT_CAP_TOKENS,
    integer: true,
    allowZero: true,
    acceptDigitString: true,
    clearOnNull: true,
    errorCode: 'INVALID_LARGE_WINDOW_SOFT_CAP_TOKENS',
    errorMessage: `compaction-weave: largeWindowSoftCapTokens must be 0 or an integer between ${MIN_LARGE_WINDOW_SOFT_CAP_TOKENS} and ${MAX_LARGE_WINDOW_SOFT_CAP_TOKENS}`,
  }),
  Object.freeze({
    key: 'idleCompactionMinutes',
    defaultValue: 0,
    min: 0,
    max: MAX_IDLE_COMPACTION_MINUTES,
    integer: true,
    acceptDigitString: true,
    errorCode: 'INVALID_IDLE_COMPACTION_MINUTES',
    errorMessage: `compaction-weave: idleCompactionMinutes must be an integer between 0 and ${MAX_IDLE_COMPACTION_MINUTES} (0 disables it)`,
  }),
  Object.freeze({
    key: 'summaryConcurrency',
    defaultValue: 2,
    min: MIN_SUMMARY_CONCURRENCY,
    max: MAX_SUMMARY_CONCURRENCY,
    integer: true,
    acceptDigitString: true,
    errorCode: 'INVALID_SUMMARY_CONCURRENCY',
    errorMessage: `compaction-weave: summaryConcurrency must be an integer between ${MIN_SUMMARY_CONCURRENCY} and ${MAX_SUMMARY_CONCURRENCY}`,
  }),
  Object.freeze({
    key: 'summaryCjkTokensPerChar',
    defaultValue: 0.75,
    min: MIN_SUMMARY_CJK_TOKENS_PER_CHAR,
    max: MAX_SUMMARY_CJK_TOKENS_PER_CHAR,
    integer: false,
    roundHundredths: true,
    ignoreBlankOrNull: true,
    errorCode: 'INVALID_SUMMARY_CJK_TOKENS_PER_CHAR',
    errorMessage: `compaction-weave: summaryCjkTokensPerChar must be a finite number between ${MIN_SUMMARY_CJK_TOKENS_PER_CHAR} and ${MAX_SUMMARY_CJK_TOKENS_PER_CHAR}`,
  }),
  Object.freeze({
    key: 'sessionMemoryMaxCallsPerSession',
    defaultValue: 8,
    min: MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION,
    max: MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION,
    integer: true,
    acceptDigitString: true,
    errorCode: 'INVALID_SESSION_MEMORY_MAX_CALLS_PER_SESSION',
    errorMessage: `compaction-weave: sessionMemoryMaxCallsPerSession must be an integer between ${MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION} and ${MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION}`,
  }),
  Object.freeze({
    key: 'archiveWarnBytes',
    defaultValue: DEFAULT_ARCHIVE_WARN_BYTES,
    min: 1,
    max: MAX_ARCHIVE_WARN_BYTES,
    integer: true,
    allowZero: true,
    acceptDigitString: true,
    errorCode: 'INVALID_ARCHIVE_WARN_BYTES',
    errorMessage: `compaction-weave: archiveWarnBytes must be an integer between 1 and ${MAX_ARCHIVE_WARN_BYTES}`,
  }),
  Object.freeze({
    key: 'maxVisibleAttachmentBytes',
    defaultValue: DEFAULT_MAX_VISIBLE_ATTACHMENT_BYTES,
    min: 1,
    max: MAX_VISIBLE_ATTACHMENT_BYTES,
    integer: true,
    allowZero: true,
    acceptDigitString: true,
    errorCode: 'INVALID_MAX_VISIBLE_ATTACHMENT_BYTES',
    errorMessage: `compaction-weave: maxVisibleAttachmentBytes must be an integer between 1 and ${MAX_VISIBLE_ATTACHMENT_BYTES}`,
  }),
  Object.freeze({
    key: 'maxVisibleImages',
    defaultValue: DEFAULT_MAX_VISIBLE_IMAGES,
    min: 1,
    max: MAX_VISIBLE_IMAGES,
    integer: true,
    allowZero: true,
    acceptDigitString: true,
    errorCode: 'INVALID_MAX_VISIBLE_IMAGES',
    errorMessage: `compaction-weave: maxVisibleImages must be an integer between 1 and ${MAX_VISIBLE_IMAGES}`,
  }),
]);

export const HOT_ENUM_FIELD_SPECS = Object.freeze([
  Object.freeze({
    key: 'summaryReasoningEffort',
    defaultValue: 'auto',
    values: SUMMARY_REASONING_EFFORTS,
    errorCode: 'INVALID_SUMMARY_REASONING_EFFORT',
    errorMessage: `compaction-weave: summaryReasoningEffort must be one of ${SUMMARY_REASONING_EFFORTS.join(', ')}`,
  }),
  Object.freeze({
    key: 'pressureBreakerAction',
    defaultValue: 'confirm',
    values: PRESSURE_BREAKER_ACTIONS,
    errorCode: 'INVALID_PRESSURE_BREAKER_ACTION',
    errorMessage: `compaction-weave: pressureBreakerAction must be one of ${PRESSURE_BREAKER_ACTIONS.join(', ')}`,
  }),
  Object.freeze({
    key: 'auditExhaustionPolicy',
    defaultValue: 'fallback',
    values: AUDIT_EXHAUSTION_POLICIES,
    errorCode: 'INVALID_AUDIT_EXHAUSTION_POLICY',
    errorMessage: `compaction-weave: auditExhaustionPolicy must be one of ${AUDIT_EXHAUSTION_POLICIES.join(', ')}`,
  }),
  Object.freeze({
    key: 'auditCoverageScope',
    defaultValue: 'recent',
    values: AUDIT_COVERAGE_SCOPES,
    errorCode: 'INVALID_AUDIT_COVERAGE_SCOPE',
    errorMessage: `compaction-weave: auditCoverageScope must be one of ${AUDIT_COVERAGE_SCOPES.join(', ')}`,
  }),
  Object.freeze({
    key: 'sessionMemoryMode',
    defaultValue: 'jit',
    values: SESSION_MEMORY_MODES,
    errorCode: 'INVALID_SESSION_MEMORY_MODE',
    errorMessage: `compaction-weave: sessionMemoryMode must be one of ${SESSION_MEMORY_MODES.join(', ')}`,
  }),
]);

export const EXPERIENCE_PRESET_KEYS = Object.freeze([
  'thresholdRatio',
  'minimumReductionRatio',
  'summaryConcurrency',
  'summaryReasoningEffort',
  'idleCompactionMinutes',
  'observationMaskingEnabled',
  'persistedOutputEnabled',
  'microcompactEnabled',
  'postCompactReinjectEnabled',
  'snipEnabled',
  'sessionMemoryMode',
  'sessionMemoryEnabled',
  'sessionMemoryMaxCallsPerSession',
  'contextCollapseEnabled',
]);

export const EXPERIENCE_PRESETS = Object.freeze([
  Object.freeze({
    id: 'balanced',
    recommended: true,
    hasBackgroundCost: true,
    values: Object.freeze({
      thresholdRatio: 0.8,
      minimumReductionRatio: 0.2,
      summaryConcurrency: 2,
      summaryReasoningEffort: 'auto',
      idleCompactionMinutes: 0,
      observationMaskingEnabled: true,
      persistedOutputEnabled: true,
      microcompactEnabled: true,
      postCompactReinjectEnabled: true,
      snipEnabled: true,
      sessionMemoryMode: 'jit',
      sessionMemoryEnabled: true,
      sessionMemoryMaxCallsPerSession: 8,
      contextCollapseEnabled: false,
    }),
  }),
  Object.freeze({
    id: 'cost-control',
    recommended: false,
    hasBackgroundCost: false,
    values: Object.freeze({
      thresholdRatio: 0.85,
      minimumReductionRatio: 0.25,
      summaryConcurrency: 1,
      summaryReasoningEffort: 'low',
      idleCompactionMinutes: 30,
      observationMaskingEnabled: true,
      persistedOutputEnabled: true,
      microcompactEnabled: true,
      postCompactReinjectEnabled: false,
      snipEnabled: true,
      sessionMemoryMode: 'off',
      sessionMemoryEnabled: false,
      sessionMemoryMaxCallsPerSession: 4,
      contextCollapseEnabled: false,
    }),
  }),
  Object.freeze({
    id: 'fast-long',
    recommended: false,
    hasBackgroundCost: true,
    values: Object.freeze({
      thresholdRatio: 0.75,
      minimumReductionRatio: 0.2,
      summaryConcurrency: 3,
      summaryReasoningEffort: 'auto',
      idleCompactionMinutes: 30,
      observationMaskingEnabled: true,
      persistedOutputEnabled: true,
      microcompactEnabled: true,
      postCompactReinjectEnabled: true,
      snipEnabled: true,
      sessionMemoryMode: 'jit',
      sessionMemoryEnabled: true,
      sessionMemoryMaxCallsPerSession: 8,
      contextCollapseEnabled: false,
    }),
  }),
]);
