// @weave-bundle entry=lib/client/entry.js sourceSha256=d97995e1371e4396cfc744b9e54e82978130e785f14e14aba18c85a967a5a297 version=0.9.1
window.__ModuleLoader__.load({
  id: 'dsh-compaction-weave',
  factory(require) {
    const module = { exports: {} };
    const exports = module.exports;
    var __create = Object.create;
    var __defProp = Object.defineProperty;
    var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
    var __getOwnPropNames = Object.getOwnPropertyNames;
    var __getProtoOf = Object.getPrototypeOf;
    var __hasOwnProp = Object.prototype.hasOwnProperty;
    var __export = (target, all) => {
      for (var name in all)
        __defProp(target, name, { get: all[name], enumerable: true });
    };
    var __copyProps = (to, from, except, desc) => {
      if (from && typeof from === "object" || typeof from === "function") {
        for (let key of __getOwnPropNames(from))
          if (!__hasOwnProp.call(to, key) && key !== except)
            __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
      }
      return to;
    };
    var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
      // If the importer is in node compatibility mode or this is not an ESM
      // file that has been converted to a CommonJS file using a Babel-
      // compatible transform (i.e. "__esModule" has not been set), then set
      // "default" to the CommonJS "module.exports" for node compatibility.
      isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
      mod
    ));
    var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

    // lib/client/entry.js
    var entry_exports = {};
    __export(entry_exports, {
      apply: () => apply,
      default: () => entry_default,
      inject: () => inject
    });
    module.exports = __toCommonJS(entry_exports);

    // lib/settings-schema.js
    var MIN_REDUCTION_RATIO = 0.05;
    var MAX_REDUCTION_RATIO = 0.9;
    var MAX_TOKENS_LIMIT = 1e6;
    var MIN_STAGE1_MAX_CACHE_REWRITE_RATIO = 0.25;
    var MAX_STAGE1_MAX_CACHE_REWRITE_RATIO = 20;
    var MIN_STAGE1_MIN_SUFFIX_REWRITE_TOKENS = 0;
    var MAX_STAGE1_MIN_SUFFIX_REWRITE_TOKENS = MAX_TOKENS_LIMIT;
    var MIN_STAGE1_MIN_REDUCTION_RATIO = 0.05;
    var MAX_STAGE1_MIN_REDUCTION_RATIO = 0.8;
    var MIN_CACHE_MIN_PRESERVED_PREFIX_TOKENS = 0;
    var MAX_CACHE_MIN_PRESERVED_PREFIX_TOKENS = MAX_TOKENS_LIMIT;
    var MAX_ADVANCED_OVERRIDES_BYTES = 16384;
    var LARGE_WINDOW_THRESHOLD_TOKENS = 512e3;
    var DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS = 6e5;
    var MIN_LARGE_WINDOW_SOFT_CAP_TOKENS = 65536;
    var MAX_LARGE_WINDOW_SOFT_CAP_TOKENS = 4e6;
    var MAX_IDLE_COMPACTION_MINUTES = 30 * 24 * 60;
    var MIN_SUMMARY_CONCURRENCY = 1;
    var MAX_SUMMARY_CONCURRENCY = 6;
    var MIN_SUMMARY_CJK_TOKENS_PER_CHAR = 0.5;
    var MAX_SUMMARY_CJK_TOKENS_PER_CHAR = 1.5;
    var MIN_POST_COMPACT_REINJECT_MAX_FILES = 1;
    var MAX_POST_COMPACT_REINJECT_MAX_FILES = 20;
    var MIN_POST_COMPACT_REINJECT_MAX_BYTES = 1024;
    var MAX_POST_COMPACT_REINJECT_MAX_BYTES = 262144;
    var MIN_POST_COMPACT_REINJECT_MAX_FILE_BYTES = 512;
    var MAX_POST_COMPACT_REINJECT_MAX_FILE_BYTES = 65536;
    var MAX_REINJECT_EXCLUDE_GLOBS = 64;
    var MAX_REINJECT_EXCLUDE_GLOB_CHARS = 256;
    var MAX_REINJECT_WORKSPACE_OVERRIDES = 64;
    var MAX_REINJECT_WORKSPACE_OVERRIDE_KEY_CHARS = 512;
    var MIN_PERSISTED_OUTPUT_THRESHOLD_CHARS = 2048;
    var MAX_PERSISTED_OUTPUT_THRESHOLD_CHARS = 1048576;
    var MIN_PERSISTED_OUTPUT_HEAD_CHARS = 0;
    var MAX_PERSISTED_OUTPUT_HEAD_CHARS = 8192;
    var MIN_PERSISTED_OUTPUT_TAIL_CHARS = 0;
    var MAX_PERSISTED_OUTPUT_TAIL_CHARS = 8192;
    var MIN_MICROCOMPACT_KEEP_RECENT_TOOLS = 0;
    var MAX_MICROCOMPACT_KEEP_RECENT_TOOLS = 50;
    var MIN_MICROCOMPACT_THRESHOLD_CHARS = 500;
    var MAX_MICROCOMPACT_THRESHOLD_CHARS = 262144;
    var MIN_MICROCOMPACT_HEAD_CHARS = 0;
    var MAX_MICROCOMPACT_HEAD_CHARS = 4096;
    var MIN_MICROCOMPACT_TAIL_CHARS = 0;
    var MAX_MICROCOMPACT_TAIL_CHARS = 4096;
    var MIN_MICROCOMPACT_REPEATED_READ_MIN_CHARS = 500;
    var MAX_MICROCOMPACT_REPEATED_READ_MIN_CHARS = 262144;
    var MIN_SESSION_MEMORY_MIN_TOKENS = 4096;
    var MAX_SESSION_MEMORY_MIN_TOKENS = 1e6;
    var MIN_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS = 2048;
    var MAX_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS = 5e5;
    var MIN_SESSION_MEMORY_UPDATE_INTERVAL_TURNS = 1;
    var MAX_SESSION_MEMORY_UPDATE_INTERVAL_TURNS = 100;
    var MIN_SESSION_MEMORY_COOLDOWN_MS = 0;
    var MAX_SESSION_MEMORY_COOLDOWN_MS = 36e5;
    var MIN_SESSION_MEMORY_MAX_BYTES = 2048;
    var MAX_SESSION_MEMORY_MAX_BYTES = 65536;
    var MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION = 1;
    var MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION = 100;
    var MIN_WINDOW_FALLBACK = 4096;
    var MAX_WINDOW_FALLBACK = 1e7;
    var MIN_WINDOW_PROVIDER_MAP_TOKENS = 4096;
    var MAX_WINDOW_PROVIDER_MAP_TOKENS = 1e7;
    var MAX_WINDOW_PROVIDER_MAP_ENTRIES = 128;
    var MAX_WINDOW_PROVIDER_MAP_KEY_CHARS = 160;
    var MIN_CONTEXT_COLLAPSE_MIN_TOKENS = 8192;
    var MAX_CONTEXT_COLLAPSE_MIN_TOKENS = 1e6;
    var MIN_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS = 4096;
    var MAX_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS = 5e5;
    var MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS = 1024;
    var MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS = 2e5;
    var MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS = 1;
    var MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS = 20;
    var MIN_SNIP_KEEP_RECENT_TURNS = 1;
    var MAX_SNIP_KEEP_RECENT_TURNS = 50;
    var MIN_SNIP_KEEP_RECENT_TOKENS = 512;
    var MAX_SNIP_KEEP_RECENT_TOKENS = 262144;
    var MIN_SNIP_MIN_SAVINGS_TOKENS = 0;
    var MAX_SNIP_MIN_SAVINGS_TOKENS = 131072;
    var MIN_SNIP_MAX_SPANS_PER_RESCUE = 1;
    var MAX_SNIP_MAX_SPANS_PER_RESCUE = 20;
    var DEFAULT_ARCHIVE_WARN_BYTES = 512 * 1024 * 1024;
    var MAX_ARCHIVE_WARN_BYTES = 100 * 1024 * 1024 * 1024;
    var DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES = 16 * 1024 * 1024;
    var MIN_MAX_SEARCH_CACHE_SESSION_BYTES = 1024 * 1024;
    var MAX_MAX_SEARCH_CACHE_SESSION_BYTES = 128 * 1024 * 1024;
    var DEFAULT_MAX_VISIBLE_ATTACHMENT_BYTES = 16 * 1024 * 1024;
    var MAX_VISIBLE_ATTACHMENT_BYTES = 1024 * 1024 * 1024;
    var DEFAULT_MAX_VISIBLE_IMAGES = 24;
    var MAX_VISIBLE_IMAGES = 500;
    var LANGUAGE_OPTIONS = Object.freeze(["auto", "zh", "en"]);
    var REASONING_EFFORT_LADDER = Object.freeze([
      "max",
      "xhigh",
      "high",
      "medium",
      "low",
      "minimal",
      "none"
    ]);
    var SUMMARY_REASONING_EFFORTS = Object.freeze([
      "auto",
      "low",
      "none",
      "inherit",
      "minimal",
      "medium",
      "high",
      "xhigh",
      "max"
    ]);
    var PRESSURE_BREAKER_ACTIONS = Object.freeze(["confirm", "degrade", "block"]);
    var AUDIT_EXHAUSTION_POLICIES = Object.freeze(["fallback", "block"]);
    var AUDIT_COVERAGE_SCOPES = Object.freeze(["recent", "span-new", "all"]);
    var SESSION_MEMORY_MODES = Object.freeze(["off", "jit", "continuous"]);
    var SUMMARY_RETRY_SETTINGS = Object.freeze({
      summaryRetryCount: Object.freeze({ min: 0, max: 4 }),
      summaryRetryDelayMs: Object.freeze({ min: 0, max: 3e4 }),
      summaryTimeoutMs: Object.freeze({ min: 5e3, max: 36e5 })
    });
    var UI_MANAGED_SETTINGS_KEYS = Object.freeze([
      "summarizationProvider",
      "summarizationModel",
      "maxTokens",
      ...Object.keys(SUMMARY_RETRY_SETTINGS),
      "summaryConcurrency",
      "summaryReasoningEffort",
      "summaryCjkTokensPerChar",
      "thresholdRatio",
      "minimumReductionRatio",
      "idleCompactionMinutes",
      "idleNonHumanWakeupEnabled",
      "largeWindowSoftCapTokens",
      "cachePreservePrefix",
      "auditCoverageScope",
      "pressureBreakerAction",
      "postCompactReinjectEnabled",
      "postCompactReinjectExcludeGlobs",
      "postCompactReinjectWorkspaceOverrides",
      "observationMaskingEnabled",
      "persistedOutputEnabled",
      "microcompactEnabled",
      "sessionMemoryMode",
      "sessionMemoryEnabled",
      "sessionMemoryMaxCallsPerSession",
      "contextCollapseEnabled",
      "snipEnabled",
      "archiveWarnBytes",
      "maxVisibleAttachmentBytes",
      "maxVisibleImages",
      "windowFallback",
      "windowProviderMap",
      "allowWindowMapAboveAdapter",
      "modelPolicies"
    ]);
    var SECURITY_FORBIDDEN_OVERRIDE_KEYS = Object.freeze(["hooks", "archiveDir", "strictHostFingerprints"]);
    function integer(group, key, defaultValue, min, max) {
      return { group, key, type: "integer", defaultValue, min, max, nullable: defaultValue === null };
    }
    var CACHE_TUNING_SPECS = Object.freeze([
      {
        group: "cache",
        key: "stage1MaxCacheRewriteRatio",
        type: "number",
        defaultValue: 2,
        min: MIN_STAGE1_MAX_CACHE_REWRITE_RATIO,
        max: MAX_STAGE1_MAX_CACHE_REWRITE_RATIO
      },
      integer("cache", "stage1MinSuffixRewriteTokens", null, MIN_STAGE1_MIN_SUFFIX_REWRITE_TOKENS, MAX_STAGE1_MIN_SUFFIX_REWRITE_TOKENS),
      {
        group: "cache",
        key: "stage1MinReductionRatio",
        type: "number",
        defaultValue: null,
        nullable: true,
        min: MIN_STAGE1_MIN_REDUCTION_RATIO,
        max: MAX_STAGE1_MIN_REDUCTION_RATIO
      },
      integer("cache", "cacheMinPreservedPrefixTokens", null, MIN_CACHE_MIN_PRESERVED_PREFIX_TOKENS, MAX_CACHE_MIN_PRESERVED_PREFIX_TOKENS)
    ].map(Object.freeze));
    var ADVANCED_OVERRIDE_SPECS = Object.freeze([
      { group: "retention", key: "retainRatio", type: "number", defaultValue: 0.16, min: 0.01, max: 1 },
      integer("retention", "retainTokens", null, 0),
      { group: "retention", key: "manualRetainRatio", type: "number", defaultValue: null, nullable: true, min: 0, max: 0.99 },
      integer("retention", "manualRetainTokens", null, 0),
      integer("retention", "preserveRecentMessages", 4, 1, 1e5),
      integer("retention", "preserveRecentUserTokens", 960, 1),
      integer("cache", "cacheMaxCheckpoints", 4, 1, 8),
      integer("cache", "cacheMinSavingsTokens", 4096, 1024),
      ...CACHE_TUNING_SPECS,
      integer("cache", "minGrowthTokens", 0, 0),
      integer("window-budget", "headroomTokens", 33e3, 0),
      integer("window-budget", "windowClampMin", 65536, 1024),
      integer("window-budget", "maxOverflowRetries", 1, 0, 8),
      { group: "window-budget", key: "summaryInputRatio", type: "number", defaultValue: 0.85, min: 0.05, max: 1 },
      integer("window-budget", "summaryInputMaxBytes", 2097152, 4096, 16777216),
      integer("idle", "idleCompactionMinTokens", 0, 0),
      integer("idle", "idleRetainTokens", 0, 0),
      { group: "idle", key: "idleFullSummaryEnabled", type: "boolean", defaultValue: true },
      integer("observation-mask", "observationMaskThresholdChars", 4e3, 128),
      integer("observation-mask", "observationMaskHeadChars", 300, 0, 4096),
      integer("observation-mask", "observationMaskTailChars", 300, 0, 4096),
      integer("microcompact", "microcompactKeepRecentTools", 4, MIN_MICROCOMPACT_KEEP_RECENT_TOOLS, MAX_MICROCOMPACT_KEEP_RECENT_TOOLS),
      integer("microcompact", "microcompactThresholdChars", 2e3, MIN_MICROCOMPACT_THRESHOLD_CHARS, MAX_MICROCOMPACT_THRESHOLD_CHARS),
      integer("microcompact", "microcompactHeadChars", 200, MIN_MICROCOMPACT_HEAD_CHARS, MAX_MICROCOMPACT_HEAD_CHARS),
      integer("microcompact", "microcompactTailChars", 200, MIN_MICROCOMPACT_TAIL_CHARS, MAX_MICROCOMPACT_TAIL_CHARS),
      integer("microcompact", "microcompactRepeatedReadMinChars", 2e3, MIN_MICROCOMPACT_REPEATED_READ_MIN_CHARS, MAX_MICROCOMPACT_REPEATED_READ_MIN_CHARS),
      integer("persisted-output", "persistedOutputThresholdChars", 32768, MIN_PERSISTED_OUTPUT_THRESHOLD_CHARS, MAX_PERSISTED_OUTPUT_THRESHOLD_CHARS),
      integer("persisted-output", "persistedOutputHeadChars", 1200, MIN_PERSISTED_OUTPUT_HEAD_CHARS, MAX_PERSISTED_OUTPUT_HEAD_CHARS),
      integer("persisted-output", "persistedOutputTailChars", 1200, MIN_PERSISTED_OUTPUT_TAIL_CHARS, MAX_PERSISTED_OUTPUT_TAIL_CHARS),
      integer("snip", "snipKeepRecentTurns", 2, MIN_SNIP_KEEP_RECENT_TURNS, MAX_SNIP_KEEP_RECENT_TURNS),
      integer("snip", "snipKeepRecentTokens", 8192, MIN_SNIP_KEEP_RECENT_TOKENS, MAX_SNIP_KEEP_RECENT_TOKENS),
      integer("snip", "snipMinSavingsTokens", 1024, MIN_SNIP_MIN_SAVINGS_TOKENS, MAX_SNIP_MIN_SAVINGS_TOKENS),
      integer("snip", "snipMaxSpansPerRescue", 4, MIN_SNIP_MAX_SPANS_PER_RESCUE, MAX_SNIP_MAX_SPANS_PER_RESCUE),
      integer("context-collapse", "contextCollapseMinTokens", 49152, MIN_CONTEXT_COLLAPSE_MIN_TOKENS, MAX_CONTEXT_COLLAPSE_MIN_TOKENS),
      integer("context-collapse", "contextCollapseMaxSpanTokens", 32768, MIN_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS, MAX_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS),
      integer("context-collapse", "contextCollapseKeepRecentTokens", 8192, MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS, MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS),
      integer("context-collapse", "contextCollapseKeepRecentTurns", 2, MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS, MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS),
      { group: "proactive-memory", key: "proactiveEnabled", type: "boolean", defaultValue: true },
      integer("proactive-memory", "proactiveMinTokens", 8192, 1024),
      integer("proactive-memory", "proactiveMinGrowthTokens", 4096, 512),
      integer("proactive-memory", "sessionMemoryMinTokens", 24576, MIN_SESSION_MEMORY_MIN_TOKENS, MAX_SESSION_MEMORY_MIN_TOKENS),
      integer("proactive-memory", "sessionMemoryUpdateIntervalTokens", 16384, MIN_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS, MAX_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS),
      integer("proactive-memory", "sessionMemoryUpdateIntervalTurns", 4, MIN_SESSION_MEMORY_UPDATE_INTERVAL_TURNS, MAX_SESSION_MEMORY_UPDATE_INTERVAL_TURNS),
      integer("proactive-memory", "sessionMemoryCooldownMs", 6e4, MIN_SESSION_MEMORY_COOLDOWN_MS, MAX_SESSION_MEMORY_COOLDOWN_MS),
      integer("proactive-memory", "sessionMemoryMaxBytes", 12288, MIN_SESSION_MEMORY_MAX_BYTES, MAX_SESSION_MEMORY_MAX_BYTES),
      integer("reinject", "postCompactReinjectMaxFiles", 5, MIN_POST_COMPACT_REINJECT_MAX_FILES, MAX_POST_COMPACT_REINJECT_MAX_FILES),
      integer("reinject", "postCompactReinjectMaxBytes", 24576, MIN_POST_COMPACT_REINJECT_MAX_BYTES, MAX_POST_COMPACT_REINJECT_MAX_BYTES),
      integer("reinject", "postCompactReinjectMaxFileBytes", 6144, MIN_POST_COMPACT_REINJECT_MAX_FILE_BYTES, MAX_POST_COMPACT_REINJECT_MAX_FILE_BYTES),
      integer("continuation-misc", "continuationMaxBytes", 98304, 4096, 262144),
      integer("continuation-misc", "continuationMemoryBytes", 12288, 2048, 24576),
      integer("continuation-misc", "continuationMaxExtraCalls", 4, 0, 32),
      integer("continuation-misc", "failureThreshold", 3, 1, 20),
      integer("continuation-misc", "maxSummaryChunks", 32, 1, 128),
      { group: "continuation-misc", key: "language", type: "enum", defaultValue: "auto", values: LANGUAGE_OPTIONS },
      { group: "continuation-misc", key: "debug", type: "boolean", defaultValue: false }
    ].map(Object.freeze));
    for (const key of SECURITY_FORBIDDEN_OVERRIDE_KEYS) {
      if (UI_MANAGED_SETTINGS_KEYS.includes(key)) throw new Error("Forbidden UI setting: ".concat(key));
    }
    var overrideSpecs = /* @__PURE__ */ new Map();
    for (const spec of ADVANCED_OVERRIDE_SPECS) {
      const { key } = spec;
      if (overrideSpecs.has(key) || UI_MANAGED_SETTINGS_KEYS.includes(key) || SECURITY_FORBIDDEN_OVERRIDE_KEYS.includes(key)) {
        throw new Error("Duplicate or reserved advanced override key: ".concat(key));
      }
      overrideSpecs.set(key, spec);
    }
    function getAdvancedOverrideSpec(key) {
      return overrideSpecs.get(key);
    }
    function overrideValueError(spec, value) {
      if (value === null && spec.nullable) return null;
      if (spec.type === "boolean") return typeof value === "boolean" ? null : "ADVANCED_INVALID_TYPE";
      if (spec.type === "enum") {
        if (typeof value !== "string") return "ADVANCED_INVALID_TYPE";
        return spec.values.includes(value) ? null : "ADVANCED_OUT_OF_RANGE";
      }
      if (!Number.isFinite(value) || spec.type === "integer" && !Number.isInteger(value)) return "ADVANCED_INVALID_TYPE";
      if (value < spec.min) return "ADVANCED_OUT_OF_RANGE";
      return spec.max !== void 0 && value > spec.max ? "ADVANCED_OUT_OF_RANGE" : null;
    }
    var HOT_BOOLEAN_TOGGLE_SPECS = Object.freeze([
      Object.freeze({
        key: "idleNonHumanWakeupEnabled",
        defaultValue: false,
        errorCode: "INVALID_IDLE_NON_HUMAN_WAKEUP_ENABLED",
        errorMessage: "compaction-weave: idleNonHumanWakeupEnabled must be a boolean"
      }),
      Object.freeze({
        key: "observationMaskingEnabled",
        defaultValue: true,
        errorCode: "INVALID_OBSERVATION_MASKING_ENABLED",
        errorMessage: "compaction-weave: observationMaskingEnabled must be a boolean"
      }),
      Object.freeze({
        key: "postCompactReinjectEnabled",
        defaultValue: true,
        errorCode: "INVALID_POST_COMPACT_REINJECT_ENABLED",
        errorMessage: "compaction-weave: postCompactReinjectEnabled must be a boolean"
      }),
      Object.freeze({
        key: "persistedOutputEnabled",
        defaultValue: true,
        errorCode: "INVALID_PERSISTED_OUTPUT_ENABLED",
        errorMessage: "compaction-weave: persistedOutputEnabled must be a boolean"
      }),
      Object.freeze({
        key: "microcompactEnabled",
        defaultValue: true,
        errorCode: "INVALID_MICROCOMPACT_ENABLED",
        errorMessage: "compaction-weave: microcompactEnabled must be a boolean"
      }),
      Object.freeze({
        key: "snipEnabled",
        defaultValue: true,
        errorCode: "INVALID_SNIP_ENABLED",
        errorMessage: "compaction-weave: snipEnabled must be a boolean"
      }),
      Object.freeze({
        key: "sessionMemoryEnabled",
        defaultValue: true,
        errorCode: "INVALID_SESSION_MEMORY_ENABLED",
        errorMessage: "compaction-weave: sessionMemoryEnabled must be a boolean"
      }),
      Object.freeze({
        key: "contextCollapseEnabled",
        defaultValue: false,
        errorCode: "INVALID_CONTEXT_COLLAPSE_ENABLED",
        errorMessage: "compaction-weave: contextCollapseEnabled must be a boolean"
      })
    ]);
    var STANDALONE_BOOLEAN_SPECS = Object.freeze([
      Object.freeze({
        key: "auditBlockOnLoss",
        defaultValue: true,
        errorCode: "INVALID_AUDIT_BLOCK_ON_LOSS",
        errorMessage: "auditBlockOnLoss must be a boolean"
      }),
      Object.freeze({
        key: "auditProvenanceBlock",
        defaultValue: true,
        errorCode: "INVALID_AUDIT_PROVENANCE_BLOCK",
        errorMessage: "auditProvenanceBlock must be a boolean"
      }),
      Object.freeze({
        key: "cachePreservePrefix",
        defaultValue: true,
        errorCode: "INVALID_CACHE_PRESERVE_PREFIX",
        errorMessage: "cachePreservePrefix must be a boolean"
      }),
      Object.freeze({
        key: "slowCompactionNudgeDismissed",
        defaultValue: false,
        errorCode: "INVALID_SLOW_COMPACTION_NUDGE_DISMISSED",
        errorMessage: "slowCompactionNudgeDismissed must be a boolean"
      }),
      Object.freeze({
        key: "allowWindowMapAboveAdapter",
        defaultValue: false,
        errorCode: "INVALID_ALLOW_WINDOW_MAP_ABOVE_ADAPTER",
        errorMessage: "allowWindowMapAboveAdapter must be a boolean"
      })
    ]);
    var HOT_NUMERIC_FIELD_SPECS = Object.freeze([
      Object.freeze({
        key: "largeWindowSoftCapTokens",
        defaultValue: DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS,
        min: MIN_LARGE_WINDOW_SOFT_CAP_TOKENS,
        max: MAX_LARGE_WINDOW_SOFT_CAP_TOKENS,
        integer: true,
        allowZero: true,
        acceptDigitString: true,
        clearOnNull: true,
        errorCode: "INVALID_LARGE_WINDOW_SOFT_CAP_TOKENS",
        errorMessage: "compaction-weave: largeWindowSoftCapTokens must be 0 or an integer between ".concat(MIN_LARGE_WINDOW_SOFT_CAP_TOKENS, " and ").concat(MAX_LARGE_WINDOW_SOFT_CAP_TOKENS)
      }),
      Object.freeze({
        key: "idleCompactionMinutes",
        defaultValue: 0,
        min: 0,
        max: MAX_IDLE_COMPACTION_MINUTES,
        integer: true,
        acceptDigitString: true,
        errorCode: "INVALID_IDLE_COMPACTION_MINUTES",
        errorMessage: "compaction-weave: idleCompactionMinutes must be an integer between 0 and ".concat(MAX_IDLE_COMPACTION_MINUTES, " (0 disables it)")
      }),
      Object.freeze({
        key: "summaryConcurrency",
        defaultValue: 2,
        min: MIN_SUMMARY_CONCURRENCY,
        max: MAX_SUMMARY_CONCURRENCY,
        integer: true,
        acceptDigitString: true,
        errorCode: "INVALID_SUMMARY_CONCURRENCY",
        errorMessage: "compaction-weave: summaryConcurrency must be an integer between ".concat(MIN_SUMMARY_CONCURRENCY, " and ").concat(MAX_SUMMARY_CONCURRENCY)
      }),
      Object.freeze({
        key: "summaryCjkTokensPerChar",
        defaultValue: 0.75,
        min: MIN_SUMMARY_CJK_TOKENS_PER_CHAR,
        max: MAX_SUMMARY_CJK_TOKENS_PER_CHAR,
        integer: false,
        roundHundredths: true,
        ignoreBlankOrNull: true,
        errorCode: "INVALID_SUMMARY_CJK_TOKENS_PER_CHAR",
        errorMessage: "compaction-weave: summaryCjkTokensPerChar must be a finite number between ".concat(MIN_SUMMARY_CJK_TOKENS_PER_CHAR, " and ").concat(MAX_SUMMARY_CJK_TOKENS_PER_CHAR)
      }),
      Object.freeze({
        key: "sessionMemoryMaxCallsPerSession",
        defaultValue: 8,
        min: MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION,
        max: MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION,
        integer: true,
        acceptDigitString: true,
        errorCode: "INVALID_SESSION_MEMORY_MAX_CALLS_PER_SESSION",
        errorMessage: "compaction-weave: sessionMemoryMaxCallsPerSession must be an integer between ".concat(MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION, " and ").concat(MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION)
      }),
      Object.freeze({
        key: "archiveWarnBytes",
        defaultValue: DEFAULT_ARCHIVE_WARN_BYTES,
        min: 1,
        max: MAX_ARCHIVE_WARN_BYTES,
        integer: true,
        allowZero: true,
        acceptDigitString: true,
        errorCode: "INVALID_ARCHIVE_WARN_BYTES",
        errorMessage: "compaction-weave: archiveWarnBytes must be an integer between 1 and ".concat(MAX_ARCHIVE_WARN_BYTES)
      }),
      Object.freeze({
        key: "maxVisibleAttachmentBytes",
        defaultValue: DEFAULT_MAX_VISIBLE_ATTACHMENT_BYTES,
        min: 1,
        max: MAX_VISIBLE_ATTACHMENT_BYTES,
        integer: true,
        allowZero: true,
        acceptDigitString: true,
        errorCode: "INVALID_MAX_VISIBLE_ATTACHMENT_BYTES",
        errorMessage: "compaction-weave: maxVisibleAttachmentBytes must be an integer between 1 and ".concat(MAX_VISIBLE_ATTACHMENT_BYTES)
      }),
      Object.freeze({
        key: "maxVisibleImages",
        defaultValue: DEFAULT_MAX_VISIBLE_IMAGES,
        min: 1,
        max: MAX_VISIBLE_IMAGES,
        integer: true,
        allowZero: true,
        acceptDigitString: true,
        errorCode: "INVALID_MAX_VISIBLE_IMAGES",
        errorMessage: "compaction-weave: maxVisibleImages must be an integer between 1 and ".concat(MAX_VISIBLE_IMAGES)
      })
    ]);
    var HOT_ENUM_FIELD_SPECS = Object.freeze([
      Object.freeze({
        key: "summaryReasoningEffort",
        defaultValue: "auto",
        values: SUMMARY_REASONING_EFFORTS,
        errorCode: "INVALID_SUMMARY_REASONING_EFFORT",
        errorMessage: "compaction-weave: summaryReasoningEffort must be one of ".concat(SUMMARY_REASONING_EFFORTS.join(", "))
      }),
      Object.freeze({
        key: "pressureBreakerAction",
        defaultValue: "confirm",
        values: PRESSURE_BREAKER_ACTIONS,
        errorCode: "INVALID_PRESSURE_BREAKER_ACTION",
        errorMessage: "compaction-weave: pressureBreakerAction must be one of ".concat(PRESSURE_BREAKER_ACTIONS.join(", "))
      }),
      Object.freeze({
        key: "auditExhaustionPolicy",
        defaultValue: "fallback",
        values: AUDIT_EXHAUSTION_POLICIES,
        errorCode: "INVALID_AUDIT_EXHAUSTION_POLICY",
        errorMessage: "compaction-weave: auditExhaustionPolicy must be one of ".concat(AUDIT_EXHAUSTION_POLICIES.join(", "))
      }),
      Object.freeze({
        key: "auditCoverageScope",
        defaultValue: "recent",
        values: AUDIT_COVERAGE_SCOPES,
        errorCode: "INVALID_AUDIT_COVERAGE_SCOPE",
        errorMessage: "compaction-weave: auditCoverageScope must be one of ".concat(AUDIT_COVERAGE_SCOPES.join(", "))
      }),
      Object.freeze({
        key: "sessionMemoryMode",
        defaultValue: "jit",
        values: SESSION_MEMORY_MODES,
        errorCode: "INVALID_SESSION_MEMORY_MODE",
        errorMessage: "compaction-weave: sessionMemoryMode must be one of ".concat(SESSION_MEMORY_MODES.join(", "))
      })
    ]);
    var EXPERIENCE_PRESET_KEYS = Object.freeze([
      "thresholdRatio",
      "minimumReductionRatio",
      "summaryConcurrency",
      "summaryReasoningEffort",
      "idleCompactionMinutes",
      "observationMaskingEnabled",
      "persistedOutputEnabled",
      "microcompactEnabled",
      "postCompactReinjectEnabled",
      "snipEnabled",
      "sessionMemoryMode",
      "sessionMemoryEnabled",
      "sessionMemoryMaxCallsPerSession",
      "contextCollapseEnabled"
    ]);
    var EXPERIENCE_PRESETS = Object.freeze([
      Object.freeze({
        id: 'balanced',
        recommended: true,
        hasBackgroundCost: true,
        values: Object.freeze({
          thresholdRatio: 0.8,
          minimumReductionRatio: 0.2,
          summaryConcurrency: 2,
          summaryReasoningEffort: "auto",
          idleCompactionMinutes: 0,
          observationMaskingEnabled: true,
          persistedOutputEnabled: true,
          microcompactEnabled: true,
          postCompactReinjectEnabled: true,
          snipEnabled: true,
          sessionMemoryMode: "jit",
          sessionMemoryEnabled: true,
          sessionMemoryMaxCallsPerSession: 8,
          contextCollapseEnabled: false
        })
      }),
      Object.freeze({
        id: 'cost-control',
        recommended: false,
        hasBackgroundCost: false,
        values: Object.freeze({
          thresholdRatio: 0.85,
          minimumReductionRatio: 0.25,
          summaryConcurrency: 1,
          summaryReasoningEffort: "low",
          idleCompactionMinutes: 30,
          observationMaskingEnabled: true,
          persistedOutputEnabled: true,
          microcompactEnabled: true,
          postCompactReinjectEnabled: false,
          snipEnabled: true,
          sessionMemoryMode: "off",
          sessionMemoryEnabled: false,
          sessionMemoryMaxCallsPerSession: 4,
          contextCollapseEnabled: false
        })
      }),
      Object.freeze({
        id: 'fast-long',
        recommended: false,
        hasBackgroundCost: true,
        values: Object.freeze({
          thresholdRatio: 0.75,
          minimumReductionRatio: 0.2,
          summaryConcurrency: 3,
          summaryReasoningEffort: "auto",
          idleCompactionMinutes: 30,
          observationMaskingEnabled: true,
          persistedOutputEnabled: true,
          microcompactEnabled: true,
          postCompactReinjectEnabled: true,
          snipEnabled: true,
          sessionMemoryMode: "jit",
          sessionMemoryEnabled: true,
          sessionMemoryMaxCallsPerSession: 8,
          contextCollapseEnabled: false
        })
      })
    ]);

    // lib/client/constants.js
    var NS = "weaveSummary";
    var RPC_PATH = "/plugins/dsh-compaction-weave/rpc";
    var PAGE_ID = "compaction-weave-summary";
    var IDLE_PRESETS = ["0", "5", "10", "30", "60", "720", "1440", "10080", "43200"];
    var REASONING_OPTIONS = [...SUMMARY_REASONING_EFFORTS.filter((value) => value !== "inherit"), "inherit"];
    var ISSUE_REPORT_URL = "https://github.com/NightFrost42/dsh-compaction-weave/issues/new";
    var ACTIVE_POLL_MS = 500;
    var IDLE_POLL_MS = 3e3;
    var TOKEN_TEXT_PRIMARY = "var(--dsw-alias-label-primary, inherit)";
    var TOKEN_TEXT_SECONDARY = "var(--dsw-alias-label-secondary, rgba(127,127,127,0.85))";
    var TOKEN_STATE_ERROR = "var(--dsw-alias-state-error-primary, #c0392b)";
    var TOKEN_STATE_SUCCESS = "var(--dsw-alias-state-success-primary, #1e8449)";
    var TOKEN_STATE_WARNING = "var(--dsw-alias-state-warn-primary, #b45309)";
    var TOKEN_ACCENT = "var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill, #2f6fed))";
    var TOKEN_PRIMARY_BG = "var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary, #2f6fed))";
    var TOKEN_PRIMARY_FG = "var(--dsw-alias-label-primary-foreground, #ffffff)";
    var TOKEN_SURFACE_1 = "var(--dsw-alias-bg-layer-1, transparent)";
    var TOKEN_SURFACE_2 = "var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))";
    var TOKEN_SECONDARY_BG = "var(--dsw-alias-bg-layer-2, transparent)";
    var TOKEN_BORDER_1 = "var(--dsw-alias-border-l1, rgba(127,127,127,0.2))";
    var TOKEN_BORDER_2 = "var(--dsw-alias-border-l2, rgba(127,127,127,0.35))";
    var compactButtonStyle = {
      borderWidth: 1,
      borderStyle: "solid",
      borderColor: TOKEN_BORDER_2,
      borderRadius: 5,
      padding: "3px 8px",
      fontSize: 11,
      lineHeight: 1.35,
      fontFamily: "inherit",
      cursor: "pointer",
      background: TOKEN_SECONDARY_BG,
      color: TOKEN_TEXT_PRIMARY,
      whiteSpace: "nowrap"
    };
    var compactPrimaryButtonStyle = {
      ...compactButtonStyle,
      background: TOKEN_PRIMARY_BG,
      borderColor: "transparent",
      color: TOKEN_PRIMARY_FG
    };
    var compactMicroButtonStyle = {
      ...compactButtonStyle,
      padding: "1px 6px",
      flexShrink: 0
    };
    var compactSelectStyle = {
      borderWidth: 1,
      borderStyle: "solid",
      borderColor: TOKEN_BORDER_2,
      borderRadius: 5,
      padding: "2px 6px",
      fontSize: 11,
      lineHeight: 1.35,
      fontFamily: "inherit",
      background: TOKEN_SURFACE_2,
      color: TOKEN_TEXT_PRIMARY,
      maxWidth: 210
    };
    var compactDismissButtonStyle = {
      border: "none",
      background: "transparent",
      color: TOKEN_TEXT_SECONDARY,
      cursor: "pointer",
      padding: "0 4px",
      fontSize: 14,
      lineHeight: 1
    };
    var codePathStyle = {
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 11,
      padding: "1px 5px",
      borderRadius: 4,
      background: TOKEN_SURFACE_2,
      color: TOKEN_TEXT_SECONDARY,
      display: "inline-block",
      maxWidth: 180,
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      verticalAlign: "bottom",
      userSelect: "all"
    };
    var dividerStyle = {
      borderTop: "1px solid ".concat(TOKEN_BORDER_1),
      paddingTop: 5
    };
    function disabledStyle(baseStyle, disabled) {
      return disabled ? { ...baseStyle, opacity: 0.55, cursor: "not-allowed" } : baseStyle;
    }
    function statusDotStyle(background) {
      return {
        display: "inline-block",
        width: 7,
        height: 7,
        borderRadius: "50%",
        flexShrink: 0,
        background
      };
    }
    function pillStyle(color = TOKEN_TEXT_SECONDARY, extra) {
      return {
        fontSize: 11,
        padding: "0 6px",
        borderRadius: 999,
        background: TOKEN_SURFACE_2,
        color,
        ...extra ?? {}
      };
    }
    function sectionRowStyle(hasPrev, extra) {
      return {
        ...hasPrev ? dividerStyle : {},
        display: "flex",
        flexDirection: "column",
        gap: 5,
        ...extra ?? {}
      };
    }
    function statusNoticeStyle(stateColor, extra) {
      return {
        padding: "6px 8px",
        borderRadius: 6,
        border: "1px solid ".concat(TOKEN_BORDER_1),
        borderLeft: "3px solid ".concat(stateColor),
        background: "color-mix(in srgb, ".concat(stateColor, " 10%, transparent)"),
        color: TOKEN_TEXT_PRIMARY,
        ...extra ?? {}
      };
    }
    var confirmBannerStyle = statusNoticeStyle(TOKEN_STATE_WARNING, {
      display: "flex",
      alignItems: "center",
      gap: 6,
      flexWrap: "wrap",
      padding: "5px 8px"
    });
    var inputStyle = {
      width: "100%",
      boxSizing: "border-box",
      padding: "5px 8px",
      borderRadius: 6,
      borderWidth: 1,
      borderStyle: "solid",
      borderColor: TOKEN_BORDER_2,
      background: TOKEN_SURFACE_1,
      color: TOKEN_TEXT_PRIMARY,
      fontSize: 12,
      lineHeight: 1.4,
      fontFamily: "inherit"
    };
    var labelStyle = {
      display: "block",
      fontSize: 11,
      fontWeight: 600,
      color: TOKEN_TEXT_SECONDARY,
      lineHeight: 1.3,
      marginBottom: 2
    };
    var fieldStyle = { display: "flex", flexDirection: "column", gap: 3, minWidth: 0 };
    var row2Style = {
      display: "grid",
      gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
      gap: 10,
      alignItems: "start"
    };
    var buttonStyle = {
      borderWidth: 1,
      borderStyle: "solid",
      borderColor: TOKEN_BORDER_2,
      borderRadius: 6,
      padding: "6px 12px",
      fontSize: 12,
      lineHeight: 1.4,
      fontFamily: "inherit",
      cursor: "pointer",
      background: TOKEN_SECONDARY_BG,
      color: TOKEN_TEXT_PRIMARY
    };
    var primaryStyle = {
      ...buttonStyle,
      background: TOKEN_PRIMARY_BG,
      borderColor: "transparent",
      color: TOKEN_PRIMARY_FG
    };
    var mutedStyle = {
      color: TOKEN_TEXT_SECONDARY,
      fontSize: 11,
      lineHeight: 1.35,
      margin: 0
    };
    var collapsibleGroupStyle = {
      display: "flex",
      flexDirection: "column",
      gap: 10,
      padding: "8px 12px",
      borderRadius: 8,
      borderWidth: 1,
      borderStyle: "solid",
      borderColor: TOKEN_BORDER_1,
      background: TOKEN_SURFACE_2
    };
    var collapsibleSummaryStyle = {
      cursor: "pointer",
      fontSize: 12,
      fontWeight: 600,
      color: TOKEN_TEXT_PRIMARY,
      lineHeight: 1.4,
      userSelect: "none"
    };
    var collapsibleBodyStyle = {
      display: "flex",
      flexDirection: "column",
      gap: 10,
      marginTop: 10
    };
    var MB = 1024 * 1024;
    var INITIAL_SETTINGS_FORM = Object.freeze({
      provider: "",
      model: "",
      maxTokens: "",
      thresholdRatio: 80,
      minimumReductionRatio: 20,
      retryCount: "2",
      retryDelay: "1",
      summaryTimeout: "180",
      summaryConcurrency: "2",
      summaryReasoningEffort: "auto",
      summaryCjkTokensPerChar: "0.75",
      idlePreset: "0",
      idleNonHumanWakeupEnabled: false,
      softCapMode: "default",
      softCapCustom: "",
      idleCustomMinutes: "",
      cachePreservePrefix: true,
      auditCoverageScope: "recent",
      pressureBreakerAction: "confirm",
      postCompactReinjectEnabled: true,
      postCompactReinjectExcludeGlobs: "",
      postCompactReinjectWorkspaceOverrides: "",
      observationMaskingEnabled: true,
      persistedOutputEnabled: true,
      microcompactEnabled: true,
      sessionMemoryMode: "jit",
      sessionMemoryMaxCalls: "8",
      contextCollapseEnabled: false,
      snipEnabled: true,
      archiveWarnMb: "512",
      maxVisibleAttachmentMb: "16",
      maxVisibleImagesCount: "24",
      windowFallback: "",
      windowProviderMap: "",
      allowWindowMapAboveAdapter: false,
      modelPoliciesRows: [],
      advancedOverridesText: ""
    });
    var FIELD_PARAM_SPECS = Object.freeze([
      ["cachePreservePrefix", "cachePreservePrefix", (v) => Boolean(v)],
      ["auditCoverageScope", "auditCoverageScope", (v) => v],
      ["summaryConcurrency", "summaryConcurrency", (v) => Number(v)],
      ["summaryReasoningEffort", "summaryReasoningEffort", (v) => v],
      ["summaryCjkTokensPerChar", "summaryCjkTokensPerChar", (v) => Math.round(Number(v) * 100) / 100],
      ["pressureBreakerAction", "pressureBreakerAction", (v) => v],
      ["postCompactReinjectEnabled", "postCompactReinjectEnabled", (v) => Boolean(v)],
      ["observationMaskingEnabled", "observationMaskingEnabled", (v) => Boolean(v)],
      ["persistedOutputEnabled", "persistedOutputEnabled", (v) => Boolean(v)],
      ["idleNonHumanWakeupEnabled", "idleNonHumanWakeupEnabled", Boolean],
      ["microcompactEnabled", "microcompactEnabled", (v) => Boolean(v)],
      ["sessionMemoryMode", "sessionMemoryMode", (v) => v],
      ["sessionMemoryMaxCalls", "sessionMemoryMaxCallsPerSession", (v) => Number(v)],
      ["contextCollapseEnabled", "contextCollapseEnabled", (v) => Boolean(v)],
      ["snipEnabled", "snipEnabled", (v) => Boolean(v)],
      ["archiveWarnMb", "archiveWarnBytes", (v) => Number(String(v).trim()) * MB],
      ["maxVisibleAttachmentMb", "maxVisibleAttachmentBytes", (v) => Number(String(v).trim()) * MB],
      ["maxVisibleImagesCount", "maxVisibleImages", (v) => Number(String(v).trim())],
      ["allowWindowMapAboveAdapter", "allowWindowMapAboveAdapter", Boolean]
    ]);
    var POLICY_SELECT_SPECS = Object.freeze([
      {
        key: "cachePreservePrefix",
        id: 'weave-cache-preserve-prefix',
        labelKey: "cachePreservePrefix",
        hintKey: "cachePreservePrefixHint",
        kind: "boolean",
        useHintId: true,
        clearButtonId: "weave-cache-preserve-prefix-clear",
        clearLabelKey: "cachePreservePrefixClear",
        onKey: "cachePreservePrefixOn",
        offKey: "cachePreservePrefixOff"
      },
      {
        key: "auditCoverageScope",
        id: 'weave-audit-coverage-scope',
        labelKey: "auditCoverageScope",
        hintKey: "auditCoverageScopeHint",
        kind: "enum",
        useHintId: true,
        values: AUDIT_COVERAGE_SCOPES,
        optionKeys: {
          recent: "auditCoverageScopeRecent",
          "span-new": "auditCoverageScopeSpanNew",
          all: "auditCoverageScopeAll"
        }
      },
      {
        key: "pressureBreakerAction",
        id: 'weave-pressure-breaker-action',
        labelKey: "pressureBreakerAction",
        hintKey: "pressureBreakerActionHint",
        kind: "enum",
        useHintId: false,
        values: PRESSURE_BREAKER_ACTIONS,
        optionKeys: { confirm: "pressureBreakerConfirm", degrade: "pressureBreakerDegrade", block: "pressureBreakerBlock" }
      },
      {
        key: "postCompactReinjectEnabled",
        id: 'weave-post-compact-reinject',
        labelKey: "postCompactReinject",
        hintKey: "postCompactReinjectHint",
        kind: "boolean",
        useHintId: false,
        onKey: "postCompactReinjectOn",
        offKey: "postCompactReinjectOff"
      },
      {
        key: "observationMaskingEnabled",
        id: 'weave-observation-masking',
        labelKey: "observationMasking",
        hintKey: "observationMaskingHint",
        kind: "boolean",
        useHintId: true,
        onKey: "observationMaskingOn",
        offKey: "observationMaskingOff"
      },
      {
        key: "persistedOutputEnabled",
        id: 'weave-persisted-output',
        labelKey: "persistedOutput",
        hintKey: "persistedOutputHint",
        kind: "boolean",
        useHintId: true,
        onKey: "persistedOutputOn",
        offKey: "persistedOutputOff"
      },
      {
        group: "preheat-idle",
        key: "microcompactEnabled",
        id: 'weave-microcompact',
        labelKey: "microcompact",
        hintKey: "microcompactHint",
        kind: "boolean",
        useHintId: true,
        onKey: "microcompactOn",
        offKey: "microcompactOff"
      },
      {
        key: "snipEnabled",
        id: 'weave-snip',
        labelKey: "snip",
        hintKey: "snipHint",
        kind: "boolean",
        useHintId: true,
        onKey: "snipOn",
        offKey: "snipOff"
      }
    ]);
    var ARCHIVE_NUMBER_FIELDS = Object.freeze([
      {
        key: "archiveWarnMb",
        id: 'weave-archive-warn-mb',
        dataField: "archiveWarnMb",
        min: 0,
        max: 102400,
        step: 1,
        labelKey: "archiveWarnMb",
        hintKey: "archiveWarnMbHint",
        hintId: "weave-archive-warn-mb-hint"
      },
      {
        key: "maxVisibleAttachmentMb",
        id: 'weave-max-visible-attachment-mb',
        dataField: "maxVisibleAttachmentMb",
        min: 0,
        max: 1024,
        step: 1,
        labelKey: "maxVisibleAttachmentMb",
        hintKey: "maxVisibleAttachmentMbHint",
        hintId: "weave-max-visible-attachment-mb-hint"
      },
      {
        key: "maxVisibleImagesCount",
        id: 'weave-max-visible-images',
        dataField: "maxVisibleImages",
        min: 0,
        max: 500,
        step: 1,
        labelKey: "maxVisibleImages",
        hintKey: "maxVisibleImagesHint",
        hintId: "weave-max-visible-images-hint"
      }
    ]);
    var CJK_WEIGHT_PRESETS = Object.freeze([
      ["0.75", "summaryCjkWeight075"],
      ["0.85", "summaryCjkWeight085"],
      ["1", "summaryCjkWeight10"],
      ["1.25", "summaryCjkWeight125"]
    ]);
    var SERVER_SYNC_DEFAULTS = Object.freeze([
      ["observationMaskingEnabled", true],
      ["persistedOutputEnabled", true],
      ["microcompactEnabled", true],
      ["idleNonHumanWakeupEnabled", false],
      ["contextCollapseEnabled", false],
      ["snipEnabled", true]
    ]);

    // lib/locale.js
    function normalizeLocaleTag(raw) {
      if (typeof raw !== "string") return null;
      const tag = raw.trim().toLowerCase();
      if (!tag) return null;
      if (tag === "zh" || tag.startsWith("zh-") || tag.startsWith("zh_")) return "zh";
      if (tag === "en" || tag.startsWith("en-") || tag.startsWith("en_")) return "en";
      return null;
    }
    function resolveUiLocale({ locale, language, hostLocale } = {}) {
      const explicit = normalizeLocaleTag(locale);
      if (explicit) return explicit;
      const configured = normalizeLocaleTag(language);
      if (configured) return configured;
      const host = normalizeLocaleTag(hostLocale);
      if (host) return host;
      return "zh";
    }

    // lib/client/rpc.js
    var clientLocale = "zh";
    function setClientLocale(locale) {
      clientLocale = resolveUiLocale({ locale });
    }
    function buildRpcHeaders() {
      const headers = { "content-type": "application/json" };
      const raw = typeof globalThis.__WEAVE_RPC_TOKEN__ === "string" && globalThis.__WEAVE_RPC_TOKEN__.trim() || typeof window !== "undefined" && window !== null && typeof window.__WEAVE_RPC_TOKEN__ === "string" && window.__WEAVE_RPC_TOKEN__.trim() || "";
      if (raw) headers["x-weave-rpc-token"] = raw;
      return headers;
    }
    async function rpc(method, params, signal) {
      const activeLocale = typeof clientLocale === "string" ? clientLocale : null;
      const mergedParams = params === void 0 ? activeLocale ? { locale: activeLocale } : void 0 : activeLocale && params && typeof params === "object" && !Array.isArray(params) && params.locale === void 0 ? { ...params, locale: activeLocale } : params;
      const response = await fetch(RPC_PATH, {
        method: "POST",
        headers: buildRpcHeaders(),
        credentials: "same-origin",
        body: JSON.stringify(mergedParams === void 0 ? { method } : { method, params: mergedParams }),
        ...signal === void 0 ? {} : { signal }
      });
      if ((response.status === 401 || response.status === 403) && !buildRpcHeaders()["x-weave-rpc-token"]) {
        throw new Error(
          activeLocale === "zh" ? "Weave 是在当前页面加载后启用的，请重新加载 DSH 窗口以初始化设置认证。" : "Weave was enabled after this page loaded. Reload the DSH window to initialize settings authentication."
        );
      }
      const text = await response.text();
      let payload = null;
      try {
        payload = text === "" ? null : JSON.parse(text);
      } catch {
        throw new Error("host returned non-JSON (HTTP ".concat(response.status, ")"));
      }
      if (payload === null || payload.ok !== true) {
        const error = new Error(payload?.error?.message ?? "HTTP ".concat(response.status));
        error.code = payload?.error?.code;
        throw error;
      }
      return payload.value;
    }
    function formatTemplate(template, vars) {
      let text = String(template ?? "");
      if (!vars || typeof vars !== "object") return text;
      for (const [key, value] of Object.entries(vars)) {
        text = text.replaceAll("{".concat(key, "}"), String(value ?? ""));
      }
      return text;
    }
    function formatElapsed(ms) {
      const total = Math.max(0, Math.floor((Number(ms) || 0) / 1e3));
      if (total < 60) return "".concat(total, "s");
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor(total % 3600 / 60);
      const seconds = total % 60;
      const pad = (n) => String(n).padStart(2, "0");
      return hours > 0 ? "".concat(hours, ":").concat(pad(minutes), ":").concat(pad(seconds)) : "".concat(minutes, ":").concat(pad(seconds));
    }
    function formatTokens(value) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) return "";
      if (n >= 1e6) return "".concat((n / 1e6).toFixed(2).replace(/\.?0+$/, ""), "M");
      if (n >= 1e4) return "".concat(Math.round(n / 1e3), "k");
      if (n >= 1e3) return "".concat((n / 1e3).toFixed(1).replace(/\.0$/, ""), "k");
      return String(Math.round(n));
    }
    function formatTokensHigherPrecision(n) {
      if (n >= 1e6) return "".concat((n / 1e6).toFixed(3).replace(/\.?0+$/, ""), "M");
      if (n >= 1e3) return "".concat((n / 1e3).toFixed(1).replace(/\.0$/, ""), "k");
      return String(Math.round(n));
    }
    function formatTokenDeltaText(tr, beforeTokens, currentTokens) {
      const beforeNum = Number(beforeTokens);
      const currentNum = Number(currentTokens);
      if (!beforeTokens || !currentTokens || !Number.isFinite(beforeNum) || !Number.isFinite(currentNum)) {
        return "";
      }
      if (beforeNum === currentNum) {
        return formatTemplate(tr('tokenSingle'), { before: formatTokens(beforeNum) });
      }
      let beforeLabel = formatTokens(beforeNum);
      let currentLabel = formatTokens(currentNum);
      if (beforeLabel === currentLabel) {
        beforeLabel = formatTokensHigherPrecision(beforeNum);
        currentLabel = formatTokensHigherPrecision(currentNum);
      }
      if (beforeLabel === currentLabel) {
        const beforeInt = Math.round(beforeNum);
        const currentInt = Math.round(currentNum);
        if (beforeInt === currentInt) {
          return formatTemplate(tr('tokenSingle'), { before: formatTokens(beforeNum) });
        }
        beforeLabel = String(beforeInt);
        currentLabel = String(currentInt);
      }
      return formatTemplate(tr('tokenDelta'), { before: beforeLabel, current: currentLabel });
    }
    var DISMISSED_BACKUP_STORAGE_KEY = "dsh-compaction-weave:dismissed-backup-keys:v1";
    var MAX_DISMISSED_BACKUP_ENTRIES = 128;
    var DISMISSED_BILI_STORAGE_KEY = "dsh-compaction-weave:dismissed-bili-sessions:v1";
    var MAX_DISMISSED_BILI_ENTRIES = 128;
    var DISMISSED_ARCHIVE_WARN_STORAGE_KEY = "dsh-compaction-weave:dismissed-archive-warn-key:v1";
    function readDismissedArchiveWarnKey() {
      const store = getSafeLocalStorage();
      if (!store) return "";
      try {
        const raw = store.getItem(DISMISSED_ARCHIVE_WARN_STORAGE_KEY);
        return typeof raw === "string" ? raw : "";
      } catch {
        return "";
      }
    }
    function writeDismissedArchiveWarnKey(key) {
      if (typeof key !== "string" || !key) return;
      const store = getSafeLocalStorage();
      if (!store) return;
      try {
        store.setItem(DISMISSED_ARCHIVE_WARN_STORAGE_KEY, key);
      } catch {
      }
    }
    function getSafeLocalStorage() {
      try {
        const store = globalThis?.localStorage ?? (typeof window !== "undefined" ? window?.localStorage : null);
        if (!store || typeof store.getItem !== "function" || typeof store.setItem !== "function") return null;
        return store;
      } catch {
        return null;
      }
    }
    function isDshGoIslandContext() {
      const hash = globalThis?.location?.hash ?? (typeof window !== "undefined" ? window?.location?.hash : "");
      return /(?:^#|[#&])dsh-go-island=/.test(String(hash || ""));
    }
    function readDismissedBackupMap(store) {
      if (!store) return {};
      try {
        const raw = store.getItem(DISMISSED_BACKUP_STORAGE_KEY);
        if (typeof raw !== "string" || !raw) return {};
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const out = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof k === "string" && k && typeof v === "string" && v) {
            out[k] = v;
          }
        }
        return out;
      } catch {
        return {};
      }
    }
    function writeDismissedBackupMap(store, map) {
      if (!store) return;
      try {
        const entries = Object.entries(map);
        const bounded = entries.length > MAX_DISMISSED_BACKUP_ENTRIES ? Object.fromEntries(entries.slice(-MAX_DISMISSED_BACKUP_ENTRIES)) : map;
        store.setItem(DISMISSED_BACKUP_STORAGE_KEY, JSON.stringify(bounded));
      } catch {
      }
    }
    function readDismissedBackupKey(sessionId) {
      if (typeof sessionId !== "string" || !sessionId) return "";
      const map = readDismissedBackupMap(getSafeLocalStorage());
      return typeof map[sessionId] === "string" ? map[sessionId] : "";
    }
    function writeDismissedBackupKey(sessionId, key) {
      if (typeof sessionId !== "string" || !sessionId || typeof key !== "string" || !key) return;
      const store = getSafeLocalStorage();
      if (!store) return;
      const map = readDismissedBackupMap(store);
      if (Object.hasOwn(map, sessionId)) delete map[sessionId];
      map[sessionId] = key;
      writeDismissedBackupMap(store, map);
    }
    function clearDismissedBackupKey(sessionId) {
      if (typeof sessionId !== "string" || !sessionId) return;
      const store = getSafeLocalStorage();
      if (!store) return;
      const map = readDismissedBackupMap(store);
      if (!Object.hasOwn(map, sessionId)) return;
      delete map[sessionId];
      writeDismissedBackupMap(store, map);
    }
    function readDismissedBiliMap(store) {
      if (!store) return {};
      try {
        const raw = store.getItem(DISMISSED_BILI_STORAGE_KEY);
        if (typeof raw !== "string" || !raw) return {};
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const out = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof k === "string" && k && v === true) {
            out[k] = true;
          }
        }
        return out;
      } catch {
        return {};
      }
    }
    function readDismissedBiliSession(sessionId) {
      if (typeof sessionId !== "string" || !sessionId) return false;
      const map = readDismissedBiliMap(getSafeLocalStorage());
      return map[sessionId] === true;
    }
    function writeDismissedBiliSession(sessionId) {
      if (typeof sessionId !== "string" || !sessionId) return;
      const store = getSafeLocalStorage();
      if (!store) return;
      try {
        const map = readDismissedBiliMap(store);
        if (Object.hasOwn(map, sessionId)) delete map[sessionId];
        map[sessionId] = true;
        const entries = Object.entries(map);
        const bounded = entries.length > MAX_DISMISSED_BILI_ENTRIES ? Object.fromEntries(entries.slice(-MAX_DISMISSED_BILI_ENTRIES)) : map;
        store.setItem(DISMISSED_BILI_STORAGE_KEY, JSON.stringify(bounded));
      } catch {
      }
    }
    function formatBytes(value) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) return "0 B";
      if (n >= 1024 * 1024 * 1024) return "".concat((n / (1024 * 1024 * 1024)).toFixed(2).replace(/\.?0+$/, ""), " GiB");
      if (n >= 1024 * 1024) return "".concat((n / (1024 * 1024)).toFixed(1).replace(/\.0$/, ""), " MiB");
      if (n >= 1024) return "".concat((n / 1024).toFixed(1).replace(/\.0$/, ""), " KiB");
      return "".concat(Math.round(n), " B");
    }
    function formatLocalShortTime(value) {
      if (typeof value !== "string" || !value) return null;
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return null;
      const pad = (n) => String(n).padStart(2, "0");
      return "".concat(pad(date.getMonth() + 1), "-").concat(pad(date.getDate()), " ").concat(pad(date.getHours()), ":").concat(pad(date.getMinutes()));
    }
    function formatStreamMs(ms) {
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "0ms";
      return ms < 1e3 ? "".concat(Math.round(ms), "ms") : "".concat((ms / 1e3).toFixed(1), "s");
    }
    async function copyTextToClipboard(text) {
      if (!text) return false;
      try {
        const clipboard = globalThis.navigator?.clipboard;
        if (clipboard && typeof clipboard.writeText === "function") {
          await clipboard.writeText(text);
          return true;
        }
      } catch {
      }
      return false;
    }

    // lib/client/status.js
    function positiveInt(value) {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
    }
    function nonNegativeInt(value) {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    }
    function nullableNonNegativeInt(value) {
      if (value === null || value === void 0 || value === "") return null;
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
    }
    function clampPercent(value) {
      if (value === null || value === void 0 || value === "") return null;
      const n = Number(value);
      if (!Number.isFinite(n)) return null;
      return Math.min(100, Math.max(0, Math.round(n)));
    }
    var SAFE_RETRY_CODE_RE = /^[A-Za-z0-9_.-]{1,80}$/;
    var RETRY_SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b|-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}/i;
    var RETRY_SECRET_PREFIX_RE = /(?:^|[_.-])(?:sk-|gh[pousr]_|(?:AKIA|ASIA)[0-9A-Z]{4,})|-{5}BEGIN [A-Z0-9 _]*PRIVATE[_ ]KEY(?:-{5})?/i;
    var GENERIC_RETRY_CODES = /* @__PURE__ */ new Set([
      "Error",
      "TypeError",
      "RangeError",
      "SyntaxError",
      "ReferenceError",
      "URIError",
      "EvalError",
      "AggregateError",
      "ERROR",
      "UNKNOWN"
    ]);
    function normalizeRetryReasonCode(value) {
      if (typeof value !== "string") return null;
      const trimmed = value.trim();
      if (!trimmed || !SAFE_RETRY_CODE_RE.test(trimmed) || RETRY_SECRET_RE.test(trimmed) || RETRY_SECRET_PREFIX_RE.test(trimmed) || GENERIC_RETRY_CODES.has(trimmed)) {
        return null;
      }
      return trimmed;
    }
    var EMPTY_STATUS = Object.freeze({
      active: false,
      runId: null,
      seq: 0,
      sessionId: "",
      trigger: null,
      phase: "idle",
      turn: null,
      startedAt: null,
      updatedAt: null,
      finishedAt: null,
      elapsedMs: 0,
      overallPercent: null,
      overallProcessedTokens: null,
      overallTotalTokens: null,
      overallProcessedNodes: null,
      overallTotalNodes: null,
      waveIndex: null,
      waveTotal: null,
      chunkIndex: null,
      chunkTotal: null,
      pageIndex: null,
      pageTotal: null,
      attempt: null,
      maxAttempts: null,
      retryReasonCode: null,
      auditFallbackCount: null,
      beforeTokens: null,
      currentTokens: null,
      targetTokens: null,
      maskedCount: 0,
      maskedTokensSaved: 0,
      auxInputTokens: null,
      auxReasoningTokens: null,
      auxCacheReadTokens: null,
      auxCacheWriteTokens: null,
      reinjectBytes: null,
      reinjectFiles: null,
      effectiveReinjectMaxBytes: null,
      summaryModel: null,
      cancellable: false,
      concurrency: null,
      activeWorkers: null,
      rateLimited: false,
      stream: null,
      messageKey: null,
      messageParams: null,
      message: null,
      error: null,
      bili: null,
      biliConflict: null,
      archiveWarning: null,
      backup: null,
      resumable: null,
      sessionMemory: null,
      slowCompactionNudge: null,
      breaker: null,
      stopped: false,
      breakerBypassed: false,
      pressureBreakerAction: "confirm",
      lastFailureCode: null,
      lastDiagnosticId: null,
      lastDiagnosticPath: null,
      pluginVersion: null,
      engineActive: true,
      engineInactiveReason: null,
      canSkipOnce: false,
      skipOnceArmed: false,
      canResetWindow: false
    });
    function normalizeError(raw) {
      if (!raw) return null;
      if (typeof raw === "string") return raw ? { code: null, message: raw } : null;
      if (typeof raw === "object") {
        const message = typeof raw.message === "string" ? raw.message : "";
        const code = typeof raw.code === "string" && raw.code ? raw.code : null;
        if (!message && !code) return null;
        return { code, message: message || code };
      }
      return null;
    }
    function normalizeBili(raw) {
      if (!raw || typeof raw !== "object") return null;
      return {
        detected: raw.detected === true,
        variant: typeof raw.variant === "string" && raw.variant ? raw.variant : null,
        strategy: raw.strategy === "fold-adopt" || raw.strategy === "proxy-raw-rolling" || raw.strategy === "local-repair" ? raw.strategy : null,
        surfaceNodeCount: nonNegativeInt(raw.surfaceNodeCount),
        estimatedSurfaceTokens: nonNegativeInt(raw.estimatedSurfaceTokens),
        foldBlockCount: nonNegativeInt(raw.foldBlockCount),
        biliToolCount: nonNegativeInt(raw.biliToolCount),
        hasBrokenToolPairing: raw.hasBrokenToolPairing === true,
        canConvert: raw.canConvert !== false,
        needsBackup: raw.needsBackup !== false,
        hasOpenTurn: raw.hasOpenTurn === true,
        reasons: Array.isArray(raw.reasons) ? raw.reasons.filter((r) => typeof r === "string") : []
      };
    }
    function normalizeBiliConflict(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.detected !== true) return null;
      const activePlugin = raw.activePlugin === true || raw.kind === "active_plugin" || raw.kind === "both";
      const proxyResidue = raw.proxyResidue === true || raw.kind === "proxy_residue" || raw.kind === "both";
      const kind = activePlugin && proxyResidue ? "both" : activePlugin ? "active_plugin" : proxyResidue ? "proxy_residue" : ["active_plugin", "proxy_residue", "both"].includes(raw.kind) ? raw.kind : null;
      if (!kind) return null;
      const signals = Array.isArray(raw.signals) ? [...new Set(raw.signals.filter((s) => typeof s === "string" && /^[a-z0-9_.-]{1,64}$/i.test(s)))].slice(0, 12) : [];
      return {
        detected: true,
        kind,
        activePlugin,
        proxyResidue,
        signals,
        restartRecommended: raw.restartRecommended !== false,
        lastSignalAt: typeof raw.lastSignalAt === "string" && raw.lastSignalAt ? raw.lastSignalAt : null,
        lastSignalCode: typeof raw.lastSignalCode === "string" && raw.lastSignalCode ? raw.lastSignalCode : null
      };
    }
    function biliConflictChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return a.detected !== b.detected || a.kind !== b.kind || a.activePlugin !== b.activePlugin || a.proxyResidue !== b.proxyResidue || a.lastSignalAt !== b.lastSignalAt || a.lastSignalCode !== b.lastSignalCode || (Array.isArray(a.signals) ? a.signals.join(",") : "") !== (Array.isArray(b.signals) ? b.signals.join(",") : "");
    }
    function normalizeArchiveWarning(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.warnExceeded !== true) return null;
      const totalBytes = nullableNonNegativeInt(raw.totalBytes);
      const warnBytes = nullableNonNegativeInt(raw.warnBytes);
      if (totalBytes === null || warnBytes === null || warnBytes <= 0 || totalBytes < warnBytes) return null;
      return {
        warnExceeded: true,
        totalBytes,
        warnBytes,
        legacyPlainSpanCount: nonNegativeInt(raw.legacyPlainSpanCount)
      };
    }
    function archiveWarningChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return a.warnExceeded !== b.warnExceeded || a.totalBytes !== b.totalBytes || a.warnBytes !== b.warnBytes || a.legacyPlainSpanCount !== b.legacyPlainSpanCount;
    }
    function normalizeArchiveStorage(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const warnBytes = nullableNonNegativeInt(raw.warnBytes) ?? 512 * 1024 * 1024;
      const totalBytes = nonNegativeInt(raw.totalBytes);
      return {
        totalBytes,
        backupBytes: nonNegativeInt(raw.backupBytes),
        sessionCount: nonNegativeInt(raw.sessionCount),
        spanCount: nonNegativeInt(raw.spanCount),
        legacyPlainSpanCount: nonNegativeInt(raw.legacyPlainSpanCount),
        legacyPlainSpanBytes: nonNegativeInt(raw.legacyPlainSpanBytes),
        orphanProbeAvailable: raw.orphanProbeAvailable === true,
        orphanSessionCount: nonNegativeInt(raw.orphanSessionCount),
        orphanBytes: nonNegativeInt(raw.orphanBytes),
        ambiguousSessionCount: nonNegativeInt(raw.ambiguousSessionCount),
        warnBytes,
        warnExceeded: raw.warnExceeded === true || warnBytes > 0 && totalBytes >= warnBytes
      };
    }
    function normalizeBackupItem(raw) {
      if (!raw || typeof raw !== "object") return null;
      const backupId = typeof raw.backupId === "string" && raw.backupId ? raw.backupId : null;
      if (!backupId) return null;
      return {
        backupId,
        createdAt: typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : null,
        bytes: nullableNonNegativeInt(raw.bytes),
        eventCount: nullableNonNegativeInt(raw.eventCount),
        surfaceNodeCount: nullableNonNegativeInt(raw.surfaceNodeCount),
        reason: typeof raw.reason === "string" && raw.reason ? raw.reason : null,
        isBaseline: raw.isBaseline === true,
        snapshotOnly: raw.snapshotOnly === true,
        backupPath: typeof raw.backupPath === "string" && raw.backupPath ? raw.backupPath : null
      };
    }
    function normalizeBackup(raw) {
      if (!raw || typeof raw !== "object") return null;
      const pending = raw.pendingRestore && typeof raw.pendingRestore === "object" ? {
        backupId: typeof raw.pendingRestore.backupId === "string" ? raw.pendingRestore.backupId : "",
        backupPath: typeof raw.pendingRestore.backupPath === "string" ? raw.pendingRestore.backupPath : null,
        targetPath: typeof raw.pendingRestore.targetPath === "string" ? raw.pendingRestore.targetPath : null
      } : null;
      const items = Array.isArray(raw.items) ? raw.items.map(normalizeBackupItem).filter(Boolean) : [];
      return {
        count: nonNegativeInt(raw.count),
        restoreUnsupported: raw.restoreUnsupported === true,
        originalBackupId: typeof raw.originalBackupId === "string" && raw.originalBackupId ? raw.originalBackupId : null,
        latestBackupId: typeof raw.latestBackupId === "string" && raw.latestBackupId ? raw.latestBackupId : null,
        backupPath: typeof raw.backupPath === "string" && raw.backupPath ? raw.backupPath : null,
        createdAt: typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : null,
        pendingRestore: pending && pending.backupId ? pending : null,
        items
      };
    }
    function normalizeStream(raw) {
      if (!raw || typeof raw !== "object") return null;
      return {
        chunks: nonNegativeInt(raw.chunks),
        textChars: nonNegativeInt(raw.textChars),
        reasoningChars: nonNegativeInt(raw.reasoningChars),
        firstChunkMs: raw.firstChunkMs === null || raw.firstChunkMs === void 0 ? null : nonNegativeInt(raw.firstChunkMs),
        idleMs: raw.idleMs === null || raw.idleMs === void 0 ? null : nonNegativeInt(raw.idleMs)
      };
    }
    function normalizeResumable(raw, stopped) {
      if (!raw || typeof raw !== "object") return null;
      const jobId = typeof raw.jobId === "string" && raw.jobId ? raw.jobId : null;
      if (!jobId) return null;
      const status = typeof raw.status === "string" && raw.status ? raw.status : null;
      if (status === "running") return null;
      return {
        jobId,
        trigger: typeof raw.trigger === "string" && raw.trigger ? raw.trigger : null,
        status,
        interruptReason: typeof raw.interruptReason === "string" && raw.interruptReason ? raw.interruptReason : null,
        overallPercent: clampPercent(raw.overallPercent),
        completedChunks: nonNegativeInt(raw.completedChunks),
        remainingNodes: nonNegativeInt(raw.remainingNodes),
        remainingTokens: nullableNonNegativeInt(raw.remainingTokens),
        initialTotalTokens: nullableNonNegativeInt(raw.initialTotalTokens),
        completedTokens: nullableNonNegativeInt(raw.completedTokens),
        updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : null,
        canAutoResume: !stopped && raw.canAutoResume === true,
        lastErrorCode: typeof raw.lastErrorCode === "string" && raw.lastErrorCode ? raw.lastErrorCode : null,
        lastErrorMessage: typeof raw.lastErrorMessage === "string" && raw.lastErrorMessage ? raw.lastErrorMessage : null,
        verificationState: raw.verificationState ?? null,
        sourceChanged: raw.sourceChanged === true,
        orphanedPending: raw.orphanedPending === true,
        discardOnly: raw.orphanedPending === true && raw.discardOnly !== false,
        seqRange: Array.isArray(raw.seqRange) && raw.seqRange.length === 2 && Number.isSafeInteger(raw.seqRange[0]) && Number.isSafeInteger(raw.seqRange[1]) ? [raw.seqRange[0], raw.seqRange[1]] : null
      };
    }
    function normalizeBreaker(raw, root) {
      const hasObject = raw && typeof raw === "object";
      const src = hasObject ? raw : root;
      const stopped = Boolean(hasObject ? src.stopped === true : root?.stopped === true);
      const failures = hasObject ? nonNegativeInt(src.failures) : nonNegativeInt(root?.failures);
      const breakerBypassed = Boolean(
        hasObject ? src.breakerBypassed === true || root?.breakerBypassed === true : root?.breakerBypassed === true
      );
      const actionRaw = hasObject && PRESSURE_BREAKER_ACTIONS.includes(src.pressureBreakerAction) ? src.pressureBreakerAction : PRESSURE_BREAKER_ACTIONS.includes(root?.pressureBreakerAction) ? root.pressureBreakerAction : "confirm";
      const lastFailureCode = typeof (hasObject ? src.lastFailureCode : void 0) === "string" && src.lastFailureCode ? src.lastFailureCode : typeof root?.lastFailureCode === "string" && root.lastFailureCode ? root.lastFailureCode : null;
      const lastDiagnosticId = typeof (hasObject ? src.lastDiagnosticId : void 0) === "string" && src.lastDiagnosticId ? src.lastDiagnosticId : typeof root?.lastDiagnosticId === "string" && root.lastDiagnosticId ? root.lastDiagnosticId : null;
      const lastDiagnosticPath = typeof (hasObject ? src.lastDiagnosticPath : void 0) === "string" && src.lastDiagnosticPath ? src.lastDiagnosticPath : typeof root?.lastDiagnosticPath === "string" && root.lastDiagnosticPath ? root.lastDiagnosticPath : null;
      const breaker = hasObject ? {
        stopped,
        failures,
        breakerBypassed,
        pressureBreakerAction: actionRaw,
        lastFailureCode,
        lastDiagnosticId,
        lastDiagnosticPath
      } : null;
      return {
        breaker,
        stopped,
        breakerBypassed,
        pressureBreakerAction: actionRaw,
        lastFailureCode,
        lastDiagnosticId,
        lastDiagnosticPath
      };
    }
    function normalizeSessionMemory(raw) {
      if (!raw || typeof raw !== "object") return null;
      const mode = SESSION_MEMORY_MODES.includes(raw.mode) ? raw.mode : raw.enabled === true ? "continuous" : "off";
      return {
        mode,
        enabled: mode !== "off",
        ready: raw.ready === true,
        updating: raw.updating === true,
        coveredNodes: nonNegativeInt(raw.coveredNodes),
        coveredThroughSeq: nullableNonNegativeInt(raw.coveredThroughSeq),
        updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : null,
        callsUsed: nonNegativeInt(raw.callsUsed),
        totalCallsUsed: nonNegativeInt(raw.totalCallsUsed ?? raw.callsUsed),
        maxCalls: nonNegativeInt(raw.maxCalls)
      };
    }
    function normalizeSlowCompactionNudge(raw) {
      if (!raw || typeof raw !== "object") return null;
      const elapsedMs = nonNegativeInt(raw.elapsedMs);
      if (elapsedMs <= 12e3) return null;
      const elapsedSec = typeof raw.elapsedSec === "string" && raw.elapsedSec ? raw.elapsedSec : elapsedMs >= 13e3 ? String(Math.round(elapsedMs / 1e3)) : (elapsedMs / 1e3).toFixed(1);
      return { elapsedMs, elapsedSec };
    }
    function normalizeStatus(value) {
      if (!value || typeof value !== "object") return EMPTY_STATUS;
      const active = value.active === true;
      const rawPhase = typeof value.phase === "string" && value.phase ? value.phase : active ? "summarizing" : "idle";
      const br = normalizeBreaker(value.breaker, value);
      return {
        active,
        runId: typeof value.runId === "string" && value.runId ? value.runId : null,
        seq: nonNegativeInt(value.seq),
        sessionId: typeof value.sessionId === "string" ? value.sessionId : "",
        trigger: typeof value.trigger === "string" && value.trigger ? value.trigger : null,
        phase: rawPhase,
        turn: value.turn === null || value.turn === void 0 ? null : Number(value.turn),
        startedAt: typeof value.startedAt === "number" && Number.isFinite(value.startedAt) ? value.startedAt : null,
        updatedAt: typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : null,
        finishedAt: typeof value.finishedAt === "number" && Number.isFinite(value.finishedAt) ? value.finishedAt : null,
        elapsedMs: nonNegativeInt(value.elapsedMs),
        overallPercent: clampPercent(value.overallPercent),
        overallProcessedTokens: nullableNonNegativeInt(value.overallProcessedTokens),
        overallTotalTokens: nullableNonNegativeInt(value.overallTotalTokens),
        overallProcessedNodes: nullableNonNegativeInt(value.overallProcessedNodes),
        overallTotalNodes: nullableNonNegativeInt(value.overallTotalNodes),
        waveIndex: positiveInt(value.waveIndex),
        waveTotal: positiveInt(value.waveTotal),
        chunkIndex: positiveInt(value.chunkIndex),
        chunkTotal: positiveInt(value.chunkTotal),
        pageIndex: positiveInt(value.pageIndex),
        pageTotal: positiveInt(value.pageTotal),
        attempt: positiveInt(value.attempt),
        maxAttempts: positiveInt(value.maxAttempts),
        retryReasonCode: normalizeRetryReasonCode(value.retryReasonCode),
        auditFallbackCount: positiveInt(value.auditFallbackCount),
        beforeTokens: positiveInt(value.beforeTokens),
        currentTokens: positiveInt(value.currentTokens),
        targetTokens: positiveInt(value.targetTokens),
        maskedCount: nonNegativeInt(value.maskedCount),
        maskedTokensSaved: nonNegativeInt(value.maskedTokensSaved),
        auxInputTokens: nullableNonNegativeInt(value.auxInputTokens),
        auxReasoningTokens: nullableNonNegativeInt(value.auxReasoningTokens),
        auxCacheReadTokens: nullableNonNegativeInt(value.auxCacheReadTokens),
        auxCacheWriteTokens: nullableNonNegativeInt(value.auxCacheWriteTokens),
        reinjectBytes: nullableNonNegativeInt(value.reinjectBytes),
        reinjectFiles: nullableNonNegativeInt(value.reinjectFiles),
        effectiveReinjectMaxBytes: nullableNonNegativeInt(value.effectiveReinjectMaxBytes),
        summaryModel: typeof value.summaryModel === "string" && value.summaryModel ? value.summaryModel : null,
        cancellable: Boolean(value.cancellable),
        concurrency: positiveInt(value.concurrency),
        activeWorkers: nullableNonNegativeInt(value.activeWorkers),
        rateLimited: Boolean(value.rateLimited),
        stream: normalizeStream(value.stream),
        messageKey: typeof value.messageKey === "string" && value.messageKey ? value.messageKey : null,
        messageParams: value.messageParams && typeof value.messageParams === "object" ? value.messageParams : null,
        message: typeof value.message === "string" && value.message ? value.message : null,
        error: normalizeError(value.error),
        bili: normalizeBili(value.bili),
        biliConflict: normalizeBiliConflict(value.biliConflict),
        archiveWarning: normalizeArchiveWarning(value.archiveWarning),
        backup: normalizeBackup(value.backup),
        resumable: normalizeResumable(value.resumable, br.stopped),
        sessionMemory: normalizeSessionMemory(value.sessionMemory),
        slowCompactionNudge: normalizeSlowCompactionNudge(value.slowCompactionNudge),
        breaker: br.breaker,
        stopped: br.stopped,
        breakerBypassed: br.breakerBypassed,
        pressureBreakerAction: br.pressureBreakerAction,
        lastFailureCode: br.lastFailureCode,
        lastDiagnosticId: br.lastDiagnosticId,
        lastDiagnosticPath: br.lastDiagnosticPath,
        pluginVersion: typeof value.pluginVersion === "string" && value.pluginVersion ? value.pluginVersion : null,
        engineActive: value.engineActive === false ? false : true,
        engineInactiveReason: typeof value.engineInactiveReason === "string" && value.engineInactiveReason ? value.engineInactiveReason : null,
        canSkipOnce: value.canSkipOnce === true,
        skipOnceArmed: value.skipOnceArmed === true,
        canResetWindow: value.canResetWindow === true
      };
    }
    function sessionMemoryChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return a.mode !== b.mode || a.enabled !== b.enabled || a.ready !== b.ready || a.updating !== b.updating || a.coveredNodes !== b.coveredNodes || a.coveredThroughSeq !== b.coveredThroughSeq || a.updatedAt !== b.updatedAt || a.callsUsed !== b.callsUsed || a.totalCallsUsed !== b.totalCallsUsed || a.maxCalls !== b.maxCalls;
    }
    function slowNudgeChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return a.elapsedMs !== b.elapsedMs || a.elapsedSec !== b.elapsedSec;
    }
    function resumableChanged(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return a.jobId !== b.jobId || a.trigger !== b.trigger || a.status !== b.status || a.interruptReason !== b.interruptReason || a.overallPercent !== b.overallPercent || a.completedChunks !== b.completedChunks || a.remainingNodes !== b.remainingNodes || a.remainingTokens !== b.remainingTokens || a.initialTotalTokens !== b.initialTotalTokens || a.completedTokens !== b.completedTokens || a.updatedAt !== b.updatedAt || a.canAutoResume !== b.canAutoResume || a.lastErrorCode !== b.lastErrorCode || a.lastErrorMessage !== b.lastErrorMessage || a.verificationState !== b.verificationState || a.sourceChanged !== b.sourceChanged || a.orphanedPending !== b.orphanedPending || a.discardOnly !== b.discardOnly || (a.seqRange?.[0] ?? null) !== (b.seqRange?.[0] ?? null) || (a.seqRange?.[1] ?? null) !== (b.seqRange?.[1] ?? null);
    }
    function backupItemsChanged(aItems, bItems) {
      const listA = Array.isArray(aItems) ? aItems : [];
      const listB = Array.isArray(bItems) ? bItems : [];
      if (listA.length !== listB.length) return true;
      for (let i = 0; i < listA.length; i += 1) {
        const x = listA[i];
        const y = listB[i];
        if (x.backupId !== y.backupId || x.isBaseline !== y.isBaseline || x.snapshotOnly !== y.snapshotOnly || x.surfaceNodeCount !== y.surfaceNodeCount || x.eventCount !== y.eventCount || x.backupPath !== y.backupPath || x.createdAt !== y.createdAt) {
          return true;
        }
      }
      return false;
    }
    function messageParamsChanged(a, b) {
      if (a === b) return false;
      if (!a || !b || typeof a !== "object" || typeof b !== "object") return true;
      const aKeys = Object.keys(a);
      const bKeys = Object.keys(b);
      if (aKeys.length !== bKeys.length) return true;
      for (const k of aKeys) {
        if (!Object.hasOwn(b, k) || a[k] !== b[k]) return true;
      }
      return false;
    }
    function statusChanged(a, b) {
      if (a.active !== b.active || a.phase !== b.phase || a.runId !== b.runId || a.seq !== b.seq || a.trigger !== b.trigger || a.engineActive !== b.engineActive || a.engineInactiveReason !== b.engineInactiveReason) return true;
      if (a.active && Math.floor(a.elapsedMs / 500) !== Math.floor(b.elapsedMs / 500)) return true;
      if (a.overallPercent !== b.overallPercent || a.overallProcessedTokens !== b.overallProcessedTokens || a.overallTotalTokens !== b.overallTotalTokens || a.overallProcessedNodes !== b.overallProcessedNodes || a.overallTotalNodes !== b.overallTotalNodes || a.waveIndex !== b.waveIndex || a.waveTotal !== b.waveTotal || a.chunkIndex !== b.chunkIndex || a.chunkTotal !== b.chunkTotal || a.pageIndex !== b.pageIndex || a.pageTotal !== b.pageTotal || a.attempt !== b.attempt || a.maxAttempts !== b.maxAttempts || a.retryReasonCode !== b.retryReasonCode || a.auditFallbackCount !== b.auditFallbackCount || a.beforeTokens !== b.beforeTokens || a.currentTokens !== b.currentTokens || a.targetTokens !== b.targetTokens || a.maskedCount !== b.maskedCount || a.maskedTokensSaved !== b.maskedTokensSaved || a.auxInputTokens !== b.auxInputTokens || a.auxReasoningTokens !== b.auxReasoningTokens || a.auxCacheReadTokens !== b.auxCacheReadTokens || a.auxCacheWriteTokens !== b.auxCacheWriteTokens || a.reinjectBytes !== b.reinjectBytes || a.reinjectFiles !== b.reinjectFiles || a.effectiveReinjectMaxBytes !== b.effectiveReinjectMaxBytes || a.summaryModel !== b.summaryModel || a.messageKey !== b.messageKey || messageParamsChanged(a.messageParams, b.messageParams) || a.message !== b.message || a.cancellable !== b.cancellable || a.concurrency !== b.concurrency || a.activeWorkers !== b.activeWorkers || a.rateLimited !== b.rateLimited || a.finishedAt !== b.finishedAt) return true;
      if ((a.stream?.chunks ?? -1) !== (b.stream?.chunks ?? -1) || (a.stream?.textChars ?? -1) !== (b.stream?.textChars ?? -1) || (a.stream?.reasoningChars ?? -1) !== (b.stream?.reasoningChars ?? -1) || (a.stream?.firstChunkMs ?? -1) !== (b.stream?.firstChunkMs ?? -1) || (a.stream?.idleMs ?? -1) !== (b.stream?.idleMs ?? -1)) return true;
      if ((a.error?.code ?? null) !== (b.error?.code ?? null) || (a.error?.message ?? null) !== (b.error?.message ?? null)) return true;
      if (resumableChanged(a.resumable, b.resumable)) return true;
      if (sessionMemoryChanged(a.sessionMemory, b.sessionMemory)) return true;
      if (slowNudgeChanged(a.slowCompactionNudge, b.slowCompactionNudge)) return true;
      if (biliConflictChanged(a.biliConflict, b.biliConflict)) return true;
      if (archiveWarningChanged(a.archiveWarning, b.archiveWarning)) return true;
      if ((a.bili?.detected ?? false) !== (b.bili?.detected ?? false) || (a.bili?.variant ?? null) !== (b.bili?.variant ?? null) || (a.bili?.strategy ?? null) !== (b.bili?.strategy ?? null) || (a.bili?.surfaceNodeCount ?? 0) !== (b.bili?.surfaceNodeCount ?? 0) || (a.bili?.estimatedSurfaceTokens ?? 0) !== (b.bili?.estimatedSurfaceTokens ?? 0) || (a.bili?.foldBlockCount ?? 0) !== (b.bili?.foldBlockCount ?? 0) || (a.bili?.biliToolCount ?? 0) !== (b.bili?.biliToolCount ?? 0) || (a.bili?.hasBrokenToolPairing ?? false) !== (b.bili?.hasBrokenToolPairing ?? false) || (a.bili?.canConvert ?? true) !== (b.bili?.canConvert ?? true) || (a.bili?.hasOpenTurn ?? false) !== (b.bili?.hasOpenTurn ?? false)) return true;
      if ((a.backup?.count ?? 0) !== (b.backup?.count ?? 0) || a.backup?.restoreUnsupported !== b.backup?.restoreUnsupported || (a.backup?.originalBackupId ?? null) !== (b.backup?.originalBackupId ?? null) || (a.backup?.latestBackupId ?? null) !== (b.backup?.latestBackupId ?? null) || (a.backup?.backupPath ?? null) !== (b.backup?.backupPath ?? null) || (a.backup?.pendingRestore?.backupId ?? null) !== (b.backup?.pendingRestore?.backupId ?? null) || backupItemsChanged(a.backup?.items, b.backup?.items)) return true;
      if (a.stopped !== b.stopped || a.breakerBypassed !== b.breakerBypassed || a.pressureBreakerAction !== b.pressureBreakerAction || a.lastFailureCode !== b.lastFailureCode || a.lastDiagnosticId !== b.lastDiagnosticId || a.lastDiagnosticPath !== b.lastDiagnosticPath || a.pluginVersion !== b.pluginVersion || a.engineActive !== b.engineActive || a.canSkipOnce !== b.canSkipOnce || a.skipOnceArmed !== b.skipOnceArmed || a.canResetWindow !== b.canResetWindow || (a.breaker?.failures ?? 0) !== (b.breaker?.failures ?? 0)) return true;
      return false;
    }
    function computeProgressPercent(status) {
      if (status.phase === "done") return 100;
      if (typeof status.overallPercent === "number" && Number.isFinite(status.overallPercent)) {
        return Math.min(100, Math.max(0, Math.round(status.overallPercent)));
      }
      if (status.pageTotal && status.pageIndex) {
        return Math.min(98, Math.max(4, Math.round((status.pageIndex - 0.5) / status.pageTotal * 100)));
      }
      if (status.chunkTotal && status.chunkIndex) {
        return Math.min(98, Math.max(4, Math.round((status.chunkIndex - 0.5) / status.chunkTotal * 100)));
      }
      if (status.waveTotal && status.waveIndex) {
        return Math.min(98, Math.max(4, Math.round((status.waveIndex - 0.5) / status.waveTotal * 100)));
      }
      return null;
    }
    function phaseLabelFor(tr, phase) {
      const key = "phase_".concat(phase);
      const translated = tr(key);
      if (translated && translated !== key) return translated;
      return tr('compressing');
    }
    function variantLabelFor(tr, variant) {
      if (variant === "ranxianglei-authored-checkpoint") return tr('biliVariantAuthored');
      if (variant === "ranxianglei-proxy-raw") return tr('biliVariantRaw');
      if (variant === "billion-context-dsh") return tr('biliVariantDsh');
      if (variant === "mixed") return tr('biliVariantMixed');
      return variant || "";
    }
    function formatBackupOptionLabel(tr, item, originalBackupId) {
      const isOriginal = item.isBaseline === true || Boolean(originalBackupId) && item.backupId === originalBackupId;
      const parts = [isOriginal ? tr('backupOriginalLabel') : tr('backupSnapshotLabel')];
      const count = item.surfaceNodeCount !== null && item.surfaceNodeCount > 0 ? item.surfaceNodeCount : item.eventCount !== null && item.eventCount > 0 ? item.eventCount : null;
      if (count !== null) {
        parts.push(formatTemplate(tr('backupNodeCount'), { count }));
      }
      const localTime = formatLocalShortTime(item.createdAt);
      if (localTime) {
        parts.push(localTime);
      } else {
        parts.push(item.backupId.slice(-8));
      }
      return parts.join(" · ");
    }
    var RETRY_REASON_KEYS = Object.freeze({
      CONSTRAINT_LOST: "retryReason_CONSTRAINT_LOST",
      CONSTRAINT_POLARITY_LOST: "retryReason_CONSTRAINT_POLARITY_LOST",
      SUMMARY_NOT_SMALLER: "retryReason_SUMMARY_NOT_SMALLER",
      SUMMARY_STRUCTURE_INVALID: "retryReason_SUMMARY_STRUCTURE_INVALID",
      CONTINUATION_STRUCTURE: "retryReason_CONTINUATION_STRUCTURE",
      PROGRESS_FACT_CONFLICT: "retryReason_PROGRESS_FACT_CONFLICT",
      RETIRED_MEMORY_REINTRODUCED: "retryReason_RETIRED_MEMORY_REINTRODUCED",
      EMPTY_SUMMARY: "retryReason_EMPTY_SUMMARY",
      MAX_TOKENS: "retryReason_MAX_TOKENS",
      SUMMARY_TIMEOUT: "retryReason_SUMMARY_TIMEOUT",
      RATE_LIMITED: "retryReason_RATE_LIMITED",
      CONTEXT_WINDOW_EXCEEDED: "retryReason_CONTEXT_WINDOW_EXCEEDED",
      SUMMARY_FOREIGN_BILI_FORMAT: "retryReason_SUMMARY_FOREIGN_BILI_FORMAT",
      BILI_PROXY_CONFLICT: "retryReason_BILI_PROXY_CONFLICT",
      BILI_COEXISTENCE_CONFLICT: "retryReason_BILI_COEXISTENCE_CONFLICT"
    });
    function biliConflictTitleKey(kind) {
      if (kind === "both") return "biliConflictTitleBoth";
      if (kind === "proxy_residue") return "biliConflictTitleProxy";
      return "biliConflictTitleActive";
    }
    function retryReasonLabelFor(tr, code) {
      if (!code) return null;
      const key = Object.prototype.hasOwnProperty.call(RETRY_REASON_KEYS, code) ? RETRY_REASON_KEYS[code] : null;
      if (key) return tr(key);
      return formatTemplate(tr('retryReasonGeneric'), { code });
    }
    function buildAuxAndReinjectTelemetry(tr, status) {
      const items = [];
      const totalAuxIn = (status.auxInputTokens ?? 0) + (status.auxCacheReadTokens ?? 0) + (status.auxCacheWriteTokens ?? 0);
      if (status.auxCacheReadTokens > 0 && totalAuxIn > 0) {
        const pct = clampPercent(status.auxCacheReadTokens / totalAuxIn * 100);
        items.push(formatTemplate(tr('auxCacheHit'), { pct }));
      }
      if (status.auxReasoningTokens > 0) {
        items.push(formatTemplate(tr('auxReasoning'), { tokens: formatTokens(status.auxReasoningTokens) }));
      }
      if (status.reinjectBytes > 0) {
        items.push(formatTemplate(tr('reinjectedFiles'), {
          files: status.reinjectFiles ?? 0,
          bytes: formatBytes(status.reinjectBytes)
        }));
      }
      return items;
    }
    function buildSettledTelemetryItems(tr, status) {
      const items = [];
      if (status.auditFallbackCount && status.auditFallbackCount > 0) {
        items.push(formatTemplate(tr('auditFallbackNotice'), { count: status.auditFallbackCount }));
      }
      if (status.maskedCount > 0) {
        items.push(
          status.maskedTokensSaved > 0 ? formatTemplate(tr('maskedSaved'), { count: status.maskedCount, saved: formatTokens(status.maskedTokensSaved) }) : formatTemplate(tr('maskedCount'), { count: status.maskedCount })
        );
      }
      items.push(...buildAuxAndReinjectTelemetry(tr, status));
      return items;
    }
    function buildTelemetryItems(tr, status) {
      const items = [];
      if (status.overallTotalTokens && status.overallTotalTokens > 0) {
        items.push(formatTemplate(tr('overallTokensProgress'), {
          processed: formatTokens(status.overallProcessedTokens ?? 0),
          total: formatTokens(status.overallTotalTokens)
        }));
      } else if (status.overallTotalNodes && status.overallTotalNodes > 0) {
        items.push(formatTemplate(tr('overallNodesProgress'), {
          processed: status.overallProcessedNodes ?? 0,
          total: status.overallTotalNodes
        }));
      }
      if (status.waveIndex) {
        items.push(
          status.waveTotal ? formatTemplate(tr('waveTotalProgress'), { index: status.waveIndex, total: status.waveTotal }) : formatTemplate(tr('waveProgress'), { index: status.waveIndex })
        );
      }
      if (status.chunkIndex) {
        items.push(
          status.chunkTotal ? formatTemplate(tr('chunkTotalProgress'), { index: status.chunkIndex, total: status.chunkTotal }) : formatTemplate(tr('chunkProgress'), { index: status.chunkIndex })
        );
      }
      if (status.pageIndex) {
        items.push(
          status.pageTotal ? formatTemplate(tr('pageTotalProgress'), { index: status.pageIndex, total: status.pageTotal }) : formatTemplate(tr('pageProgress'), { index: status.pageIndex })
        );
      }
      if (status.attempt && (status.attempt > 1 || status.maxAttempts && status.maxAttempts > 1)) {
        items.push(formatTemplate(tr('attemptProgress'), {
          attempt: status.attempt,
          max: status.maxAttempts ?? status.attempt
        }));
      }
      if (status.retryReasonCode) {
        const reasonLabel = retryReasonLabelFor(tr, status.retryReasonCode);
        if (reasonLabel) items.push(reasonLabel);
      }
      if (status.auditFallbackCount && status.auditFallbackCount > 0) {
        items.push(formatTemplate(tr('auditFallbackNotice'), { count: status.auditFallbackCount }));
      }
      if (status.beforeTokens) {
        const before = formatTokens(status.beforeTokens);
        const current = status.currentTokens ? formatTokens(status.currentTokens) : "";
        let tok = current && status.currentTokens !== status.beforeTokens ? formatTemplate(tr('tokenDelta'), { before, current }) : formatTemplate(tr('tokenSingle'), { before });
        if (status.targetTokens) {
          tok += " / ".concat(formatTemplate(tr('tokenTarget'), { target: formatTokens(status.targetTokens) }));
        }
        items.push(tok);
      }
      if (status.maskedCount > 0) {
        items.push(
          status.maskedTokensSaved > 0 ? formatTemplate(tr('maskedSaved'), { count: status.maskedCount, saved: formatTokens(status.maskedTokensSaved) }) : formatTemplate(tr('maskedCount'), { count: status.maskedCount })
        );
      }
      items.push(...buildAuxAndReinjectTelemetry(tr, status));
      if (status.stream) {
        const chars = status.stream.textChars + status.stream.reasoningChars;
        if (chars > 0) {
          items.push(formatTemplate(tr('streamReceiving'), { chars }));
        } else if (status.stream.chunks > 0) {
          items.push(formatTemplate(tr('streamChunks'), { chunks: status.stream.chunks }));
        } else {
          items.push(tr('streamWaiting'));
        }
        if (status.stream.firstChunkMs !== null && status.stream.firstChunkMs > 0) {
          items.push(formatTemplate(tr('streamFirstChunk'), { ms: formatStreamMs(status.stream.firstChunkMs) }));
        }
        if (status.stream.idleMs !== null && status.stream.idleMs >= 3e3) {
          items.push(formatTemplate(tr('streamIdle'), { ms: formatStreamMs(status.stream.idleMs) }));
        }
      }
      return items;
    }
    function buildBiliSummary(tr, bili) {
      const parts = [];
      const variant = variantLabelFor(tr, bili.variant);
      if (variant) parts.push(variant);
      if (bili.foldBlockCount > 0) parts.push(formatTemplate(tr('biliFoldBlocks'), { count: bili.foldBlockCount }));
      if (bili.biliToolCount > 0) parts.push(formatTemplate(tr('biliToolCalls'), { count: bili.biliToolCount }));
      if (bili.hasBrokenToolPairing) parts.push(tr('biliBrokenPairing'));
      return parts.join(" · ");
    }
    function formatBiliApproxTokens(tokens) {
      const n = Math.max(0, Math.round(Number(tokens) || 0));
      if (n >= 1e3) return "".concat(Math.max(1, Math.round(n / 1e3)), "k tok");
      return "".concat(n, " tok");
    }
    function buildBiliPreflightSummary(tr, bili) {
      if (!bili || !bili.strategy) return "";
      const parts = [];
      if (bili.strategy === "fold-adopt") {
        parts.push(tr('biliPreflightFoldAdopt'));
      } else if (bili.strategy === "local-repair") {
        parts.push(tr('biliPreflightLocalRepair'));
      } else if (bili.strategy === "proxy-raw-rolling") {
        parts.push(formatTemplate(tr('biliPreflightRolling'), {
          nodes: bili.surfaceNodeCount ?? 0,
          tokens: formatBiliApproxTokens(bili.estimatedSurfaceTokens ?? 0)
        }));
      }
      if ((bili.surfaceNodeCount ?? 0) >= 1e3 || (bili.estimatedSurfaceTokens ?? 0) >= 1e5) {
        parts.push(tr('biliPreflightLargeSession'));
      }
      return parts.join(" · ");
    }
    function resolveBackupView({
      status,
      isActive,
      showServerTerminal,
      showBiliRow,
      showResumeRow,
      migrationReceipt,
      restoreResult,
      selectedBackupId,
      dismissedBackupKey
    }) {
      const { backup, resumable } = status;
      const pendingRestore = backup?.pendingRestore ?? (restoreResult?.requiresReopen ? restoreResult : null);
      const showRestoredBanner = !pendingRestore && restoreResult !== null && restoreResult.status === "restored";
      const backupItems = Array.isArray(backup?.items) ? backup.items : [];
      const serverDefaultBackupId = backup?.originalBackupId ?? backup?.latestBackupId ?? null;
      const defaultBackupId = serverDefaultBackupId ?? migrationReceipt?.backupId ?? null;
      const backupReceiptKey = defaultBackupId ? "".concat(backup?.count ?? 1, ":").concat(backup?.originalBackupId ?? "", ":").concat(backup?.latestBackupId ?? "", ":").concat(serverDefaultBackupId ? "" : defaultBackupId) : "";
      const backupNotDismissed = backupReceiptKey !== "" && dismissedBackupKey !== backupReceiptKey;
      const hasBackupContext = Boolean(
        defaultBackupId && backupNotDismissed && (migrationReceipt?.backupId || status.trigger === "migration" && (isActive || showServerTerminal) || (showBiliRow || showResumeRow && resumable?.trigger === "migration") && serverDefaultBackupId || backupItems.length > 1)
      );
      const validSelectedBackup = selectedBackupId && (backupItems.some((item) => item.backupId === selectedBackupId) || selectedBackupId === backup?.originalBackupId || selectedBackupId === backup?.latestBackupId || selectedBackupId === migrationReceipt?.backupId) ? selectedBackupId : null;
      const effectiveBackupId = hasBackupContext ? validSelectedBackup ?? defaultBackupId : null;
      const selectedBackupItem = effectiveBackupId ? backupItems.find((item) => item.backupId === effectiveBackupId) ?? null : null;
      const effectiveBackupPath = selectedBackupItem?.backupPath ?? (effectiveBackupId && (effectiveBackupId === backup?.originalBackupId || effectiveBackupId === backup?.latestBackupId) ? backup?.backupPath : null) ?? (effectiveBackupId && effectiveBackupId === migrationReceipt?.backupId ? migrationReceipt?.backupPath : null) ?? backup?.backupPath ?? migrationReceipt?.backupPath ?? null;
      const showBackupRow = Boolean(pendingRestore || showRestoredBanner || effectiveBackupId);
      return {
        pendingRestore,
        showRestoredBanner,
        backupItems,
        backupReceiptKey,
        effectiveBackupId,
        effectiveBackupPath,
        showBackupRow
      };
    }
    function resolveProgressPhase(status, actionBusy) {
      if (status.active) return status.phase;
      if (actionBusy === "migrating") return "backing_up";
      if (actionBusy === "restoring") return "restoring";
      if (actionBusy === "resuming") return status.resumable?.trigger === "migration" ? "migrating" : "continuing";
      return status.phase;
    }
    function resolveProgressAttribute(view) {
      if (view.isActive) return view.activePhase;
      if (view.showBreakerRow) return view.isBypassedActive ? "breaker-bypassed" : "breaker-blocked";
      if (view.showResumeRow) return "resumable";
      if (view.showBiliRow) return "bili-detected";
      if (view.showBiliConflict) return "bili-conflict";
      if (view.showArchiveWarning) return "archive-warning";
      if (view.hasSettledTelemetry && !view.terminalKey) return "telemetry";
      return view.activePhase;
    }
    function deriveProgressCardView({
      status,
      actionBusy,
      actionError,
      dismissedKey,
      dismissedBackupKey,
      biliCompatDismissed = false,
      biliModalDismissedKey,
      archiveWarnDismissedKey,
      slowNudgeDismissed,
      migrationReceipt,
      restoreResult,
      selectedBackupId
    }) {
      const bili = status.bili;
      const backup = status.backup;
      const resumable = status.resumable;
      const isActive = status.active === true || actionBusy !== null && actionBusy !== "discarding" && actionBusy !== "bypassing" && actionBusy !== "enabling-jit" && actionBusy !== "skipping-once";
      const pressureBreakerAction = status.pressureBreakerAction || "confirm";
      const isBypassedActive = pressureBreakerAction === "degrade" || pressureBreakerAction === "confirm" && status.breakerBypassed === true;
      const showBreakerRow = !isActive && status.stopped === true;
      const showResumeRow = !isActive && resumable !== null;
      const showBiliRow = bili?.detected === true && !biliCompatDismissed && !(showResumeRow && resumable?.trigger === "migration");
      const terminalKey = !isActive && (status.phase === "done" || status.phase === "error") ? "".concat(status.runId ?? "", ":").concat(status.phase, ":").concat(status.finishedAt ?? status.seq) : "";
      const hideDone = status.phase === "done" && (status.trigger === "restore" || status.trigger === "migration" && (resumable?.trigger === "migration" || bili?.detected === true));
      const showServerTerminal = terminalKey !== "" && dismissedKey !== terminalKey && !hideDone;
      const showTerminalRow = showServerTerminal || actionError !== null;
      const showEngineInactiveRow = status.engineActive === false && status.engineInactiveReason !== "preset-owns-engine";
      const hasSettledTelemetry = Boolean(
        !isActive && (!terminalKey || showServerTerminal) && ((status.auxCacheReadTokens ?? 0) > 0 || (status.auxReasoningTokens ?? 0) > 0 || (status.reinjectBytes ?? 0) > 0 || (status.maskedCount ?? 0) > 0 || (status.auditFallbackCount ?? 0) > 0)
      );
      const biliConflict = status.biliConflict;
      const showBiliConflict = biliConflict?.detected === true;
      const biliConflictKey = showBiliConflict ? "".concat(biliConflict.kind, ":").concat(Array.isArray(biliConflict.signals) ? biliConflict.signals.join(",") : "", ":").concat(biliConflict.lastSignalAt ?? "") : "";
      const showBiliConflictModal = showBiliConflict && biliModalDismissedKey !== biliConflictKey;
      const archiveWarning = status.archiveWarning;
      const archiveWarnKey = archiveWarning ? "".concat(archiveWarning.totalBytes, ":").concat(archiveWarning.warnBytes, ":").concat(archiveWarning.legacyPlainSpanCount) : "";
      const showArchiveWarning = Boolean(archiveWarning && archiveWarnDismissedKey !== archiveWarnKey);
      const sessionMemory = status.sessionMemory;
      const showSessionMemoryRow = Boolean(
        sessionMemory?.enabled && (sessionMemory.updating || sessionMemory.ready || (sessionMemory.callsUsed ?? 0) > 0)
      );
      const slowNudge = status.slowCompactionNudge;
      const showSlowNudgeRow = Boolean(slowNudge && !slowNudgeDismissed && (sessionMemory?.mode ?? "off") === "off");
      const view = {
        bili,
        backup,
        resumable,
        isActive,
        pressureBreakerAction,
        isBypassedActive,
        showBreakerRow,
        showResumeRow,
        showBiliRow,
        terminalKey,
        showServerTerminal,
        showTerminalRow,
        showEngineInactiveRow,
        ...resolveBackupView({
          status,
          isActive,
          showServerTerminal,
          showBiliRow,
          showResumeRow,
          migrationReceipt,
          restoreResult,
          selectedBackupId,
          dismissedBackupKey
        }),
        hasSettledTelemetry,
        biliConflict,
        showBiliConflict,
        biliConflictKey,
        showBiliConflictModal,
        archiveWarning,
        archiveWarnKey,
        showArchiveWarning,
        showSessionMemoryRow,
        sessionMemory,
        slowNudge,
        showSlowNudgeRow,
        activePhase: resolveProgressPhase(status, actionBusy),
        progressPercent: status.active ? computeProgressPercent(status) : null,
        indeterminateStep: Math.floor((status.elapsedMs || 0) / 500) % 4
      };
      return { ...view, progressAttr: resolveProgressAttribute(view) };
    }
    function normalizeRuntimeInfo(raw) {
      if (raw?.scope !== "host" || !Number.isSafeInteger(raw.engineCount) || raw.engineCount < 0 || !Number.isSafeInteger(raw.unknownEngineCount) || raw.unknownEngineCount < 0 || raw.unknownEngineCount > raw.engineCount || !Array.isArray(raw.engineVersions)) return null;
      const version = (value) => typeof value === "string" && value.length <= 64 && /^\d+\.\d+\.\d+(?:-[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/.test(value) ? value : null;
      const versions = raw.engineVersions.map(version);
      if (versions.length > raw.engineCount || versions.includes(null)) return null;
      return {
        scope: "host",
        pluginVersion: version(raw.pluginVersion),
        installedVersion: version(raw.installedVersion),
        engineCount: raw.engineCount,
        engineVersions: versions,
        unknownEngineCount: raw.unknownEngineCount
      };
    }
    var runtimeFields = [
      ["summaryRoute", "runtimeRoute", ["configured", "session"]],
      ["auto", "runtimeAuto", "boolean"],
      ["thresholdRatio", "trigger", "percent"],
      ["minimumReductionRatio", "minimumReduction", "percent"],
      ["maxTokens", "maxTokens"],
      ["summaryConcurrency", "summaryConcurrency"],
      ["summaryRetryCount", "retryCount"],
      ["summaryTimeoutMs", "summaryTimeout", "seconds"],
      ["idleCompactionMinutes", "runtimeIdle"],
      ["sessionMemoryMode", "sessionMemoryMode", SESSION_MEMORY_MODES],
      ["sessionMemoryMaxCallsPerSession", "sessionMemoryMaxCalls"],
      ["cachePreservePrefix", "cachePreservePrefix", "boolean"],
      ["auditCoverageScope", "auditCoverageScope", AUDIT_COVERAGE_SCOPES],
      ["pressureBreakerAction", "pressureBreakerAction", PRESSURE_BREAKER_ACTIONS],
      ["largeWindowSoftCapTokens", "softCapLabel"],
      ["windowFallback", "runtimeWindow"],
      ["summaryReasoningEffort", "summaryReasoningEffort", SUMMARY_REASONING_EFFORTS]
    ];
    function shareableSessionReport(status) {
      const job = status.resumable;
      const knownCodes = [
        "SUMMARY_TIMEOUT",
        "SUMMARY_EMPTY",
        "SUMMARY_ALL_FAILED",
        "SUMMARY_TRUNCATED",
        "SUMMARY_STRUCTURE_INVALID",
        "QUOTA",
        "ACCOUNT_QUOTA",
        "INSUFFICIENT_QUOTA",
        "PAYMENT_REQUIRED",
        "RATE_LIMIT",
        "RATE_LIMITED",
        "RATE_LIMIT_EXCEEDED",
        "TOO_MANY_REQUESTS",
        "ABORTED",
        "RECOVERY_REQUIRED",
        "COMPACTION_STOPPED",
        "RESUME_NO_PROGRESS",
        "CONSTRAINT_LOST",
        "CONSTRAINT_POLARITY_LOST",
        "INVALID_SAVED_SETTINGS",
        "BILI_MIGRATION_FAILED",
        "CONTINUATION_CALL_BUDGET",
        "CONTINUATION_TOO_LARGE",
        "CONTINUATION_NOT_SMALLER",
        "COMPACTION_INVALID_BUDGET",
        "COMPACTION_RETAIN_EXCEEDS_THRESHOLD",
        "ECONNRESET",
        "ENOSPC",
        "EIO",
        "ETIMEDOUT"
      ];
      return {
        scope: "session",
        pluginVersion: releaseNumber(status.pluginVersion),
        stopped: status.stopped === true,
        lastFailureCode: knownCodes.includes(status.lastFailureCode) ? status.lastFailureCode : null,
        currentErrorCode: knownCodes.includes(status.error?.code) ? status.error.code : null,
        rateLimited: status.rateLimited === true,
        resume: job ? {
          migration: job.trigger === "migration",
          completedChunks: job.completedChunks,
          remainingNodes: job.remainingNodes,
          canAutoResume: job.canAutoResume,
          sourceChanged: job.sourceChanged,
          orphanedPending: job.orphanedPending
        } : null,
        warmup: status.sessionMemory ? {
          mode: status.sessionMemory.mode,
          ready: status.sessionMemory.ready,
          callsUsed: status.sessionMemory.callsUsed,
          totalCallsUsed: status.sessionMemory.totalCallsUsed
        } : null
      };
    }
    function releaseNumber(version) {
      if (typeof version !== "string" || version.length > 64) return null;
      const parts = version.split("-", 1)[0].split(".");
      return parts.length === 3 && parts.every((p) => p && String(Number(p)) === p && Number.isSafeInteger(Number(p))) ? parts.join(".") : null;
    }
    function normalizeRuntimeDetails(raw) {
      if (!["ready", "invalid", "unknown"].includes(raw?.state)) return null;
      const settings = {};
      if (raw.state === "ready") {
        for (const [key, , type] of runtimeFields) {
          const row = raw.settings?.[key];
          if (row?.source === "mixed") {
            settings[key] = { source: "mixed", value: null };
            continue;
          }
          if (!["default", "engine", "settings"].includes(row?.source)) continue;
          const value = row.value;
          if (Array.isArray(type) ? !type.includes(value) : type === "boolean" ? typeof value !== "boolean" : !Number.isFinite(value) || value < 0) continue;
          settings[key] = { source: row.source, value };
        }
      }
      const measured = Number.isSafeInteger(raw.measured) && raw.measured > 0 ? raw.measured : 0;
      const activity = {};
      for (const key of [
        "requests",
        "warmups",
        "incomplete",
        "missingUsage",
        "reused",
        "readReports",
        "readTokens",
        "writeReports",
        "writeTokens"
      ]) {
        const n = raw.activity?.[key];
        if (!Number.isSafeInteger(n) || n < 0) return { state: raw.state, settings, measured: 0, activity: null };
        activity[key] = n;
      }
      return { state: raw.state, settings, measured, activity: measured ? activity : null };
    }

    // lib/client/progress-sections.js
    var import_react = __toESM(require('react'), 1);
    var h = import_react.default.createElement;
    function renderInlineConfirmBar({
      confirmKey,
      hintText,
      confirmText,
      cancelText,
      disabled,
      onConfirm,
      onCancel
    }) {
      return h(
        "div",
        { "data-confirm": confirmKey, style: confirmBannerStyle },
        h("span", { style: { flex: 1, minWidth: 180, fontSize: 11, color: TOKEN_TEXT_PRIMARY } }, hintText),
        h(
          "div",
          { style: { display: "flex", gap: 6, flexShrink: 0 } },
          h("button", {
            type: "button",
            "data-action": "".concat(confirmKey, "-confirm"),
            disabled,
            style: compactPrimaryButtonStyle,
            onClick: onConfirm
          }, confirmText),
          h("button", {
            type: "button",
            "data-action": "".concat(confirmKey, "-cancel"),
            disabled,
            style: compactButtonStyle,
            onClick: onCancel
          }, cancelText)
        )
      );
    }
    function renderModalPortal(modalNode) {
      try {
        if (typeof document !== "undefined" && document?.body) {
          const rd = require('react-dom');
          if (typeof rd?.createPortal === "function") {
            return rd.createPortal(modalNode, document.body);
          }
        }
      } catch {
      }
      return modalNode;
    }
    function renderConflictBannerAndModal({
      tr,
      biliConflict,
      biliConflictKey,
      showBiliConflictModal,
      onReopen,
      onDismissModal
    }) {
      const conflictAccent = biliConflict.activePlugin ? TOKEN_STATE_ERROR : TOKEN_STATE_WARNING;
      const signalList = Array.isArray(biliConflict.signals) && biliConflict.signals.length > 0 ? biliConflict.signals.join(", ") : biliConflict.kind;
      const nodes = [
        h(
          "div",
          {
            key: "bili-conflict-banner",
            role: "alert",
            "data-bili-conflict-banner": biliConflict.kind,
            style: statusNoticeStyle(conflictAccent, {
              display: "flex",
              alignItems: "center",
              gap: 6,
              flexWrap: "wrap",
              padding: "5px 8px"
            })
          },
          h("span", { "aria-hidden": "true", style: statusDotStyle(conflictAccent) }),
          h(
            "span",
            { style: { flex: 1, minWidth: 180, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } },
            tr(biliConflictTitleKey(biliConflict.kind))
          ),
          h(
            "span",
            { style: { flex: "1 1 100%", fontSize: 11, color: TOKEN_TEXT_SECONDARY } },
            tr('biliConflictBannerText')
          ),
          h("button", {
            type: "button",
            "data-action": "reopen-bili-conflict-modal",
            "data-bili-conflict-reopen": "true",
            style: compactPrimaryButtonStyle,
            onClick: onReopen
          }, tr('biliConflictReopen'))
        )
      ];
      if (showBiliConflictModal) {
        nodes.push(renderModalPortal(
          h(
            "div",
            {
              key: "bili-conflict-modal",
              role: "alertdialog",
              "aria-modal": "true",
              "data-bili-conflict-modal": biliConflict.kind,
              style: {
                position: "fixed",
                inset: 0,
                zIndex: 9999,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 16,
                background: "rgba(15, 23, 42, 0.56)"
              }
            },
            h(
              "div",
              {
                style: {
                  width: "100%",
                  maxWidth: 520,
                  boxSizing: "border-box",
                  borderRadius: 10,
                  border: "1px solid ".concat(TOKEN_BORDER_1),
                  borderLeft: "4px solid ".concat(conflictAccent),
                  background: "var(--dsw-alias-bg-layer-1, #ffffff)",
                  color: TOKEN_TEXT_PRIMARY,
                  padding: "14px 16px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  boxShadow: "0 12px 32px rgba(0, 0, 0, 0.32)"
                }
              },
              h(
                "div",
                { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 14, fontWeight: 700, color: TOKEN_TEXT_PRIMARY } },
                h("span", { "aria-hidden": "true", style: statusDotStyle(conflictAccent) }),
                tr(biliConflictTitleKey(biliConflict.kind))
              ),
              h(
                "p",
                { style: { margin: 0, fontSize: 12, lineHeight: 1.45, color: TOKEN_TEXT_PRIMARY } },
                tr('biliConflictBody')
              ),
              h(
                "div",
                { style: { display: "flex", flexDirection: "column", gap: 4, fontSize: 12, lineHeight: 1.45, color: TOKEN_TEXT_PRIMARY } },
                h("div", { key: "s1" }, tr('biliConflictStep1')),
                h("div", { key: "s2" }, tr('biliConflictStep2')),
                h("div", { key: "s3", style: { fontWeight: 600 } }, tr('biliConflictStep3')),
                h("div", { key: "s4", style: { color: TOKEN_TEXT_SECONDARY } }, tr('biliConflictStep4'))
              ),
              h(
                "div",
                { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: "tabular-nums" } },
                formatTemplate(tr('biliConflictSignal'), { signals: signalList })
              ),
              h(
                "div",
                { style: { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 } },
                h("button", {
                  type: "button",
                  "data-action": "dismiss-bili-conflict-modal",
                  "data-bili-conflict-dismiss": "true",
                  style: compactPrimaryButtonStyle,
                  onClick: () => onDismissModal(biliConflictKey)
                }, tr('biliConflictDismiss'))
              )
            )
          )
        ));
      }
      return nodes;
    }
    function renderActiveProgressSection({
      tr,
      status,
      activePhase,
      progressPercent,
      indeterminateStep,
      telemetryItems,
      cancelBusy,
      onCancel
    }) {
      const rawTranslatedKey = status.active && status.messageKey && status.messageKey !== "biliConvertResumedDone" ? tr(status.messageKey) : "";
      const hasTranslatedKey = Boolean(rawTranslatedKey && rawTranslatedKey !== status.messageKey);
      const translatedKey = hasTranslatedKey && status.messageParams ? formatTemplate(rawTranslatedKey, status.messageParams) : rawTranslatedKey;
      const headerText = status.active ? hasTranslatedKey ? translatedKey : status.message || phaseLabelFor(tr, activePhase) : phaseLabelFor(tr, activePhase);
      const hasOverallPercent = status.overallPercent !== null;
      const showConcurrencyChip = status.rateLimited === true || status.concurrency !== null && status.concurrency > 1;
      const concurrencyLabel = status.rateLimited === true ? tr('rateLimitedChip') : formatTemplate(tr('concurrencyChip'), { count: status.concurrency });
      const indeterminateMargins = ["0%", "22%", "44%", "65%"];
      return h(
        "div",
        { key: "progress", "data-compaction-section": "progress", style: { display: "flex", flexDirection: "column", gap: 4 } },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
          h("span", { "aria-hidden": "true", style: statusDotStyle(TOKEN_ACCENT) }),
          hasOverallPercent ? h("span", {
            "data-overall-percent": String(status.overallPercent),
            style: { fontWeight: 600, fontVariantNumeric: "tabular-nums", color: TOKEN_TEXT_PRIMARY }
          }, formatTemplate(tr('overallProgress'), { percent: status.overallPercent })) : progressPercent !== null ? h("span", {
            "data-progress-percent": String(progressPercent),
            style: { fontWeight: 600, fontVariantNumeric: "tabular-nums", color: TOKEN_TEXT_PRIMARY }
          }, "".concat(progressPercent, "%")) : null,
          hasOverallPercent || progressPercent !== null ? h("span", { "aria-hidden": "true", style: { color: TOKEN_TEXT_SECONDARY } }, "·") : null,
          h("span", { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, headerText),
          status.summaryModel ? h("span", { "data-summary-model": status.summaryModel, style: pillStyle() }, status.summaryModel) : null,
          showConcurrencyChip ? h(
            "span",
            {
              "data-compaction-concurrency": status.rateLimited ? "rate-limited" : String(status.concurrency),
              title: status.activeWorkers !== null && status.concurrency !== null ? "".concat(status.activeWorkers, "/").concat(status.concurrency) : void 0,
              style: status.rateLimited ? pillStyle(TOKEN_TEXT_PRIMARY, { display: "inline-flex", alignItems: "center", gap: 4, fontVariantNumeric: "tabular-nums" }) : pillStyle(TOKEN_TEXT_SECONDARY, { fontVariantNumeric: "tabular-nums" })
            },
            status.rateLimited ? h("span", { "aria-hidden": "true", style: statusDotStyle(TOKEN_STATE_WARNING) }) : null,
            concurrencyLabel
          ) : null,
          h("span", {
            "data-compaction-elapsed": "true",
            style: { marginLeft: "auto", fontSize: 11, fontVariantNumeric: "tabular-nums", color: TOKEN_TEXT_SECONDARY }
          }, formatElapsed(status.elapsedMs)),
          status.cancellable === true ? h("button", {
            type: "button",
            "data-action": "cancel-compaction",
            disabled: cancelBusy,
            style: disabledStyle(compactMicroButtonStyle, cancelBusy),
            onClick: onCancel
          }, cancelBusy ? tr('pausing') : tr('pause')) : null
        ),
        h(
          "div",
          {
            role: "progressbar",
            "aria-valuemin": 0,
            "aria-valuemax": 100,
            ...progressPercent === null ? {} : { "aria-valuenow": progressPercent },
            "data-progress-mode": progressPercent === null ? "indeterminate" : "determinate",
            style: { width: "100%", height: 4, borderRadius: 999, overflow: "hidden", background: TOKEN_BORDER_1 }
          },
          h("div", {
            style: progressPercent === null ? {
              width: "35%",
              height: "100%",
              borderRadius: 999,
              marginLeft: indeterminateMargins[indeterminateStep],
              background: TOKEN_ACCENT,
              transition: "margin-left 450ms ease"
            } : {
              width: "".concat(progressPercent, "%"),
              height: "100%",
              borderRadius: 999,
              background: TOKEN_ACCENT,
              transition: "width 250ms ease"
            }
          })
        ),
        telemetryItems.length > 0 ? h("div", {
          "data-compaction-telemetry": "true",
          ...status.retryReasonCode ? { "data-retry-reason": status.retryReasonCode } : {},
          style: { fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: "tabular-nums" }
        }, telemetryItems.join(" · ")) : null
      );
    }
    function renderShareDiagnostic(tr, copiedDiagnostic, onCopyDiagnostic) {
      return h("button", {
        type: "button",
        "data-action": "copy-redacted-diagnostic",
        style: compactButtonStyle,
        onClick: () => onCopyDiagnostic(true)
      }, copiedDiagnostic === "failed" ? tr('runtimeCopyFailed') : tr(copiedDiagnostic === "shared" ? "breakerShared" : "breakerShare"));
    }
    function renderTerminalSection({ tr, hasPrev, actionError, actionBusy, status, settledTelemetryItems = [], onDismiss, onSkipOnce, copiedDiagnostic, onShare }) {
      const isErr = actionError !== null || status.phase === "error";
      const reason = status.error?.message ?? status.message ?? tr('errorFallback');
      const migrationFailed = status.trigger === "migration" && status.resumable?.trigger !== "migration";
      const errMessage = actionError ?? (migrationFailed ? formatTemplate(tr('biliConvertFailed'), { error: reason }) : reason);
      const doneDeltaText = formatTokenDeltaText(tr, status.beforeTokens, status.currentTokens);
      const doneDelta = doneDeltaText ? " (".concat(doneDeltaText, ")") : "";
      const doneElapsed = status.elapsedMs > 0 ? " · ".concat(formatElapsed(status.elapsedMs)) : "";
      const doneLabel = status.trigger === "migration" ? tr(status.messageKey === "biliConvertResumedDone" ? "biliConvertResumedDone" : "biliConvertDone") : status.message || tr('doneSummary');
      const dismissBtn = h("button", {
        type: "button",
        "data-action": "dismiss-terminal",
        "aria-label": tr('dismiss'),
        title: tr('dismiss'),
        style: compactDismissButtonStyle,
        onClick: onDismiss
      }, "×");
      const skipBtn = isErr && status.canSkipOnce === true && onSkipOnce ? h("button", {
        type: "button",
        "data-action": "skip-once",
        disabled: actionBusy !== null,
        style: disabledStyle(compactButtonStyle, actionBusy !== null),
        onClick: onSkipOnce
      }, actionBusy === "skipping-once" ? tr('skipOnceBusy') : tr('skipOnce')) : null;
      const errorPrefix = tr('statusErrorPrefix');
      const formattedErr = errorPrefix && errorPrefix !== "statusErrorPrefix" && !errMessage.startsWith(errorPrefix) ? "".concat(errorPrefix).concat(errMessage) : errMessage;
      const statusDot = h("span", {
        "aria-hidden": "true",
        style: statusDotStyle(isErr ? TOKEN_STATE_ERROR : TOKEN_STATE_SUCCESS)
      });
      const leadSpan = h("span", {
        style: { flex: 1, minWidth: 0, wordBreak: "break-word", color: TOKEN_TEXT_PRIMARY }
      }, isErr ? formattedErr : "".concat(doneLabel).concat(doneDelta).concat(doneElapsed));
      if (!isErr && settledTelemetryItems.length > 0) {
        return h(
          "div",
          {
            key: "terminal",
            "data-compaction-section": "done",
            style: sectionRowStyle(hasPrev, { gap: 3 })
          },
          h("div", { style: { display: "flex", alignItems: "center", gap: 6 } }, statusDot, leadSpan, dismissBtn),
          h("div", {
            "data-compaction-telemetry": "true",
            style: { fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: "tabular-nums" }
          }, settledTelemetryItems.join(" · "))
        );
      }
      return h("div", {
        key: "terminal",
        "data-compaction-section": isErr ? "error" : "done",
        style: { ...hasPrev ? dividerStyle : {}, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }
      }, statusDot, leadSpan, skipBtn, isErr && onShare ? renderShareDiagnostic(tr, copiedDiagnostic, onShare) : null, dismissBtn);
    }
    function renderBreakerSection({
      tr,
      hasPrev,
      isBypassedActive,
      pressureBreakerAction,
      status,
      actionBusy,
      copiedDiagnostic,
      confirmAction,
      onToggleBypassConfirm,
      onRetry,
      onSkipOnce,
      onBypass,
      onCancelConfirm,
      onCopyDiagnostic
    }) {
      const breakerBusy = actionBusy !== null;
      const canConfirmBypass = !isBypassedActive && pressureBreakerAction !== "block" && status.breakerBypassed !== true;
      const canRestoreBlock = isBypassedActive && pressureBreakerAction === "confirm" && status.breakerBypassed === true;
      const details = [
        status.lastFailureCode ? formatTemplate(tr('breakerFailureCode'), { code: status.lastFailureCode }) : null,
        status.lastDiagnosticId ? formatTemplate(tr('breakerDiagnosticId'), { id: status.lastDiagnosticId }) : null
      ].filter(Boolean);
      const linkStyle = { ...compactButtonStyle, textDecoration: "none", display: "inline-flex", alignItems: "center" };
      return h(
        "div",
        {
          key: "breaker",
          "data-breaker-banner": isBypassedActive ? "bypassed" : "blocked",
          style: sectionRowStyle(hasPrev, statusNoticeStyle(isBypassedActive ? TOKEN_STATE_WARNING : TOKEN_STATE_ERROR))
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "flex-start", gap: 6, flexWrap: "wrap" } },
          h(
            "div",
            { style: { flex: 1, minWidth: 160, display: "flex", flexDirection: "column", gap: 2 } },
            h(
              "div",
              { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } },
              isBypassedActive ? tr('breakerBypassedTitle') : tr('breakerBlockedTitle')
            ),
            details.length > 0 ? h("div", {
              "data-breaker-meta": "true",
              style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: "tabular-nums" }
            }, details.join(" · ")) : null,
            h(
              "div",
              { "data-breaker-billing-warning": "true", style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY } },
              tr('breakerBillingWarning')
            )
          )
        ),
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
          status.resumable?.orphanedPending ? null : h("button", {
            type: "button",
            "data-action": "retry-compaction",
            disabled: breakerBusy,
            style: disabledStyle(compactPrimaryButtonStyle, breakerBusy),
            onClick: onRetry
          }, actionBusy === "retrying" ? tr('breakerRetrying') : isBypassedActive ? tr('breakerRetryBypassed') : tr('breakerRetry')),
          status.canSkipOnce === true && onSkipOnce ? h("button", {
            type: "button",
            "data-action": "skip-once",
            disabled: breakerBusy,
            style: disabledStyle(compactButtonStyle, breakerBusy),
            onClick: onSkipOnce
          }, actionBusy === "skipping-once" ? tr('skipOnceBusy') : tr('skipOnce')) : null,
          canConfirmBypass ? h("button", {
            type: "button",
            "data-action": "bypass-breaker",
            disabled: breakerBusy,
            style: disabledStyle(compactButtonStyle, breakerBusy),
            onClick: onToggleBypassConfirm
          }, tr('breakerBypass')) : null,
          canRestoreBlock ? h("button", {
            type: "button",
            "data-action": "restore-breaker-block",
            disabled: breakerBusy,
            style: disabledStyle(compactButtonStyle, breakerBusy),
            onClick: () => onBypass(false)
          }, tr('breakerRestoreBlock')) : null,
          renderShareDiagnostic(tr, copiedDiagnostic, onCopyDiagnostic),
          h("button", {
            type: "button",
            "data-action": "copy-diagnostic",
            style: compactButtonStyle,
            onClick: () => onCopyDiagnostic(false)
          }, copiedDiagnostic === "local" ? tr('breakerCopiedDiagnostic') : tr('breakerCopyDiagnostic')),
          h("a", {
            href: ISSUE_REPORT_URL,
            target: "_blank",
            rel: "noopener noreferrer",
            "data-action": "report-issue",
            style: linkStyle
          }, tr('breakerReportIssue'))
        ),
        canConfirmBypass && confirmAction === "bypass-breaker" && !breakerBusy ? renderInlineConfirmBar({
          confirmKey: "bypass-breaker",
          hintText: tr('breakerBypassConfirmHint'),
          confirmText: tr('breakerBypassConfirm'),
          cancelText: tr('cancel'),
          disabled: breakerBusy,
          onConfirm: () => onBypass(true),
          onCancel: onCancelConfirm
        }) : null
      );
    }
    function resolveCheckpointLabel(resumable) {
      if (resumable.verificationState === "unverified_unloaded") return "resumeUnverified";
      if (resumable.verificationState === "invalid") return "resumeInvalid";
      if (resumable.sourceChanged) return "resumeSourceChanged";
      if (resumable.orphanedPending) return "resumeOrphanedPending";
      return resumable.trigger === "migration" ? "resumeMigration" : "resumeCompaction";
    }
    function renderResumableSection({
      tr,
      hasPrev,
      resumable,
      actionBusy,
      confirmAction,
      onResume,
      onToggleResumeConfirm,
      onToggleDiscardConfirm,
      onConfirmDiscard,
      onCancelConfirm
    }) {
      const isMigrationResume = resumable.trigger === "migration";
      const isSourceChanged = resumable.sourceChanged === true;
      const isUnverified = resumable.verificationState === "unverified_unloaded";
      const isOrphanedPending = resumable.orphanedPending === true;
      const discardOnly = isSourceChanged || isUnverified || isOrphanedPending && (resumable.discardOnly !== false || resumable.verificationState !== "verified_valid" || Boolean(resumable.lastErrorCode));
      const resumePercent = resumable.overallPercent ?? (resumable.initialTotalTokens && resumable.initialTotalTokens > 0 && resumable.completedTokens !== null ? clampPercent(resumable.completedTokens / resumable.initialTotalTokens * 100) : 0);
      const label = resolveCheckpointLabel(resumable);
      const resumeDetails = [];
      if (isMigrationResume && resumable.completedChunks > 0) {
        resumeDetails.push(formatTemplate(tr('resumeMigrationChunks'), { count: resumable.completedChunks }));
      }
      if (discardOnly || isOrphanedPending) {
        resumeDetails.push(tr(discardOnly && label === "resumeOrphanedPending" ? "resumeOrphanBlocked" : label + "Detail"));
        if (Array.isArray(resumable.seqRange) && resumable.seqRange.length === 2) {
          resumeDetails.push(
            formatTemplate(tr('resumeSeqRange'), { start: resumable.seqRange[0], end: resumable.seqRange[1] })
          );
        } else if (resumable.remainingNodes > 0) {
          resumeDetails.push(formatTemplate(tr('resumeProgressDetail'), { percent: resumePercent, remaining: resumable.remainingNodes }));
        }
      } else {
        resumeDetails.push(
          formatTemplate(tr('resumeProgressDetail'), { percent: resumePercent, remaining: resumable.remainingNodes })
        );
        if (resumable.status === "paused_budget") resumeDetails.push(tr('resumePausedBudget'));
        else if (resumable.status === "paused_failure") resumeDetails.push(tr('resumePausedFailure'));
        if (resumable.canAutoResume === true) resumeDetails.push(tr('resumeAutoHint'));
        else if (isMigrationResume && resumable.status === "interrupted") resumeDetails.push(tr('resumeMigrationManualHint'));
      }
      const resumeBusy = actionBusy !== null;
      return h(
        "div",
        {
          key: "resumable",
          "data-compaction-resumable": resumable.jobId,
          ...isSourceChanged ? { "data-source-changed": "true" } : {},
          ...isOrphanedPending ? { "data-orphaned-pending": "true" } : {},
          style: sectionRowStyle(hasPrev)
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
          h(
            "div",
            { style: { flex: 1, minWidth: 140, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
            h("span", { "aria-hidden": "true", style: statusDotStyle(TOKEN_STATE_WARNING) }),
            h(
              "span",
              { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } },
              tr(label + "Title")
            ),
            h("span", {
              title: resumable.lastErrorMessage || void 0,
              style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: "tabular-nums" }
            }, resumeDetails.join(" · "))
          ),
          h(
            "div",
            { style: { display: "flex", alignItems: "center", gap: 6, flexShrink: 0 } },
            !discardOnly ? h("button", {
              type: "button",
              "data-action": "resume-compaction",
              disabled: resumeBusy,
              style: disabledStyle(compactPrimaryButtonStyle, resumeBusy),
              onClick: isOrphanedPending ? onToggleResumeConfirm : onResume
            }, actionBusy === "resuming" ? tr('resumingAction') : isMigrationResume ? tr('resumeMigrationAction') : tr('resumeCompactionAction')) : null,
            h("button", {
              type: "button",
              "data-action": "discard-resume",
              disabled: resumeBusy,
              style: disabledStyle(discardOnly ? compactPrimaryButtonStyle : compactButtonStyle, resumeBusy),
              onClick: isSourceChanged ? onConfirmDiscard : onToggleDiscardConfirm
            }, actionBusy === "discarding" ? tr('discardingResume') : discardOnly ? tr('discardResumeAction') : tr('discardResume'))
          )
        ),
        isOrphanedPending && !discardOnly && confirmAction === "resume-" + resumable.jobId && !resumeBusy ? renderInlineConfirmBar({
          confirmKey: "resume-compaction",
          hintText: tr('resumeOrphanConfirmHint'),
          confirmText: tr('resumeOrphanConfirm'),
          cancelText: tr('cancel'),
          disabled: resumeBusy,
          onConfirm: onResume,
          onCancel: onCancelConfirm
        }) : null,
        !isSourceChanged && confirmAction === "discard-resume" && !resumeBusy ? renderInlineConfirmBar({
          confirmKey: "discard-resume",
          hintText: tr('discardResumeConfirmHint'),
          confirmText: tr('discardResumeConfirm'),
          cancelText: tr('cancel'),
          disabled: actionBusy !== null,
          onConfirm: onConfirmDiscard,
          onCancel: onCancelConfirm
        }) : null
      );
    }
    function renderBiliCompatSection({
      tr,
      hasPrev,
      bili,
      isActive,
      actionBusy,
      confirmAction,
      onToggleConvertConfirm,
      onConfirmConvert,
      onCancelConfirm,
      onDismiss
    }) {
      const summary = buildBiliSummary(tr, bili);
      const preflightSummary = buildBiliPreflightSummary(tr, bili);
      const disabledReason = bili.hasOpenTurn ? tr('biliWaitOpenTurn') : isActive ? tr('biliWaitBusy') : "";
      const convertDisabled = isActive || bili.hasOpenTurn || bili.canConvert === false;
      return h(
        "div",
        {
          key: "bili",
          "data-bili-compat": "detected",
          style: sectionRowStyle(hasPrev)
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
          h(
            "div",
            { style: { flex: 1, minWidth: 140 } },
            h("span", { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, tr('biliDetectedTitle')),
            summary ? h("span", { style: { color: TOKEN_TEXT_SECONDARY } }, " (".concat(summary, ")")) : null,
            disabledReason ? h("span", { style: { marginLeft: 6, fontSize: 11, color: TOKEN_TEXT_SECONDARY } }, disabledReason) : null,
            preflightSummary ? (() => {
              const isLarge = bili.surfaceNodeCount >= 1e3 || bili.estimatedSurfaceTokens >= 1e5;
              return h(
                "div",
                {
                  "data-bili-preflight": bili.strategy,
                  style: isLarge ? {
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    marginTop: 3,
                    fontSize: 11,
                    color: TOKEN_TEXT_PRIMARY,
                    fontVariantNumeric: "tabular-nums"
                  } : {
                    marginTop: 3,
                    fontSize: 11,
                    color: TOKEN_TEXT_SECONDARY,
                    fontVariantNumeric: "tabular-nums"
                  }
                },
                isLarge ? h("span", { "aria-hidden": "true", style: statusDotStyle(TOKEN_STATE_WARNING) }) : null,
                preflightSummary
              );
            })() : null
          ),
          h("button", {
            type: "button",
            "data-action": "bili-convert",
            disabled: convertDisabled,
            style: disabledStyle(compactPrimaryButtonStyle, convertDisabled),
            onClick: onToggleConvertConfirm
          }, actionBusy === "migrating" ? tr('biliConverting') : tr('biliConvert')),
          h("button", {
            type: "button",
            "data-action": "bili-dismiss",
            disabled: actionBusy === "migrating",
            title: tr('biliDismissTitle'),
            style: disabledStyle(compactButtonStyle, actionBusy === "migrating"),
            onClick: onDismiss
          }, tr('biliDismiss'))
        ),
        confirmAction === "convert" && !convertDisabled ? renderInlineConfirmBar({
          confirmKey: "bili-convert",
          hintText: tr('biliConvertConfirmHint'),
          confirmText: tr('biliConvertConfirm'),
          cancelText: tr('cancel'),
          disabled: actionBusy !== null,
          onConfirm: onConfirmConvert,
          onCancel: onCancelConfirm
        }) : null
      );
    }
    function renderBackupSection({
      tr,
      hasPrev,
      pendingRestore,
      showRestoredBanner,
      restoreResult,
      effectiveBackupId,
      effectiveBackupPath,
      backupItems,
      backup,
      isActive,
      bili,
      status,
      showServerTerminal,
      migrationReceipt,
      actionBusy,
      copiedPath,
      confirmAction,
      onCopyPath,
      onSelectBackup,
      onToggleRestoreConfirm,
      onConfirmRestore,
      onCancelConfirm,
      onDismissRestored,
      onDismissReceipt
    }) {
      if (pendingRestore) {
        const pendingPath = pendingRestore.backupPath || effectiveBackupPath;
        return h(
          "div",
          {
            key: "pending-restore",
            "data-backup-pending-restore": pendingRestore.backupId,
            style: sectionRowStyle(hasPrev, statusNoticeStyle(TOKEN_STATE_WARNING, { gap: 3 }))
          },
          h(
            "div",
            { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } },
            backup?.restoreUnsupported ? tr('backupSqliteTarget') : formatTemplate(tr('backupRestoreArmed'), { id: pendingRestore.backupId })
          ),
          pendingPath ? h(
            "div",
            { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" } },
            tr('backupPathLabel'),
            h("code", { "data-backup-path": "true", title: pendingPath, style: codePathStyle }, pendingPath),
            h("button", {
              type: "button",
              "data-action": "copy-backup-path",
              style: compactMicroButtonStyle,
              onClick: () => onCopyPath(pendingPath)
            }, copiedPath === pendingPath ? tr('copiedPath') : tr('copyPath'))
          ) : null
        );
      }
      if (showRestoredBanner) {
        return h(
          "div",
          {
            key: "restored",
            "data-backup-restored": restoreResult.backupId,
            style: { ...hasPrev ? dividerStyle : {}, display: "flex", alignItems: "center", gap: 6 }
          },
          h("span", { "aria-hidden": "true", style: statusDotStyle(TOKEN_STATE_SUCCESS) }),
          h(
            "span",
            { style: { flex: 1, color: TOKEN_TEXT_PRIMARY } },
            formatTemplate(tr('backupRestored'), { id: restoreResult.backupId })
          ),
          h("button", {
            type: "button",
            "data-action": "dismiss-backup",
            "aria-label": tr('dismiss'),
            title: tr('dismiss'),
            style: compactDismissButtonStyle,
            onClick: onDismissRestored
          }, "×")
        );
      }
      const selectionDisabled = isActive || bili?.hasOpenTurn === true;
      const restoreDisabled = selectionDisabled || backup?.restoreUnsupported === true;
      const snapshotOnly = backupItems.find((item) => item.backupId === effectiveBackupId)?.snapshotOnly ?? (migrationReceipt?.backupId === effectiveBackupId && migrationReceipt?.snapshotOnly === true);
      const serverOwnsMigrationDone = status.phase === "done" && status.trigger === "migration";
      const receiptLead = migrationReceipt?.completed && !showServerTerminal && !serverOwnsMigrationDone && !isActive && status.phase !== "error" && status.resumable?.trigger !== "migration" && !bili?.detected ? tr('biliConvertDone') : null;
      const sortedBackupItems = backupItems.length > 1 ? [
        ...backupItems.filter((item) => item.isBaseline || item.backupId === backup?.originalBackupId),
        ...backupItems.filter((item) => !(item.isBaseline || item.backupId === backup?.originalBackupId))
      ] : backupItems;
      return h(
        "div",
        {
          key: "backup-receipt",
          "data-backup-receipt": effectiveBackupId,
          style: sectionRowStyle(hasPrev)
        },
        receiptLead ? h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 5, color: TOKEN_TEXT_PRIMARY, fontWeight: 500, fontSize: 11 } },
          h("span", { "aria-hidden": "true", style: statusDotStyle(TOKEN_STATE_SUCCESS) }),
          receiptLead
        ) : null,
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
          h(
            "div",
            { style: { flex: 1, minWidth: 140, display: "flex", alignItems: "center", gap: 6, overflow: "hidden" } },
            h("span", {
              title: effectiveBackupPath || effectiveBackupId,
              style: { color: TOKEN_TEXT_PRIMARY, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }
            }, formatTemplate(tr('backupSaved'), { id: effectiveBackupId })),
            effectiveBackupPath ? h("code", { "data-backup-path": "true", title: effectiveBackupPath, style: codePathStyle }, effectiveBackupPath) : null,
            effectiveBackupPath ? h("button", {
              type: "button",
              "data-action": "copy-backup-path",
              style: compactMicroButtonStyle,
              onClick: () => onCopyPath(effectiveBackupPath)
            }, copiedPath === effectiveBackupPath ? tr('copiedPath') : tr('copyPath')) : null
          ),
          h(
            "div",
            { style: { display: "flex", alignItems: "center", gap: 6, flexShrink: 0 } },
            sortedBackupItems.length > 1 ? h("select", {
              "data-backup-select": "true",
              "aria-label": tr('backupSelectLabel'),
              disabled: selectionDisabled,
              value: effectiveBackupId,
              style: disabledStyle(compactSelectStyle, selectionDisabled),
              onChange: onSelectBackup
            }, sortedBackupItems.map(
              (item) => h(
                "option",
                { key: item.backupId, value: item.backupId },
                formatBackupOptionLabel(tr, item, backup?.originalBackupId)
              )
            )) : null,
            snapshotOnly || backup?.restoreUnsupported ? h("span", null, tr(snapshotOnly ? "backupSnapshotOnly" : "backupSqliteTarget")) : h("button", {
              type: "button",
              "data-action": "backup-restore",
              disabled: restoreDisabled,
              style: disabledStyle(compactButtonStyle, restoreDisabled),
              onClick: onToggleRestoreConfirm
            }, actionBusy === "restoring" ? tr('backupRestoring') : tr('backupRestore')),
            !isActive ? h("button", {
              type: "button",
              "data-action": "dismiss-backup",
              "aria-label": tr('dismiss'),
              title: tr('dismiss'),
              style: compactDismissButtonStyle,
              onClick: onDismissReceipt
            }, "×") : null
          )
        ),
        confirmAction === "restore" && !restoreDisabled && !snapshotOnly ? renderInlineConfirmBar({
          confirmKey: "backup-restore",
          hintText: formatTemplate(tr('backupRestoreConfirmHint'), { id: effectiveBackupId }),
          confirmText: tr('backupRestoreConfirm'),
          cancelText: tr('cancel'),
          disabled: actionBusy !== null,
          onConfirm: () => onConfirmRestore(effectiveBackupId),
          onCancel: onCancelConfirm
        }) : null
      );
    }
    function renderArchiveWarningSection({ tr, hasPrev, archiveWarning, onDismiss }) {
      return h(
        "div",
        {
          key: "archive-warning",
          "data-archive-warning": "true",
          style: sectionRowStyle(hasPrev, statusNoticeStyle(TOKEN_STATE_WARNING, { gap: 3 }))
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
          h(
            "span",
            { style: { flex: 1, minWidth: 160, fontWeight: 600, fontSize: 12, color: TOKEN_TEXT_PRIMARY } },
            tr('archiveWarnDockTitle')
          ),
          h("button", {
            type: "button",
            "data-action": "dismiss-archive-warning",
            "aria-label": tr('dismiss'),
            title: tr('dismiss'),
            style: compactDismissButtonStyle,
            onClick: onDismiss
          }, "×")
        ),
        h(
          "div",
          { style: { fontSize: 11, color: TOKEN_TEXT_PRIMARY, lineHeight: 1.4 } },
          formatTemplate(tr('archiveWarnDockDetail'), {
            total: formatBytes(archiveWarning.totalBytes),
            warn: formatBytes(archiveWarning.warnBytes)
          })
        ),
        h(
          "div",
          { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, lineHeight: 1.35 } },
          tr('archiveWarnDockNoAutoDelete')
        )
      );
    }
    function appendProgressAndWarnings(sections, {
      tr,
      view,
      status,
      actionError,
      actionBusy,
      skipOnceNotice,
      cancelBusy,
      copiedDiagnostic,
      handlers,
      telemetryItems,
      settledTelemetryItems = []
    }) {
      if (view.showBiliConflict) {
        sections.push(...renderConflictBannerAndModal({
          tr,
          biliConflict: view.biliConflict,
          biliConflictKey: view.biliConflictKey,
          showBiliConflictModal: view.showBiliConflictModal,
          onReopen: handlers.onReopenBiliModal,
          onDismissModal: handlers.onDismissBiliModal
        }));
      }
      if (view.showEngineInactiveRow) {
        sections.push(
          h(
            "div",
            {
              key: "engine-inactive",
              role: "alert",
              "data-compaction-section": "engine-inactive",
              "data-engine-inactive": "true",
              style: sectionRowStyle(sections.length > 0, statusNoticeStyle(TOKEN_STATE_WARNING, { gap: 3 }))
            },
            h("div", { style: { fontWeight: 600, fontSize: 12, color: TOKEN_TEXT_PRIMARY } }, tr('engineInactiveTitle')),
            h("div", { style: { fontSize: 11, color: TOKEN_TEXT_PRIMARY, lineHeight: 1.4 } }, tr('engineInactiveBody'))
          )
        );
      }
      if (view.isActive) {
        sections.push(renderActiveProgressSection({
          tr,
          status: status.active ? status : EMPTY_STATUS,
          activePhase: view.activePhase,
          progressPercent: view.progressPercent,
          indeterminateStep: view.indeterminateStep,
          telemetryItems,
          cancelBusy,
          onCancel: handlers.onCancel
        }));
      }
      if (view.showTerminalRow) {
        sections.push(renderTerminalSection({
          tr,
          copiedDiagnostic,
          onShare: view.showBreakerRow ? null : handlers.onCopyDiagnostic,
          onSkipOnce: view.showBreakerRow ? null : handlers.onSkipOnce,
          hasPrev: sections.length > 0,
          actionError,
          actionBusy,
          status,
          settledTelemetryItems,
          onDismiss: handlers.onDismissTerminal
        }));
      } else if (!view.isActive && !view.terminalKey && settledTelemetryItems.length > 0) {
        sections.push(
          h(
            "div",
            {
              key: "settled-telemetry",
              "data-compaction-section": "telemetry",
              style: { ...sections.length > 0 ? dividerStyle : {}, display: "flex", alignItems: "center", gap: 6 }
            },
            h("div", {
              "data-compaction-telemetry": "true",
              style: { fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: "tabular-nums" }
            }, settledTelemetryItems.join(" · "))
          )
        );
      }
      if (status.skipOnceArmed || skipOnceNotice) {
        sections.push(
          h(
            "div",
            {
              key: "skip-once-armed",
              "data-skip-once-armed": "true",
              style: sectionRowStyle(sections.length > 0, {
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                fontSize: 11,
                color: TOKEN_TEXT_PRIMARY
              })
            },
            h("span", { "aria-hidden": "true", style: statusDotStyle(TOKEN_STATE_WARNING) }),
            skipOnceNotice || tr('skipOnceArmedNotice')
          )
        );
      }
    }
    function appendRecoveryControls(sections, {
      tr,
      view,
      status,
      actionBusy,
      copiedDiagnostic,
      copiedPath,
      confirmAction,
      handlers,
      restoreResult,
      migrationReceipt
    }) {
      if (view.showBreakerRow) {
        sections.push(renderBreakerSection({
          tr,
          hasPrev: sections.length > 0,
          isBypassedActive: view.isBypassedActive,
          pressureBreakerAction: view.pressureBreakerAction,
          status,
          actionBusy,
          copiedDiagnostic,
          confirmAction,
          onToggleBypassConfirm: () => handlers.toggleConfirm("bypass-breaker"),
          onRetry: handlers.onRetry,
          onSkipOnce: handlers.onSkipOnce,
          onBypass: handlers.onBypass,
          onCancelConfirm: handlers.onCancelConfirm,
          onCopyDiagnostic: handlers.onCopyDiagnostic
        }));
      }
      if (view.showResumeRow) {
        sections.push(renderResumableSection({
          tr,
          hasPrev: sections.length > 0,
          resumable: view.resumable,
          actionBusy,
          confirmAction,
          onResume: handlers.onResume,
          onToggleResumeConfirm: () => handlers.toggleConfirm("resume-" + view.resumable.jobId),
          onToggleDiscardConfirm: () => handlers.toggleConfirm("discard-resume"),
          onConfirmDiscard: handlers.onConfirmDiscard,
          onCancelConfirm: handlers.onCancelConfirm
        }));
      }
      if (view.showBiliRow) {
        sections.push(renderBiliCompatSection({
          tr,
          hasPrev: sections.length > 0,
          bili: view.bili,
          isActive: view.isActive,
          actionBusy,
          confirmAction,
          onToggleConvertConfirm: () => handlers.toggleConfirm("convert"),
          onConfirmConvert: handlers.onConfirmConvert,
          onCancelConfirm: handlers.onCancelConfirm,
          onDismiss: handlers.onDismissBiliCompat
        }));
      }
      if (view.showBackupRow) {
        sections.push(renderBackupSection({
          tr,
          hasPrev: sections.length > 0,
          pendingRestore: view.pendingRestore,
          showRestoredBanner: view.showRestoredBanner,
          restoreResult,
          effectiveBackupId: view.effectiveBackupId,
          effectiveBackupPath: view.effectiveBackupPath,
          backupItems: view.backupItems,
          backup: view.backup,
          isActive: view.isActive,
          bili: view.bili,
          status,
          showServerTerminal: view.showServerTerminal,
          migrationReceipt,
          actionBusy,
          copiedPath,
          confirmAction,
          onCopyPath: handlers.onCopyPath,
          onSelectBackup: handlers.onSelectBackup,
          onToggleRestoreConfirm: () => handlers.toggleConfirm("restore"),
          onConfirmRestore: handlers.onConfirmRestore,
          onCancelConfirm: handlers.onCancelConfirm,
          onDismissRestored: handlers.onDismissRestored,
          onDismissReceipt: handlers.onDismissReceipt
        }));
      }
    }
    function appendStorageAndPreheatStatus(sections, { tr, view, actionBusy, handlers }) {
      if (view.showArchiveWarning) {
        sections.push(renderArchiveWarningSection({
          tr,
          hasPrev: sections.length > 0,
          archiveWarning: view.archiveWarning,
          onDismiss: handlers.onDismissArchiveWarning
        }));
      }
      if (view.showSessionMemoryRow && view.sessionMemory) {
        const sm = view.sessionMemory;
        const smText = sm.updating ? formatTemplate(tr('sessionMemoryUpdating'), { used: sm.callsUsed ?? 0, max: sm.maxCalls ?? 0 }) : sm.ready ? formatTemplate(tr('sessionMemoryReady'), { nodes: sm.coveredNodes ?? 0, used: sm.callsUsed ?? 0, max: sm.maxCalls ?? 0 }) : formatTemplate(tr('sessionMemoryActive'), { used: sm.callsUsed ?? 0, max: sm.maxCalls ?? 0 });
        sections.push(
          h("div", {
            key: "session-memory",
            "data-compaction-section": "session-memory",
            style: { ...sections.length > 0 ? dividerStyle : {}, fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: "tabular-nums" }
          }, smText)
        );
      }
      if (view.showSlowNudgeRow && view.slowNudge) {
        sections.push(
          h(
            "div",
            {
              key: "slow-nudge",
              "data-compaction-section": "slow-nudge",
              style: {
                ...sections.length > 0 ? dividerStyle : {},
                display: "flex",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
                fontSize: 11,
                lineHeight: 1.35,
                color: TOKEN_TEXT_SECONDARY
              }
            },
            h(
              "span",
              { style: { flex: 1, minWidth: 180 } },
              formatTemplate(tr('slowNudgeText'), { sec: view.slowNudge.elapsedSec })
            ),
            h("button", {
              type: "button",
              "data-action": "enable-session-memory-jit",
              disabled: actionBusy !== null,
              style: disabledStyle(compactPrimaryButtonStyle, actionBusy !== null),
              onClick: handlers.onEnableSlowNudgeJit
            }, actionBusy === "enabling-jit" ? tr('slowNudgeEnabling') : tr('slowNudgeEnable')),
            h("button", {
              type: "button",
              "data-action": "dismiss-slow-nudge",
              "aria-label": tr('dismiss'),
              title: tr('dismiss'),
              disabled: actionBusy !== null,
              style: compactDismissButtonStyle,
              onClick: handlers.onDismissSlowNudge
            }, "×")
          )
        );
      }
    }
    function buildProgressCardSections(props) {
      const sections = [];
      appendProgressAndWarnings(sections, props);
      appendRecoveryControls(sections, props);
      appendStorageAndPreheatStatus(sections, props);
      return sections;
    }

    // lib/core/text-structure.js
    var INVISIBLE_FORMAT = "​‌‍⁠\uFEFF";
    var INVISIBLE_FORMAT_CHARS = /* @__PURE__ */ new RegExp("[" + INVISIBLE_FORMAT + "]+", "g");
    var LEADING_BLANK = /* @__PURE__ */ new RegExp("^[\\s" + INVISIBLE_FORMAT + "]+");

    // lib/core/types.js
    var UNIVERSAL_ACTORS = Object.freeze(
      /** @type {const} */
      ["human", "assistant", "tool", "system", "agent", "unknown"]
    );
    var UNIVERSAL_MESSAGE_KINDS = Object.freeze(
      /** @type {const} */
      ["message", "checkpoint", "state-snapshot", "foreign-fold"]
    );
    var HOST_TIERS = Object.freeze(
      /** @type {const} */
      [1, 2, 3]
    );

    // lib/config.js
    var DEFAULT_LARGE_WINDOW_REDUCTION_RATIO = 0.25;
    var DEFAULT_CONFIG = Object.freeze({
      // ---- L2 触发 ----
      auto: true,
      idleCompactionMinutes: 0,
      // Independent of auto; 0 = disabled, checked on a new user turn only.
      idleCompactionMinTokens: 0,
      // Minimum context tokens before idle resume triggers compaction; 0 = auto.
      idleRetainTokens: 0,
      // Recent tail tokens preserved on idle resume compaction; 0 = full shrinkable prefix.
      thresholdRatio: 0.8,
      minimumReductionRatio: 0.2,
      // Target total-input reduction per automatic compaction.
      headroomTokens: 33e3,
      // Reserve room for the next response and tool results.
      cachePreservePrefix: true,
      cacheMaxCheckpoints: 4,
      cacheMinSavingsTokens: 4096,
      ...Object.fromEntries(CACHE_TUNING_SPECS.map(({ key, defaultValue }) => [key, defaultValue])),
      minGrowthTokens: 0,
      // 0 = 每次达线都压；>0 表示自上次压缩以来至少增长这么多才压
      // ---- L1 窗口 ----
      windowFallback: 2e5,
      windowClampMin: 65536,
      largeWindowSoftCapTokens: DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS,
      // { "provider/model": 1234567 }
      windowProviderMap: Object.freeze({}),
      allowWindowMapAboveAdapter: false,
      // ---- L3 摘要模型 ----
      summarizationProvider: null,
      summarizationModel: null,
      summarizationFallbacks: Object.freeze([]),
      maxTokens: 8192,
      // Dual-track complete-request limits: token budget uses conservative per-script
      // token estimation against `(window - output - headroom) * summaryInputRatio`;
      // byte hard cap independently bounds serialized UTF-8 payload size.
      summaryInputRatio: 0.85,
      summaryInputMaxBytes: 2097152,
      summaryCjkTokensPerChar: 0.75,
      // Legacy host-schema/spec compatibility placeholder (unused by runtime retry loops;
      // actual summary retries use `summaryRetryCount` / `summaryRetryDelayMs`).
      compactionRetries: 1,
      summaryTimeoutMs: 18e4,
      summaryRetryCount: 2,
      // Additional attempts per unfinished summary/page, including corrective requests.
      summaryRetryDelayMs: 1e3,
      // Exponential delay between attempts, capped at 30 seconds.
      summaryConcurrency: 2,
      // Bounded parallel chunk/page summaries (1 = strict serial, 1..6).
      summaryReasoningEffort: "auto",
      // 'auto' | 'low' | 'none' | 'inherit' | 'minimal' | 'medium' | 'high' | 'xhigh' | 'max'
      language: "auto",
      // 'auto' | 'zh' | 'en'
      // ---- L5 保留 ----
      retainRatio: 0.16,
      retainTokens: null,
      manualRetainRatio: null,
      manualRetainTokens: null,
      // Recent raw quotes are bounded and evicted oldest-first. Current requirements
      // remain audited independently; all original events remain in verified archives.
      preserveRecentMessages: 4,
      preserveRecentUserTokens: 960,
      // ---- L6 溢出 ----
      maxOverflowRetries: 1,
      reactiveStep: 1,
      maxSummaryChunks: 32,
      // Successful bounded chunks, separate from failure retries.
      // ---- L7 失败 ----
      failureThreshold: 3,
      pressureBreakerAction: "confirm",
      // 'confirm' | 'degrade' | 'block'
      // ---- 附加 ----
      proactiveEnabled: true,
      proactiveMinTokens: 8192,
      proactiveMinGrowthTokens: 4096,
      continuationEnabled: true,
      continuationMaxBytes: 98304,
      continuationMemoryBytes: 12288,
      // Bounded working notes; exact requirements remain separate.
      continuationMaxExtraCalls: 4,
      // Persistent extra-call allowance; only a new manual command may renew an exhausted budget.
      archiveEnabled: true,
      archiveDir: null,
      archiveWarnBytes: 512 * 1024 * 1024,
      maxSearchCacheSessionBytes: DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES,
      maxVisibleAttachmentBytes: 16 * 1024 * 1024,
      maxVisibleImages: 24,
      observationMaskingEnabled: true,
      observationMaskThresholdChars: 4e3,
      observationMaskHeadChars: 300,
      observationMaskTailChars: 300,
      auditEnabled: true,
      auditCoverageThreshold: 0.6,
      // ⚠️ 审计发现"约束行不见了"时，默认**中止这次压缩**，不是记条日志了事。
      // 只 warn 的后果是：约束真的丢了，用户却看到压缩"成功"，模型下一轮就按
      // 缺了约束的摘要干活 —— 这种损失在对话里是静默的，事后根本追不回来。
      // 可以显式关掉（`auditBlockOnLoss: false`）来换取"宁可压缩成功"的取舍，
      // 但那是一个需要用户自己做的决定，不是默认行为。
      auditBlockOnLoss: true,
      auditProvenanceBlock: true,
      auditExhaustionPolicy: "fallback",
      // 'fallback' | 'block'
      auditCoverageScope: "recent",
      // 'recent' | 'span-new' | 'all'
      extraReferenceSourceKinds: Object.freeze([]),
      extraReferencePrefixes: Object.freeze([]),
      diskLivenessCheck: true,
      postCompactReinjectEnabled: true,
      postCompactReinjectMaxFiles: 5,
      postCompactReinjectMaxBytes: 24576,
      postCompactReinjectMaxFileBytes: 6144,
      postCompactReinjectExcludeGlobs: Object.freeze([]),
      postCompactReinjectWorkspaceOverrides: Object.freeze({}),
      persistedOutputEnabled: true,
      persistedOutputThresholdChars: 32768,
      persistedOutputHeadChars: 1200,
      persistedOutputTailChars: 1200,
      microcompactEnabled: true,
      microcompactKeepRecentTools: 4,
      microcompactThresholdChars: 2e3,
      microcompactHeadChars: 200,
      microcompactTailChars: 200,
      microcompactRepeatedReadMinChars: 2e3,
      idleFullSummaryEnabled: true,
      idleNonHumanWakeupEnabled: false,
      sessionMemoryMode: "jit",
      // 'off' | 'jit' | 'continuous' (single effective source)
      sessionMemoryEnabled: true,
      sessionMemoryMinTokens: 24576,
      sessionMemoryUpdateIntervalTokens: 16384,
      sessionMemoryUpdateIntervalTurns: 4,
      sessionMemoryCooldownMs: 6e4,
      sessionMemoryMaxBytes: 12288,
      // Per-compaction-cycle background call fuse (resets `callsUsed` to 0 after a committed
      // Weave checkpoint while preserving monotonic `totalCallsUsed`).
      sessionMemoryMaxCallsPerSession: 8,
      contextCollapseEnabled: false,
      contextCollapseMinTokens: 49152,
      contextCollapseMaxSpanTokens: 32768,
      contextCollapseKeepRecentTokens: 8192,
      contextCollapseKeepRecentTurns: 2,
      snipEnabled: true,
      snipKeepRecentTurns: 2,
      snipKeepRecentTokens: 8192,
      snipMinSavingsTokens: 1024,
      snipMaxSpansPerRescue: 4,
      strictHostFingerprints: false,
      debug: false
    });
    for (const { key, defaultValue } of ADVANCED_OVERRIDE_SPECS) {
      if (!Object.hasOwn(DEFAULT_CONFIG, key) || DEFAULT_CONFIG[key] !== defaultValue) {
        throw new Error("Missing or inconsistent default for advanced override: ".concat(key));
      }
    }
    function overrideRootError(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "ADVANCED_OBJECT_REQUIRED";
      const proto = Object.getPrototypeOf(raw);
      if (proto !== null && proto !== Object.prototype) return "ADVANCED_OBJECT_REQUIRED";
      try {
        const json = JSON.stringify(raw);
        let bytes = 0;
        for (const char of json) {
          const cp = char.codePointAt(0);
          bytes += cp <= 127 ? 1 : cp <= 2047 ? 2 : cp <= 65535 ? 3 : 4;
          if (bytes > MAX_ADVANCED_OVERRIDES_BYTES) return "ADVANCED_TOO_LARGE";
        }
      } catch {
        return "ADVANCED_OBJECT_REQUIRED";
      }
      return null;
    }
    function overrideEntryError(key, value) {
      if (["__proto__", "constructor", "prototype"].includes(key)) return "ADVANCED_UNSAFE_KEY";
      if (UI_MANAGED_SETTINGS_KEYS.includes(key)) return "ADVANCED_UI_KEY";
      if (SECURITY_FORBIDDEN_OVERRIDE_KEYS.includes(key)) return "ADVANCED_LOCAL_ONLY";
      const spec = getAdvancedOverrideSpec(key);
      if (!spec) return "ADVANCED_UNKNOWN_KEY";
      return overrideValueError(spec, value);
    }
    var retentionPairs = [["retainRatio", "retainTokens"], ["manualRetainRatio", "manualRetainTokens"]];
    function sanitizeAdvancedOverrides(raw) {
      const reason = overrideRootError(raw);
      if (reason) return { value: null, ignored: [{ key: "(root)", reason }] };
      const value = {};
      const ignored = [];
      for (const key of Object.getOwnPropertyNames(raw)) {
        const entry = raw[key];
        const reason2 = overrideEntryError(key, entry);
        if (reason2) ignored.push({ key, reason: reason2 });
        else value[key] = entry;
      }
      for (const [ratio, tokens] of retentionPairs) {
        if (!Object.hasOwn(raw, ratio) || !Object.hasOwn(raw, tokens) || ratio === "manualRetainRatio" && raw[ratio] == null || raw[tokens] == null) continue;
        for (const key of [ratio, tokens]) {
          if (!Object.hasOwn(value, key)) continue;
          delete value[key];
          ignored.push({ key, reason: "ADVANCED_CONFLICT" });
        }
      }
      return { value, ignored };
    }
    var overrideMessages = {
      ADVANCED_OBJECT_REQUIRED: "Advanced overrides must be a plain JSON object.",
      ADVANCED_TOO_LARGE: "Advanced overrides exceed ".concat(MAX_ADVANCED_OVERRIDES_BYTES, " UTF-8 bytes."),
      ADVANCED_UNSAFE_KEY: "Unsafe object key.",
      ADVANCED_UI_KEY: "Edit this key in the matching control above.",
      ADVANCED_LOCAL_ONLY: "Configure this key in cordis.patch.yml only.",
      ADVANCED_UNKNOWN_KEY: "Unknown advanced override.",
      ADVANCED_INVALID_TYPE: "Wrong value type.",
      ADVANCED_OUT_OF_RANGE: "Value outside the allowed range.",
      ADVANCED_CONFLICT: "These retention settings are mutually exclusive."
    };
    function validateAdvancedOverrides(raw) {
      const { value, ignored } = sanitizeAdvancedOverrides(raw);
      if (!ignored.length) return { ok: true, value };
      const { key: first, reason: code } = ignored[0];
      const key = code === "ADVANCED_CONFLICT" ? retentionPairs.find((pair) => pair.includes(first)).join(" + ") : first;
      const message = overrideMessages[code];
      return value === null ? { ok: false, code, message } : { ok: false, code, key, message: "".concat(key, ": ").concat(message) };
    }
    var OFFICIAL_KEYS = /* @__PURE__ */ new Set([
      "auto",
      "thresholdRatio",
      "headroomTokens",
      "retainRatio",
      "retainTokens",
      "summarizationProvider",
      "summarizationModel",
      "summarizationFallbacks",
      "maxTokens",
      "compactionRetries",
      "maxOverflowRetries",
      "modelPolicies"
    ]);
    var KNOWN_KEYS = /* @__PURE__ */ new Set([...OFFICIAL_KEYS, ...Object.keys(DEFAULT_CONFIG)]);
    var EXPLICIT_CONFIG_KEYS = /* @__PURE__ */ Symbol.for("dsh-compaction-weave.explicitConfigKeys");
    var EXPLICIT_TRACKED_KEYS = Object.freeze([
      "largeWindowSoftCapTokens",
      "minimumReductionRatio",
      "cacheMaxCheckpoints",
      "sessionMemoryMode",
      "sessionMemoryEnabled",
      "preserveRecentMessages",
      "preserveRecentUserTokens",
      "manualRetainRatio",
      "manualRetainTokens",
      "postCompactReinjectMaxFiles",
      "postCompactReinjectMaxBytes",
      "postCompactReinjectMaxFileBytes",
      "persistedOutputThresholdChars"
    ]);
    function resolveEffectiveMinimumReductionRatio(policy, spec) {
      const configured = policy?.minimumReductionRatio ?? DEFAULT_CONFIG.minimumReductionRatio;
      const trueWindow = spec?.safetyWindow ?? spec?.contextWindow ?? 0;
      if (trueWindow >= LARGE_WINDOW_THRESHOLD_TOKENS && configured === DEFAULT_CONFIG.minimumReductionRatio && !policy?.[EXPLICIT_CONFIG_KEYS]?.has("minimumReductionRatio")) {
        return DEFAULT_LARGE_WINDOW_REDUCTION_RATIO;
      }
      return configured;
    }
    function assertBooleanValue(value, name) {
      if (typeof value !== "boolean") {
        throw new Error("compaction-weave: ".concat(name, " must be a boolean"));
      }
      return value;
    }
    function assertBoundedInteger(value, name, min, max) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        throw new Error("compaction-weave: ".concat(name, " must be an integer between ").concat(min, " and ").concat(max));
      }
      return value;
    }
    function normalizePostCompactReinjectEnabled(value = DEFAULT_CONFIG.postCompactReinjectEnabled) {
      return assertBooleanValue(value, "postCompactReinjectEnabled");
    }
    function normalizeObservationMaskingEnabled(value = DEFAULT_CONFIG.observationMaskingEnabled) {
      return assertBooleanValue(value, "observationMaskingEnabled");
    }
    function normalizePostCompactReinjectMaxFiles(value = DEFAULT_CONFIG.postCompactReinjectMaxFiles) {
      return assertBoundedInteger(
        value,
        "postCompactReinjectMaxFiles",
        MIN_POST_COMPACT_REINJECT_MAX_FILES,
        MAX_POST_COMPACT_REINJECT_MAX_FILES
      );
    }
    function normalizePostCompactReinjectMaxBytes(value = DEFAULT_CONFIG.postCompactReinjectMaxBytes) {
      return assertBoundedInteger(
        value,
        "postCompactReinjectMaxBytes",
        MIN_POST_COMPACT_REINJECT_MAX_BYTES,
        MAX_POST_COMPACT_REINJECT_MAX_BYTES
      );
    }
    function normalizePostCompactReinjectMaxFileBytes(value = DEFAULT_CONFIG.postCompactReinjectMaxFileBytes) {
      return assertBoundedInteger(
        value,
        "postCompactReinjectMaxFileBytes",
        MIN_POST_COMPACT_REINJECT_MAX_FILE_BYTES,
        MAX_POST_COMPACT_REINJECT_MAX_FILE_BYTES
      );
    }
    function normalizePostCompactReinjectExcludeGlobs(value = DEFAULT_CONFIG.postCompactReinjectExcludeGlobs) {
      if (!Array.isArray(value)) {
        throw new Error("compaction-weave: postCompactReinjectExcludeGlobs must be an array of non-empty strings");
      }
      if (value.length > MAX_REINJECT_EXCLUDE_GLOBS) {
        throw new Error(
          "compaction-weave: postCompactReinjectExcludeGlobs may contain at most ".concat(MAX_REINJECT_EXCLUDE_GLOBS, " entries")
        );
      }
      const seen = /* @__PURE__ */ new Set();
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        const raw = value[i];
        if (typeof raw !== "string") {
          throw new Error("compaction-weave: postCompactReinjectExcludeGlobs[".concat(i, "] must be a non-empty string"));
        }
        if (raw.includes("\0")) {
          throw new Error("compaction-weave: postCompactReinjectExcludeGlobs[".concat(i, "] must not contain NUL bytes"));
        }
        const trimmed = raw.trim();
        if (trimmed.length === 0 || trimmed.length > MAX_REINJECT_EXCLUDE_GLOB_CHARS) {
          throw new Error(
            "compaction-weave: postCompactReinjectExcludeGlobs[".concat(i, "] trimmed length must be between 1 and ").concat(MAX_REINJECT_EXCLUDE_GLOB_CHARS)
          );
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      }
      return Object.freeze(out);
    }
    function normalizeWorkspaceOverrideKey(rawKey) {
      if (typeof rawKey !== "string") {
        throw new Error("compaction-weave: postCompactReinjectWorkspaceOverrides keys must be non-empty strings");
      }
      if (rawKey.includes("\0")) {
        throw new Error("compaction-weave: postCompactReinjectWorkspaceOverrides keys must not contain NUL bytes");
      }
      let normalized = rawKey.trim().replace(/[\\/]+/g, "/");
      if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
        normalized = normalized.replace(/\/+$/, "");
      }
      if (!normalized || normalized.length > MAX_REINJECT_WORKSPACE_OVERRIDE_KEY_CHARS) {
        throw new Error(
          "compaction-weave: postCompactReinjectWorkspaceOverrides key length must be between 1 and ".concat(MAX_REINJECT_WORKSPACE_OVERRIDE_KEY_CHARS)
        );
      }
      return normalized;
    }
    function normalizePostCompactReinjectWorkspaceOverrides(value = DEFAULT_CONFIG.postCompactReinjectWorkspaceOverrides) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("compaction-weave: postCompactReinjectWorkspaceOverrides must be a plain object mapping workspace paths to booleans");
      }
      const entries = Object.entries(value);
      if (entries.length > MAX_REINJECT_WORKSPACE_OVERRIDES) {
        throw new Error(
          "compaction-weave: postCompactReinjectWorkspaceOverrides may contain at most ".concat(MAX_REINJECT_WORKSPACE_OVERRIDES, " entries")
        );
      }
      const out = {};
      for (const [rawKey, rawVal] of entries) {
        if (typeof rawVal !== "boolean") {
          throw new Error('compaction-weave: postCompactReinjectWorkspaceOverrides["'.concat(rawKey, '"] must be a boolean'));
        }
        const key = normalizeWorkspaceOverrideKey(rawKey);
        out[key] = rawVal;
      }
      return Object.freeze(out);
    }
    function normalizeSnipEnabled(value = DEFAULT_CONFIG.snipEnabled) {
      return assertBooleanValue(value, "snipEnabled");
    }
    function normalizeSnipKeepRecentTurns(value = DEFAULT_CONFIG.snipKeepRecentTurns) {
      return assertBoundedInteger(
        value,
        "snipKeepRecentTurns",
        MIN_SNIP_KEEP_RECENT_TURNS,
        MAX_SNIP_KEEP_RECENT_TURNS
      );
    }
    function normalizeSnipKeepRecentTokens(value = DEFAULT_CONFIG.snipKeepRecentTokens) {
      return assertBoundedInteger(
        value,
        "snipKeepRecentTokens",
        MIN_SNIP_KEEP_RECENT_TOKENS,
        MAX_SNIP_KEEP_RECENT_TOKENS
      );
    }
    function normalizeSnipMinSavingsTokens(value = DEFAULT_CONFIG.snipMinSavingsTokens) {
      return assertBoundedInteger(
        value,
        "snipMinSavingsTokens",
        MIN_SNIP_MIN_SAVINGS_TOKENS,
        MAX_SNIP_MIN_SAVINGS_TOKENS
      );
    }
    function normalizeSnipMaxSpansPerRescue(value = DEFAULT_CONFIG.snipMaxSpansPerRescue) {
      return assertBoundedInteger(
        value,
        "snipMaxSpansPerRescue",
        MIN_SNIP_MAX_SPANS_PER_RESCUE,
        MAX_SNIP_MAX_SPANS_PER_RESCUE
      );
    }
    function normalizeSummaryConcurrency(value = DEFAULT_CONFIG.summaryConcurrency) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_SUMMARY_CONCURRENCY || value > MAX_SUMMARY_CONCURRENCY) {
        throw new Error(
          "compaction-weave: summaryConcurrency must be an integer between ".concat(MIN_SUMMARY_CONCURRENCY, " and ").concat(MAX_SUMMARY_CONCURRENCY)
        );
      }
      return value;
    }
    function normalizeSummaryReasoningEffort(value = DEFAULT_CONFIG.summaryReasoningEffort) {
      if (typeof value !== "string" || !SUMMARY_REASONING_EFFORTS.includes(value)) {
        throw new Error(
          "compaction-weave: summaryReasoningEffort must be one of ".concat(SUMMARY_REASONING_EFFORTS.join(", "))
        );
      }
      return value;
    }
    function normalizeSummaryCjkTokensPerChar(value = DEFAULT_CONFIG.summaryCjkTokensPerChar) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_SUMMARY_CJK_TOKENS_PER_CHAR || value > MAX_SUMMARY_CJK_TOKENS_PER_CHAR) {
        throw new Error(
          "compaction-weave: summaryCjkTokensPerChar must be a finite number between ".concat(MIN_SUMMARY_CJK_TOKENS_PER_CHAR, " and ").concat(MAX_SUMMARY_CJK_TOKENS_PER_CHAR)
        );
      }
      return Math.round(value * 100) / 100;
    }
    function normalizeAuditCoverageScope(value = DEFAULT_CONFIG.auditCoverageScope) {
      if (typeof value !== "string" || !AUDIT_COVERAGE_SCOPES.includes(value)) {
        throw new Error(
          "compaction-weave: auditCoverageScope must be one of ".concat(AUDIT_COVERAGE_SCOPES.join(", "))
        );
      }
      return value;
    }
    var MAX_SUMMARIZATION_FALLBACKS = 4;
    function normalizeSummarizationFallbacks(value = DEFAULT_CONFIG.summarizationFallbacks, name = "summarizationFallbacks") {
      if (value === void 0 || value === null) return Object.freeze([]);
      if (!Array.isArray(value)) {
        throw new Error("compaction-weave: ".concat(name, " must be an array of { provider, model } objects"));
      }
      if (value.length > MAX_SUMMARIZATION_FALLBACKS) {
        throw new Error("compaction-weave: ".concat(name, " may contain at most ").concat(MAX_SUMMARIZATION_FALLBACKS, " entries"));
      }
      const seen = /* @__PURE__ */ new Set();
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new Error("compaction-weave: ".concat(name, "[").concat(i, "] must be a { provider, model } object"));
        }
        for (const key of Object.keys(item)) {
          if (key !== "provider" && key !== "model") {
            throw new Error("compaction-weave: ".concat(name, "[").concat(i, ']: unknown key "').concat(key, '"'));
          }
        }
        if (typeof item.provider !== "string" || item.provider.trim().length === 0) {
          throw new Error("compaction-weave: ".concat(name, "[").concat(i, "].provider must be a non-empty string"));
        }
        if (typeof item.model !== "string" || item.model.trim().length === 0) {
          throw new Error("compaction-weave: ".concat(name, "[").concat(i, "].model must be a non-empty string"));
        }
        const provider = item.provider.trim();
        const model = item.model.trim();
        const routeKey = "".concat(provider, "/").concat(model);
        if (!seen.has(routeKey)) {
          seen.add(routeKey);
          out.push(Object.freeze({ provider, model }));
        }
      }
      return Object.freeze(out);
    }
    function normalizeMaxTokens(value, fallback) {
      if (value === void 0 || value === null) return fallback;
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
        throw new Error("compaction-weave: maxTokens (".concat(String(value), ") must be a positive integer"));
      }
      return Math.min(value, 1e6);
    }
    function isValidProviderMapKey(key) {
      if (typeof key !== "string" || key.length === 0 || key !== key.trim()) return false;
      if (key.endsWith("/*")) {
        const prefix = key.slice(0, -2);
        return prefix.length > 0 && !prefix.startsWith("/") && !prefix.endsWith("/") && !prefix.includes("*");
      }
      return !key.includes("*") && key.includes("/") && !key.startsWith("/") && !key.endsWith("/");
    }
    function normalizeCacheTuning(input, modelName = "") {
      const result = {};
      for (const spec of CACHE_TUNING_SPECS) {
        const value = input[spec.key];
        if (value === void 0) {
          if (!modelName) result[spec.key] = spec.defaultValue;
          continue;
        }
        if (overrideValueError(spec, value)) {
          const name = modelName ? "".concat(modelName, ".").concat(spec.key) : spec.key;
          throw new Error("compaction-weave: ".concat(name, " must be ").concat(spec.nullable ? "null or " : "").concat(spec.type, " in [").concat(spec.min, ", ").concat(spec.max, "]"));
        }
        result[spec.key] = value;
      }
      return result;
    }
    var MODEL_POLICY_KEYS = /* @__PURE__ */ new Set([
      "provider",
      "model",
      ...CACHE_TUNING_SPECS.map((spec) => spec.key),
      "stripsPriorTurnReasoning",
      "thresholdRatio",
      "minimumReductionRatio",
      "largeWindowSoftCapTokens",
      "headroomTokens",
      "retainRatio",
      "retainTokens",
      "manualRetainRatio",
      "manualRetainTokens",
      "summarizationProvider",
      "summarizationModel",
      "summarizationFallbacks",
      "maxTokens",
      "compactionRetries",
      "maxOverflowRetries",
      "summaryConcurrency",
      "summaryReasoningEffort",
      "summaryCjkTokensPerChar",
      "auditCoverageScope",
      "observationMaskingEnabled",
      "postCompactReinjectEnabled",
      "postCompactReinjectMaxFiles",
      "postCompactReinjectMaxBytes",
      "postCompactReinjectMaxFileBytes",
      "postCompactReinjectExcludeGlobs",
      "postCompactReinjectWorkspaceOverrides",
      "snipEnabled",
      "snipKeepRecentTurns",
      "snipKeepRecentTokens",
      "snipMinSavingsTokens",
      "snipMaxSpansPerRescue"
    ]);
    function assertRatio(name, value) {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
        throw new Error("compaction-weave: ".concat(name, " must be a number in (0, 1]"));
      }
    }
    function assertInteger(name, value, min) {
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < min) {
        throw new Error("compaction-weave: ".concat(name, " must be an integer >= ").concat(min));
      }
    }
    function resolveLargeWindowSoftCapTokens(value, name = "largeWindowSoftCapTokens") {
      if (value === void 0) return DEFAULT_CONFIG.largeWindowSoftCapTokens;
      if (value === 0) return 0;
      if (!Number.isInteger(value) || value < MIN_LARGE_WINDOW_SOFT_CAP_TOKENS || value > MAX_LARGE_WINDOW_SOFT_CAP_TOKENS) {
        throw new Error("compaction-weave: ".concat(name, " must be 0 or an integer between ").concat(MIN_LARGE_WINDOW_SOFT_CAP_TOKENS, " and ").concat(MAX_LARGE_WINDOW_SOFT_CAP_TOKENS));
      }
      return value;
    }
    function normalizeNullableManualRetainRatio(name, value) {
      if (value === void 0 || value === null) return null;
      if (overrideValueError(getAdvancedOverrideSpec("manualRetainRatio"), value)) {
        throw new Error("compaction-weave: ".concat(name, " must be null or a finite number in [0, 0.99]"));
      }
      return value;
    }
    function normalizeNullableManualRetainTokens(name, value) {
      if (value === void 0 || value === null) return null;
      if (overrideValueError(getAdvancedOverrideSpec("manualRetainTokens"), value)) {
        throw new Error("compaction-weave: ".concat(name, " must be null or a non-negative integer"));
      }
      return value;
    }
    function normalizeModelPolicies(raw) {
      if (raw === void 0 || raw === null) return Object.freeze([]);
      if (!Array.isArray(raw)) {
        throw new Error("compaction-weave: modelPolicies must be an array");
      }
      const seen = /* @__PURE__ */ new Set();
      const out = [];
      for (let index = 0; index < raw.length; index += 1) {
        const name = "modelPolicies[".concat(index, "]");
        const item = raw[index];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new Error("compaction-weave: ".concat(name, " must be an object"));
        }
        for (const key2 of Object.keys(item)) {
          if (!MODEL_POLICY_KEYS.has(key2)) {
            throw new Error("compaction-weave: ".concat(name, ': unknown key "').concat(key2, '"'));
          }
        }
        const provider = item.provider;
        const model = item.model;
        if (typeof provider !== "string" || provider.length === 0) {
          throw new Error("compaction-weave: ".concat(name, ".provider must be a non-empty string"));
        }
        if (typeof model !== "string" || model.length === 0) {
          throw new Error("compaction-weave: ".concat(name, ".model must be a non-empty string"));
        }
        const key = "".concat(provider, "/").concat(model);
        if (seen.has(key)) {
          throw new Error("compaction-weave: duplicate model policy for ".concat(key));
        }
        seen.add(key);
        const policy = { provider, model, ...normalizeCacheTuning(item, name) };
        if (item.stripsPriorTurnReasoning !== void 0) {
          policy.stripsPriorTurnReasoning = assertBooleanValue(item.stripsPriorTurnReasoning, "".concat(name, ".stripsPriorTurnReasoning"));
        }
        if (item.thresholdRatio !== void 0) {
          assertRatio("".concat(name, ".thresholdRatio"), item.thresholdRatio);
          policy.thresholdRatio = item.thresholdRatio;
        }
        if (item.largeWindowSoftCapTokens !== void 0) {
          policy.largeWindowSoftCapTokens = resolveLargeWindowSoftCapTokens(item.largeWindowSoftCapTokens, "".concat(name, ".largeWindowSoftCapTokens"));
        }
        if (item.minimumReductionRatio !== void 0) {
          const ratio = item.minimumReductionRatio;
          if (!Number.isFinite(ratio) || ratio < MIN_REDUCTION_RATIO || ratio > MAX_REDUCTION_RATIO) {
            throw new Error("compaction-weave: ".concat(name, ".minimumReductionRatio must be a number between ").concat(MIN_REDUCTION_RATIO, " and ").concat(MAX_REDUCTION_RATIO));
          }
          policy.minimumReductionRatio = ratio;
        }
        if (item.headroomTokens !== void 0) {
          assertInteger("".concat(name, ".headroomTokens"), item.headroomTokens, 0);
          policy.headroomTokens = item.headroomTokens;
        }
        if (item.retainRatio !== void 0 && item.retainTokens !== void 0) {
          throw new Error("compaction-weave: ".concat(name, ": retainRatio and retainTokens are mutually exclusive"));
        }
        if (item.retainRatio !== void 0) {
          assertRatio("".concat(name, ".retainRatio"), item.retainRatio);
          policy.retainRatio = item.retainRatio;
        }
        if (item.retainTokens !== void 0) {
          assertInteger("".concat(name, ".retainTokens"), item.retainTokens, 0);
          policy.retainTokens = item.retainTokens;
        }
        if (item.manualRetainRatio !== void 0 && item.manualRetainRatio !== null && item.manualRetainTokens !== void 0 && item.manualRetainTokens !== null) {
          throw new Error("compaction-weave: ".concat(name, ": manualRetainRatio and manualRetainTokens are mutually exclusive"));
        }
        if (item.manualRetainRatio !== void 0) {
          policy.manualRetainRatio = normalizeNullableManualRetainRatio("".concat(name, ".manualRetainRatio"), item.manualRetainRatio);
        }
        if (item.manualRetainTokens !== void 0) {
          policy.manualRetainTokens = normalizeNullableManualRetainTokens("".concat(name, ".manualRetainTokens"), item.manualRetainTokens);
        }
        if (item.maxTokens !== void 0) {
          assertInteger("".concat(name, ".maxTokens"), item.maxTokens, 1);
          policy.maxTokens = normalizeMaxTokens(item.maxTokens, DEFAULT_CONFIG.maxTokens);
        }
        if (item.compactionRetries !== void 0) {
          assertInteger("".concat(name, ".compactionRetries"), item.compactionRetries, 0);
          policy.compactionRetries = item.compactionRetries;
        }
        if (item.maxOverflowRetries !== void 0) {
          assertInteger("".concat(name, ".maxOverflowRetries"), item.maxOverflowRetries, 0);
          policy.maxOverflowRetries = item.maxOverflowRetries;
        }
        if (item.summaryConcurrency !== void 0) {
          policy.summaryConcurrency = normalizeSummaryConcurrency(item.summaryConcurrency);
        }
        if (item.summaryReasoningEffort !== void 0) {
          policy.summaryReasoningEffort = normalizeSummaryReasoningEffort(item.summaryReasoningEffort);
        }
        if (item.summaryCjkTokensPerChar !== void 0) {
          policy.summaryCjkTokensPerChar = normalizeSummaryCjkTokensPerChar(item.summaryCjkTokensPerChar);
        }
        if (item.auditCoverageScope !== void 0) {
          policy.auditCoverageScope = normalizeAuditCoverageScope(item.auditCoverageScope);
        }
        if (item.observationMaskingEnabled !== void 0) {
          policy.observationMaskingEnabled = normalizeObservationMaskingEnabled(item.observationMaskingEnabled);
        }
        if (item.postCompactReinjectEnabled !== void 0) {
          policy.postCompactReinjectEnabled = normalizePostCompactReinjectEnabled(item.postCompactReinjectEnabled);
        }
        if (item.postCompactReinjectMaxFiles !== void 0) {
          policy.postCompactReinjectMaxFiles = normalizePostCompactReinjectMaxFiles(item.postCompactReinjectMaxFiles);
        }
        if (item.postCompactReinjectMaxBytes !== void 0) {
          policy.postCompactReinjectMaxBytes = normalizePostCompactReinjectMaxBytes(item.postCompactReinjectMaxBytes);
        }
        if (item.postCompactReinjectMaxFileBytes !== void 0) {
          policy.postCompactReinjectMaxFileBytes = normalizePostCompactReinjectMaxFileBytes(item.postCompactReinjectMaxFileBytes);
        }
        if (item.postCompactReinjectExcludeGlobs !== void 0) {
          policy.postCompactReinjectExcludeGlobs = normalizePostCompactReinjectExcludeGlobs(item.postCompactReinjectExcludeGlobs);
        }
        if (item.postCompactReinjectWorkspaceOverrides !== void 0) {
          policy.postCompactReinjectWorkspaceOverrides = normalizePostCompactReinjectWorkspaceOverrides(
            item.postCompactReinjectWorkspaceOverrides
          );
        }
        if (item.snipEnabled !== void 0) {
          policy.snipEnabled = normalizeSnipEnabled(item.snipEnabled);
        }
        if (item.snipKeepRecentTurns !== void 0) {
          policy.snipKeepRecentTurns = normalizeSnipKeepRecentTurns(item.snipKeepRecentTurns);
        }
        if (item.snipKeepRecentTokens !== void 0) {
          policy.snipKeepRecentTokens = normalizeSnipKeepRecentTokens(item.snipKeepRecentTokens);
        }
        if (item.snipMinSavingsTokens !== void 0) {
          policy.snipMinSavingsTokens = normalizeSnipMinSavingsTokens(item.snipMinSavingsTokens);
        }
        if (item.snipMaxSpansPerRescue !== void 0) {
          policy.snipMaxSpansPerRescue = normalizeSnipMaxSpansPerRescue(item.snipMaxSpansPerRescue);
        }
        const sumProvider = item.summarizationProvider;
        const sumModel = item.summarizationModel;
        if (sumProvider !== void 0 || sumModel !== void 0) {
          if (typeof sumProvider !== "string" || typeof sumModel !== "string" || sumProvider.length === 0 !== (sumModel.length === 0)) {
            throw new Error(
              "compaction-weave: ".concat(name, ": summarizationProvider and summarizationModel must be set together as an empty or non-empty pair")
            );
          }
          policy.summarizationProvider = sumProvider;
          policy.summarizationModel = sumModel;
        }
        if (item.summarizationFallbacks !== void 0) {
          policy.summarizationFallbacks = normalizeSummarizationFallbacks(
            item.summarizationFallbacks,
            "".concat(name, ".summarizationFallbacks")
          );
        }
        out.push(Object.freeze(policy));
      }
      return Object.freeze(out);
    }
    var CLAMPED_NUMERIC_BOUNDS = Object.freeze([
      ...["continuationMaxBytes", "continuationMemoryBytes", "continuationMaxExtraCalls"].map((key) => {
        const { min, max } = getAdvancedOverrideSpec(key);
        return [key, min, max];
      }),
      ["maxSearchCacheSessionBytes", MIN_MAX_SEARCH_CACHE_SESSION_BYTES, MAX_MAX_SEARCH_CACHE_SESSION_BYTES]
    ]);

    // lib/window.js
    function isPositiveFiniteWindow(value) {
      return typeof value === "number" && Number.isFinite(value) && value > 0;
    }
    function lookupProviderWindow(providerMap, provider, model) {
      if (!providerMap || typeof providerMap !== "object" || Array.isArray(providerMap)) return null;
      const p = typeof provider === "string" && provider.length > 0 && provider === provider.trim() && !provider.includes("*") ? provider : "";
      if (!p) return null;
      const m = typeof model === "string" && model.length > 0 && model === model.trim() && !model.includes("*") ? model : "";
      if (m) {
        const exactKey = "".concat(p, "/").concat(m);
        if (Object.hasOwn(providerMap, exactKey) && isPositiveFiniteWindow(providerMap[exactKey])) {
          return { value: providerMap[exactKey], matchKind: "exact" };
        }
      }
      const wildcardKey = "".concat(p, "/*");
      if (Object.hasOwn(providerMap, wildcardKey) && isPositiveFiniteWindow(providerMap[wildcardKey])) {
        return { value: providerMap[wildcardKey], matchKind: "provider-wildcard" };
      }
      return null;
    }
    function projectLockedWindow({
      previous = null,
      provider = void 0,
      model = void 0,
      adapterWindow = void 0,
      providerMap = null,
      fallback = 2e5,
      clampMin = 65536,
      allowWindowMapAboveAdapter = false
    } = {}) {
      const hasRoute = typeof provider === "string" && provider.length > 0 && typeof model === "string" && model.length > 0;
      const matched = lookupProviderWindow(providerMap, provider, model);
      const exactMapped = matched?.matchKind === "exact" ? matched.value : void 0;
      const wildcardMapped = matched?.matchKind === "provider-wildcard" ? matched.value : void 0;
      const overrideAboveAdapter = allowWindowMapAboveAdapter === true && exactMapped !== void 0;
      const validAdapter = isPositiveFiniteWindow(adapterWindow) ? Math.round(adapterWindow) : void 0;
      const source = exactMapped !== void 0 ? "config" : validAdapter !== void 0 ? "adapter" : wildcardMapped !== void 0 ? "config" : "fallback";
      const currentIsTrusted = source === "config" || source === "adapter";
      const fallbackFloor = Math.max(fallback, clampMin);
      const candidate = exactMapped ?? validAdapter ?? wildcardMapped ?? fallbackFloor;
      if (!isPositiveFiniteWindow(candidate)) throw new Error("invalid context window");
      const prevCeiling = isPositiveFiniteWindow(previous?.adapterCeiling) ? Math.round(previous.adapterCeiling) : previous?.source === "adapter" && isPositiveFiniteWindow(previous.window) ? Math.round(previous.window) : void 0;
      const nextAdapterCeiling = validAdapter !== void 0 && prevCeiling !== void 0 ? Math.min(validAdapter, prevCeiling) : validAdapter ?? prevCeiling;
      const safetyValues = [matched?.value, validAdapter, nextAdapterCeiling].filter(isPositiveFiniteWindow);
      const safetyCandidate = overrideAboveAdapter ? exactMapped : safetyValues.length > 0 ? Math.min(...safetyValues) : fallbackFloor;
      let nextEntry;
      const routeFields = hasRoute ? { provider, model } : previous?.provider && previous?.model ? { provider: previous.provider, model: previous.model } : {};
      const exactMappedField = exactMapped === safetyCandidate ? { mappedWindow: exactMapped } : {};
      const wildcardField = exactMapped === void 0 && wildcardMapped !== void 0 ? { wildcardMapped: true } : {};
      const overrideField = overrideAboveAdapter ? { overrideAboveAdapter: true } : {};
      const ceilingField = nextAdapterCeiling !== void 0 ? { adapterCeiling: nextAdapterCeiling } : {};
      if (!previous) {
        nextEntry = {
          window: candidate,
          firstResolved: candidate,
          safetyWindow: safetyCandidate,
          source,
          trusted: currentIsTrusted,
          ...hasRoute ? { provider, model } : {},
          ...exactMappedField,
          ...wildcardField,
          ...overrideField,
          ...ceilingField
        };
      } else if (isUntrustedWindowRecord(previous, fallbackFloor, hasRoute)) {
        if (currentIsTrusted) {
          nextEntry = {
            window: candidate,
            firstResolved: candidate,
            safetyWindow: safetyCandidate,
            source,
            trusted: true,
            ...hasRoute ? { provider, model } : {},
            ...exactMappedField,
            ...wildcardField,
            ...overrideField,
            ...ceilingField
          };
        } else {
          const cappedSafety = nextAdapterCeiling !== void 0 ? Math.min(previous.safetyWindow, nextAdapterCeiling) : previous.safetyWindow;
          const cappedWindow = nextAdapterCeiling !== void 0 ? Math.min(previous.window, nextAdapterCeiling) : previous.window;
          nextEntry = {
            window: cappedWindow,
            firstResolved: previous.firstResolved,
            safetyWindow: cappedSafety,
            source: "fallback",
            trusted: false,
            ...hasRoute ? { provider, model } : {},
            ...ceilingField
          };
        }
      } else if (!currentIsTrusted) {
        if (previous.wildcardMapped === true && wildcardMapped === void 0 && exactMapped === void 0) {
          const relaxedWindow = nextAdapterCeiling !== void 0 ? Math.min(fallbackFloor, nextAdapterCeiling) : fallbackFloor;
          nextEntry = {
            window: relaxedWindow,
            firstResolved: relaxedWindow,
            safetyWindow: relaxedWindow,
            source: "fallback",
            trusted: false,
            ...routeFields,
            ...ceilingField
          };
        } else if (previous.overrideAboveAdapter === true && !overrideAboveAdapter) {
          const clamped = nextAdapterCeiling !== void 0 ? nextAdapterCeiling : fallbackFloor;
          nextEntry = {
            window: clamped,
            firstResolved: clamped,
            safetyWindow: clamped,
            source: nextAdapterCeiling !== void 0 ? "locked" : "fallback",
            trusted: nextAdapterCeiling !== void 0,
            ...routeFields,
            ...ceilingField
          };
        } else {
          nextEntry = {
            window: previous.window,
            firstResolved: previous.firstResolved,
            safetyWindow: previous.safetyWindow,
            source: previous.source === "config" && previous.mappedWindow == null ? "config" : "locked",
            trusted: true,
            ...routeFields,
            ...previous.mappedWindow != null ? { mappedWindow: previous.mappedWindow } : {},
            ...previous.wildcardMapped === true ? { wildcardMapped: true } : {},
            ...previous.overrideAboveAdapter === true ? { overrideAboveAdapter: true } : {},
            ...ceilingField
          };
        }
      } else {
        const hasLegacyCeilingRisk = previous.mappedWindow == null && previous.adapterCeiling == null && isPositiveFiniteWindow(previous.safetyWindow) && isPositiveFiniteWindow(previous.window) && previous.safetyWindow < previous.window && validAdapter === void 0;
        const overrideChanged = Boolean(previous.overrideAboveAdapter) !== overrideAboveAdapter;
        const wildcardRemoved = previous.wildcardMapped === true && wildcardMapped === void 0 && exactMapped === void 0;
        const exactMapChanged = !hasLegacyCeilingRisk && (overrideChanged || exactMapped !== void 0 && (previous.wildcardMapped || previous.mappedWindow !== exactMappedField.mappedWindow) || exactMapped === void 0 && (previous.mappedWindow != null || previous.source === "config"));
        if (wildcardRemoved) {
          nextEntry = {
            window: candidate,
            firstResolved: candidate,
            safetyWindow: safetyCandidate,
            source,
            trusted: currentIsTrusted,
            ...routeFields,
            ...exactMappedField,
            ...overrideField,
            ...ceilingField
          };
        } else if (exactMapChanged) {
          const nextWindow = overrideAboveAdapter ? exactMapped : previous.overrideAboveAdapter === true ? safetyCandidate : Math.max(previous.window, safetyCandidate);
          nextEntry = {
            window: nextWindow,
            firstResolved: nextWindow,
            safetyWindow: safetyCandidate,
            source: "locked",
            trusted: true,
            ...routeFields,
            ...exactMappedField,
            ...wildcardField,
            ...overrideField,
            ...ceilingField
          };
        } else {
          nextEntry = {
            window: previous.window,
            firstResolved: previous.firstResolved,
            safetyWindow: Math.min(previous.safetyWindow, safetyCandidate),
            source: "locked",
            trusted: true,
            ...routeFields,
            ...hasLegacyCeilingRisk ? {} : exactMappedField,
            ...wildcardField,
            ...overrideField,
            ...ceilingField
          };
        }
      }
      return { entry: nextEntry, matched, fallbackFloor };
    }
    function resolveScaledReservedCompletionTokens({ safetyWindow, adapterWindow, rawReserved, matchedMap }) {
      if (matchedMap?.value !== safetyWindow || !Number.isFinite(safetyWindow) || safetyWindow <= 0 || !Number.isFinite(adapterWindow) || adapterWindow <= safetyWindow || adapterWindow <= rawReserved || !Number.isFinite(rawReserved) || rawReserved <= 0) {
        return rawReserved;
      }
      let scaled;
      if (Number.isSafeInteger(rawReserved) && Number.isSafeInteger(safetyWindow) && Number.isSafeInteger(adapterWindow)) {
        const product = rawReserved * safetyWindow;
        scaled = Number.isSafeInteger(product) ? Math.floor(product / adapterWindow) : Number(BigInt(rawReserved) * BigInt(safetyWindow) / BigInt(adapterWindow));
      } else {
        scaled = Math.floor(rawReserved / adapterWindow * safetyWindow);
      }
      return Math.min(rawReserved, Math.max(0, scaled), Math.max(0, safetyWindow - 1));
    }
    function evaluateWindowBudgetGuard({
      provider = null,
      model = null,
      liveAdapterWindow = null,
      adapterWindow = null,
      rawReserved = null,
      effectiveFallback = null,
      clampMin = 65536,
      effectiveMap = null,
      lockedEntry = null,
      allowWindowMapAboveAdapter = false
    } = {}) {
      if (typeof rawReserved !== "number" || !Number.isFinite(rawReserved) || rawReserved < 0) {
        return null;
      }
      const validAdapter = isPositiveFiniteWindow(liveAdapterWindow) ? Math.round(liveAdapterWindow) : isPositiveFiniteWindow(adapterWindow) ? Math.round(adapterWindow) : void 0;
      const safeClampMin = isPositiveFiniteWindow(clampMin) ? Math.round(clampMin) : 65536;
      const fallbackNum = isPositiveFiniteWindow(effectiveFallback) ? Math.round(effectiveFallback) : 2e5;
      const previous = lockedEntry && typeof lockedEntry === "object" ? lockedEntry : null;
      const { entry, matched, fallbackFloor } = projectLockedWindow({
        previous,
        provider: provider ?? void 0,
        model: model ?? void 0,
        adapterWindow: validAdapter,
        providerMap: effectiveMap,
        fallback: fallbackNum,
        clampMin: safeClampMin,
        allowWindowMapAboveAdapter: allowWindowMapAboveAdapter === true
      });
      const windowUsed = isPositiveFiniteWindow(entry?.safetyWindow) ? Math.round(entry.safetyWindow) : null;
      if (!isPositiveFiniteWindow(windowUsed)) {
        return null;
      }
      const matchedKey = matched ? matched.matchKind === "exact" ? "".concat(provider, "/").concat(model) : "".concat(provider, "/*") : null;
      const effectiveReserved = resolveScaledReservedCompletionTokens({
        safetyWindow: windowUsed,
        adapterWindow: validAdapter,
        rawReserved,
        matchedMap: matched
      });
      const scaled = effectiveReserved !== rawReserved;
      const targetKind = matched ? "map" : validAdapter !== void 0 ? "adapter" : "fallback";
      return {
        targetKind,
        matchedKey,
        matchedValue: matched ? matched.value : null,
        window: windowUsed,
        fallbackFloor,
        fallbackBudget: fallbackFloor - rawReserved,
        rawReserved,
        effectiveReserved,
        scaled,
        effectiveBudget: windowUsed - effectiveReserved
      };
    }
    function isUntrustedWindowRecord(rec, fallbackFloor, hasRoute) {
      if (!rec || typeof rec !== "object") return false;
      if (rec.source === "fallback" || rec.trusted === false) return true;
      return Boolean(
        hasRoute && rec.provider === void 0 && rec.model === void 0 && rec.byRoute === void 0 && rec.trusted === void 0 && (rec.safetyWindow === fallbackFloor || rec.safetyWindow === 2e5) && (rec.source === "fallback" || rec.source === "locked")
      );
    }

    // lib/client/model-policies-editor.js
    function clonePlainObject(item) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return {};
      try {
        return JSON.parse(JSON.stringify(item));
      } catch {
        return { ...item };
      }
    }
    function emptyModelPolicyRow() {
      return {
        provider: "",
        model: "",
        thresholdRatio: "",
        retainRatio: "",
        retainTokens: "",
        headroomTokens: "",
        summarizationProvider: "",
        summarizationModel: "",
        _raw: null,
        _summaryEdited: false
      };
    }
    function decodeModelPoliciesRows(raw) {
      if (!Array.isArray(raw)) return [];
      return raw.filter((item) => item && typeof item === "object" && !Array.isArray(item)).map((item) => ({
        provider: typeof item.provider === "string" ? item.provider : "",
        model: typeof item.model === "string" ? item.model : "",
        thresholdRatio: item.thresholdRatio === void 0 ? "" : String(item.thresholdRatio),
        retainRatio: item.retainRatio === void 0 ? "" : String(item.retainRatio),
        retainTokens: item.retainTokens === void 0 ? "" : String(item.retainTokens),
        headroomTokens: item.headroomTokens === void 0 ? "" : String(item.headroomTokens),
        summarizationProvider: typeof item.summarizationProvider === "string" ? item.summarizationProvider : "",
        summarizationModel: typeof item.summarizationModel === "string" ? item.summarizationModel : "",
        _raw: clonePlainObject(item),
        _summaryEdited: false
      }));
    }
    function parseOptionalNumber(raw, { integer: integer2 = false } = {}) {
      const text = String(raw ?? "").trim();
      if (text === "") return { ok: true, empty: true, value: void 0 };
      const n = Number(text);
      if (!Number.isFinite(n)) return { ok: false, empty: false, value: void 0 };
      if (integer2 && !Number.isInteger(n)) return { ok: false, empty: false, value: void 0 };
      return { ok: true, empty: false, value: n };
    }
    function parseAndValidateModelPolicyRows(rows, t) {
      if (!Array.isArray(rows) || rows.length === 0) return { ok: true, value: [] };
      const candidates = [];
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i] ?? {};
        const provider = String(row.provider ?? "").trim();
        const model = String(row.model ?? "").trim();
        if (!provider || !model) {
          return {
            ok: false,
            error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: t('modelPolicyMissingRoute') })
          };
        }
        const item = row._raw && typeof row._raw === "object" && !Array.isArray(row._raw) ? clonePlainObject(row._raw) : {};
        item.provider = provider;
        item.model = model;
        const thresh = parseOptionalNumber(row.thresholdRatio);
        if (!thresh.ok) {
          return { ok: false, error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: "thresholdRatio" }) };
        }
        if (!thresh.empty) item.thresholdRatio = thresh.value;
        else delete item.thresholdRatio;
        const retRatio = parseOptionalNumber(row.retainRatio);
        if (!retRatio.ok) {
          return { ok: false, error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: "retainRatio" }) };
        }
        if (!retRatio.empty) item.retainRatio = retRatio.value;
        else delete item.retainRatio;
        const retTok = parseOptionalNumber(row.retainTokens, { integer: true });
        if (!retTok.ok) {
          return { ok: false, error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: "retainTokens" }) };
        }
        if (!retTok.empty) item.retainTokens = retTok.value;
        else delete item.retainTokens;
        const headroom = parseOptionalNumber(row.headroomTokens, { integer: true });
        if (!headroom.ok) {
          return { ok: false, error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: "headroomTokens" }) };
        }
        if (!headroom.empty) item.headroomTokens = headroom.value;
        else delete item.headroomTokens;
        const sumProv = String(row.summarizationProvider ?? "").trim();
        const sumModel = String(row.summarizationModel ?? "").trim();
        const hadEmptyPair = Boolean(
          row._raw && Object.hasOwn(row._raw, "summarizationProvider") && Object.hasOwn(row._raw, "summarizationModel") && row._raw.summarizationProvider === "" && row._raw.summarizationModel === ""
        );
        if (sumProv || sumModel) {
          item.summarizationProvider = sumProv;
          item.summarizationModel = sumModel;
        } else if (!row._summaryEdited && hadEmptyPair) {
          item.summarizationProvider = "";
          item.summarizationModel = "";
        } else {
          delete item.summarizationProvider;
          delete item.summarizationModel;
        }
        candidates.push(item);
      }
      try {
        const normalized = normalizeModelPolicies(candidates).map((p) => ({ ...p }));
        return { ok: true, value: normalized };
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
    }
    function renderPolicyTextField({ h: h2, id, label, value, placeholder, disabled, type = "text", step, onChange }) {
      return h2(
        "div",
        { key: id, style: fieldStyle },
        h2("label", { style: labelStyle, htmlFor: id }, label),
        h2("input", {
          id,
          type,
          ...step !== void 0 ? { step } : {},
          placeholder,
          disabled,
          style: inputStyle,
          value: value ?? "",
          onChange: (event) => onChange(event.target.value)
        })
      );
    }
    function renderModelPoliciesEditor({ h: h2, t, rows, inheritedCount, touched, isOverride, disabled, onChangeRows, onResetInherited }) {
      const list = Array.isArray(rows) ? rows : [];
      const showOverride = Boolean(isOverride ?? touched);
      const updateRow = (idx, field, val) => {
        const next = list.map((row, i) => i === idx ? {
          ...row,
          [field]: val,
          ...field === "summarizationProvider" || field === "summarizationModel" ? { _summaryEdited: true } : {}
        } : row);
        onChangeRows(next);
      };
      const removeRow = (idx) => {
        onChangeRows(list.filter((_, i) => i !== idx));
      };
      const addRow = () => {
        onChangeRows([...list, emptyModelPolicyRow()]);
      };
      return h2(
        "div",
        {
          "data-model-policies-editor": "true",
          style: {
            display: "flex",
            flexDirection: "column",
            gap: 8,
            padding: "10px 12px",
            borderRadius: 6,
            border: "1px solid ".concat(TOKEN_BORDER_1),
            background: TOKEN_SURFACE_2
          }
        },
        h2(
          "div",
          { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" } },
          h2("span", { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('modelPoliciesTitle')),
          showOverride ? h2(
            "span",
            { style: { display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, color: TOKEN_TEXT_PRIMARY } },
            h2("span", { "aria-hidden": "true", style: statusDotStyle(TOKEN_STATE_WARNING) }),
            t('modelPoliciesSourceOverride')
          ) : h2(
            "span",
            { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY } },
            formatTemplate(t('modelPoliciesSourceInherited'), { count: inheritedCount ?? 0 })
          )
        ),
        h2("p", { style: mutedStyle }, t('modelPoliciesHint')),
        list.length === 0 ? h2("p", { style: mutedStyle }, t('modelPoliciesEmpty')) : list.map((row, idx) => h2(
          "div",
          {
            key: "mp-".concat(idx),
            "data-model-policy-row": String(idx),
            style: {
              display: "flex",
              flexDirection: "column",
              gap: 6,
              padding: "8px",
              borderRadius: 6,
              border: "1px solid ".concat(TOKEN_BORDER_1)
            }
          },
          h2(
            "div",
            { style: row2Style },
            renderPolicyTextField({
              h: h2,
              id: 'weave-mp-'.concat(idx, "-provider"),
              label: "provider",
              value: row.provider,
              placeholder: "e.g. deepseek",
              disabled,
              onChange: (v) => updateRow(idx, "provider", v)
            }),
            renderPolicyTextField({
              h: h2,
              id: 'weave-mp-'.concat(idx, "-model"),
              label: "model",
              value: row.model,
              placeholder: "e.g. deepseek-chat",
              disabled,
              onChange: (v) => updateRow(idx, "model", v)
            })
          ),
          h2(
            "div",
            { style: row2Style },
            renderPolicyTextField({
              h: h2,
              id: 'weave-mp-'.concat(idx, "-threshold"),
              label: "thresholdRatio",
              value: row.thresholdRatio,
              placeholder: "0.5–0.95",
              type: "number",
              step: "0.01",
              disabled,
              onChange: (v) => updateRow(idx, "thresholdRatio", v)
            }),
            renderPolicyTextField({
              h: h2,
              id: 'weave-mp-'.concat(idx, "-headroom"),
              label: "headroomTokens",
              value: row.headroomTokens,
              placeholder: "33000",
              type: "number",
              step: "1",
              disabled,
              onChange: (v) => updateRow(idx, "headroomTokens", v)
            })
          ),
          h2(
            "div",
            { style: row2Style },
            renderPolicyTextField({
              h: h2,
              id: 'weave-mp-'.concat(idx, "-retain-ratio"),
              label: "retainRatio",
              value: row.retainRatio,
              placeholder: "0.16",
              type: "number",
              step: "0.01",
              disabled,
              onChange: (v) => updateRow(idx, "retainRatio", v)
            }),
            renderPolicyTextField({
              h: h2,
              id: 'weave-mp-'.concat(idx, "-retain-tokens"),
              label: "retainTokens",
              value: row.retainTokens,
              placeholder: "exclusive w/ ratio",
              type: "number",
              step: "1",
              disabled,
              onChange: (v) => updateRow(idx, "retainTokens", v)
            })
          ),
          h2(
            "div",
            { style: row2Style },
            renderPolicyTextField({
              h: h2,
              id: 'weave-mp-'.concat(idx, "-sum-provider"),
              label: "summarizationProvider",
              value: row.summarizationProvider,
              placeholder: "optional",
              disabled,
              onChange: (v) => updateRow(idx, "summarizationProvider", v)
            }),
            renderPolicyTextField({
              h: h2,
              id: 'weave-mp-'.concat(idx, "-sum-model"),
              label: "summarizationModel",
              value: row.summarizationModel,
              placeholder: "optional",
              disabled,
              onChange: (v) => updateRow(idx, "summarizationModel", v)
            })
          ),
          h2(
            "div",
            { style: { display: "flex", justifyContent: "flex-end" } },
            h2("button", {
              type: "button",
              "data-action": "remove-model-policy-".concat(idx),
              disabled,
              style: disabledStyle(compactButtonStyle, disabled),
              onClick: () => removeRow(idx)
            }, t('modelPoliciesRemove'))
          )
        )),
        h2(
          "div",
          { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
          h2("button", {
            id: 'weave-model-policies-add',
            type: "button",
            "data-action": "add-model-policy",
            disabled,
            style: disabledStyle(buttonStyle, disabled),
            onClick: addRow
          }, t('modelPoliciesAdd')),
          showOverride && onResetInherited ? h2("button", {
            id: 'weave-model-policies-reset',
            type: "button",
            "data-action": "reset-model-policies",
            disabled,
            style: disabledStyle(buttonStyle, disabled),
            onClick: onResetInherited
          }, t('modelPoliciesResetInherited')) : null
        )
      );
    }

    // lib/client/settings-state.js
    function extractWindowBaseline(cfg) {
      const rawWf = cfg?.windowFallback;
      const wf = Number.isInteger(rawWf) && parseWindowFallbackInput(rawWf).ok ? String(rawWf) : "";
      const rawWpm = cfg?.windowProviderMap;
      const wpm = rawWpm && typeof rawWpm === "object" && !Array.isArray(rawWpm) ? { ...rawWpm } : {};
      return { windowFallback: wf, windowProviderMap: wpm };
    }
    function decodeMbSetting(rawBytes, defaultMb) {
      if (Number.isInteger(rawBytes) && rawBytes >= 0) {
        const mb = rawBytes === 0 ? 0 : Math.max(1, Math.round(rawBytes / MB));
        return { value: String(mb), touched: rawBytes === 0 || rawBytes % MB === 0 };
      }
      return { value: String(defaultMb), touched: false };
    }
    function decodeServerSubset(config, inheritedPolicyConfig = null) {
      const values = {};
      const touched = {};
      for (const [key, fallback] of SERVER_SYNC_DEFAULTS) {
        const hasVal = typeof config?.[key] === "boolean";
        values[key] = hasVal ? config[key] : inheritedPolicyConfig?.[key] ?? fallback;
        touched[key] = hasVal;
      }
      const inheritedCachePreservePrefix = typeof inheritedPolicyConfig?.cachePreservePrefix === "boolean" ? inheritedPolicyConfig.cachePreservePrefix : true;
      const hasCachePreservePrefix = typeof config?.cachePreservePrefix === "boolean";
      values.cachePreservePrefix = hasCachePreservePrefix ? config.cachePreservePrefix : inheritedCachePreservePrefix;
      touched.cachePreservePrefix = hasCachePreservePrefix;
      const hasRawMode = SESSION_MEMORY_MODES.includes(config?.sessionMemoryMode);
      const hasLegacySm = typeof config?.sessionMemoryEnabled === "boolean";
      values.sessionMemoryMode = hasRawMode ? config.sessionMemoryMode : hasLegacySm ? config.sessionMemoryEnabled ? "continuous" : "off" : inheritedPolicyConfig?.sessionMemoryMode ?? "jit";
      touched.sessionMemoryMode = hasRawMode || hasLegacySm;
      const rawCalls = config?.sessionMemoryMaxCallsPerSession;
      const hasCalls = Number.isInteger(rawCalls) && rawCalls >= 1 && rawCalls <= 100;
      values.sessionMemoryMaxCalls = String(hasCalls ? rawCalls : inheritedPolicyConfig?.sessionMemoryMaxCallsPerSession ?? 8);
      touched.sessionMemoryMaxCalls = hasCalls;
      const warnDecoded = decodeMbSetting(config?.archiveWarnBytes, 512);
      values.archiveWarnMb = config?.archiveWarnBytes == null ? decodeMbSetting(inheritedPolicyConfig?.archiveWarnBytes, 512).value : warnDecoded.value;
      touched.archiveWarnMb = warnDecoded.touched;
      const imgMbDecoded = decodeMbSetting(config?.maxVisibleAttachmentBytes, 16);
      values.maxVisibleAttachmentMb = config?.maxVisibleAttachmentBytes == null ? decodeMbSetting(inheritedPolicyConfig?.maxVisibleAttachmentBytes, 16).value : imgMbDecoded.value;
      touched.maxVisibleAttachmentMb = imgMbDecoded.touched;
      const rawImgCount = config?.maxVisibleImages;
      const hasImgCount = Number.isInteger(rawImgCount) && rawImgCount >= 0 && rawImgCount <= 500;
      values.maxVisibleImagesCount = String(hasImgCount ? rawImgCount : inheritedPolicyConfig?.maxVisibleImages ?? 24);
      touched.maxVisibleImagesCount = hasImgCount;
      const rawCjkWeight = config?.summaryCjkTokensPerChar;
      const hasCjkWeight = typeof rawCjkWeight === "number" && Number.isFinite(rawCjkWeight) && rawCjkWeight >= 0.5 && rawCjkWeight <= 1.5;
      values.summaryCjkTokensPerChar = String(hasCjkWeight ? Math.round(rawCjkWeight * 100) / 100 : inheritedPolicyConfig?.summaryCjkTokensPerChar ?? 0.75);
      touched.summaryCjkTokensPerChar = hasCjkWeight;
      const hasCoverageScope = AUDIT_COVERAGE_SCOPES.includes(config?.auditCoverageScope);
      values.auditCoverageScope = hasCoverageScope ? config.auditCoverageScope : inheritedPolicyConfig?.auditCoverageScope ?? "recent";
      touched.auditCoverageScope = hasCoverageScope;
      const hasExcludeGlobs = Array.isArray(config?.postCompactReinjectExcludeGlobs);
      values.postCompactReinjectExcludeGlobs = hasExcludeGlobs ? config.postCompactReinjectExcludeGlobs.join("\n") : "";
      touched.postCompactReinjectExcludeGlobs = false;
      const rawOverrides = config?.postCompactReinjectWorkspaceOverrides;
      const hasWorkspaceOverrides = Boolean(rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides));
      values.postCompactReinjectWorkspaceOverrides = hasWorkspaceOverrides ? Object.entries(rawOverrides).map(([k, v]) => "".concat(k, "=").concat(v)).join("\n") : "";
      touched.postCompactReinjectWorkspaceOverrides = hasWorkspaceOverrides;
      const cap = config?.largeWindowSoftCapTokens;
      values.softCapMode = cap == null ? "default" : cap === 0 ? "off" : "custom";
      values.softCapCustom = cap > 0 ? String(cap) : "";
      touched.softCapMode = false;
      touched.softCapCustom = false;
      values.loadedMinimumReductionRatio = config?.minimumReductionRatio ?? null;
      values.minimumReductionRatio = values.loadedMinimumReductionRatio == null ? null : Math.round(values.loadedMinimumReductionRatio * 100);
      touched.minimumReductionRatio = false;
      const baseline = extractWindowBaseline(config);
      values.windowFallback = baseline.windowFallback;
      touched.windowFallback = Boolean(baseline.windowFallback);
      const entries = Object.entries(baseline.windowProviderMap);
      values.windowProviderMap = entries.map(([key, value]) => key + "=" + value).join("\n");
      touched.windowProviderMap = Boolean(config?.windowProviderMap && typeof config.windowProviderMap === "object" && !Array.isArray(config.windowProviderMap));
      const hasAboveAdapter = typeof config?.allowWindowMapAboveAdapter === "boolean";
      values.allowWindowMapAboveAdapter = hasAboveAdapter ? config.allowWindowMapAboveAdapter : inheritedPolicyConfig?.allowWindowMapAboveAdapter ?? false;
      touched.allowWindowMapAboveAdapter = hasAboveAdapter;
      const hasModelPolicies = Array.isArray(config?.modelPolicies);
      values.modelPoliciesRows = hasModelPolicies ? decodeModelPoliciesRows(config.modelPolicies) : decodeModelPoliciesRows(inheritedPolicyConfig?.modelPolicies);
      touched.modelPoliciesRows = false;
      const advanced = config?.advancedOverrides;
      values.advancedOverridesText = advanced && Object.keys(advanced).length ? JSON.stringify(advanced, null, 2) : "";
      touched.advancedOverrides = false;
      return { values, touched, baseline, hasSavedModelPoliciesOverride: hasModelPolicies };
    }
    function parseWindowFallbackInput(rawText) {
      const text = String(rawText ?? "").trim();
      if (text === "") return { ok: true, empty: true, value: null };
      if (!/^\d+$/.test(text)) return { ok: false, empty: false, value: null };
      const n = Number(text);
      if (!Number.isSafeInteger(n) || n < MIN_WINDOW_FALLBACK || n > MAX_WINDOW_FALLBACK) return { ok: false, empty: false, value: null };
      return { ok: true, empty: false, value: n };
    }
    function tryParseSettingsObject(text) {
      try {
        const value = JSON.parse(text);
        return value && typeof value === "object" && !Array.isArray(value) ? value : null;
      } catch {
        return null;
      }
    }
    function parseWindowProviderMapInput(rawText) {
      const text = String(rawText ?? "").trim();
      if (!text) return { ok: true, empty: true, value: null };
      const out = {};
      const addEntry = (rawKey, rawVal) => {
        if (!isValidProviderMapKey(rawKey) || rawKey.length > MAX_WINDOW_PROVIDER_MAP_KEY_CHARS) return false;
        const val = typeof rawVal === "number" ? rawVal : typeof rawVal === "string" && /^\d+$/.test(rawVal.trim()) ? Number(rawVal.trim()) : NaN;
        if (!Number.isSafeInteger(val) || val < MIN_WINDOW_PROVIDER_MAP_TOKENS || val > MAX_WINDOW_PROVIDER_MAP_TOKENS) return false;
        out[rawKey] = val;
        return true;
      };
      if (text.startsWith("{")) {
        const parsed = tryParseSettingsObject(text);
        if (!parsed) return { ok: false, empty: false, value: null };
        const entries = Object.entries(parsed);
        if (entries.length > MAX_WINDOW_PROVIDER_MAP_ENTRIES) return { ok: false, empty: false, value: null };
        for (const [k, v] of entries) {
          if (!addEntry(k, v)) return { ok: false, empty: false, value: null };
        }
        return Object.keys(out).length === 0 ? { ok: true, empty: true, value: null } : { ok: true, empty: false, value: out };
      }
      const lines = text.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
      if (lines.length > MAX_WINDOW_PROVIDER_MAP_ENTRIES) return { ok: false, empty: false, value: null };
      for (const line of lines) {
        const eq = line.lastIndexOf("=");
        if (eq <= 0) return { ok: false, empty: false, value: null };
        const rawKey = line.slice(0, eq);
        const rawVal = line.slice(eq + 1);
        if (!addEntry(rawKey, rawVal)) return { ok: false, empty: false, value: null };
      }
      return Object.keys(out).length === 0 ? { ok: true, empty: true, value: null } : { ok: true, empty: false, value: out };
    }
    function parseReinjectExcludeGlobsInput(rawText) {
      const text = String(rawText ?? "");
      if (!text.trim()) return [];
      const seen = /* @__PURE__ */ new Set();
      const out = [];
      for (const part of text.split(/[\r\n,]+/)) {
        const trimmed = part.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
      }
      return out;
    }
    function parseReinjectWorkspaceOverridesInput(rawText) {
      const text = String(rawText ?? "").trim();
      if (!text) return { ok: true, value: {} };
      const normalizeEntry = (rawKey, rawVal) => {
        if (typeof rawKey !== "string" || typeof rawVal !== "boolean" || rawKey.includes("\0")) return null;
        let k = rawKey.trim().replace(/[\\/]+/g, "/");
        if (k.length > 1 && !/^[A-Za-z]:\/$/.test(k)) k = k.replace(/\/+$/, "");
        if (!k || k.length > 512) return null;
        return [k, rawVal];
      };
      const out = {};
      if (text.startsWith("{")) {
        const parsed = tryParseSettingsObject(text);
        if (!parsed) return { ok: false, value: null };
        const entries = Object.entries(parsed);
        if (entries.length > 64) return { ok: false, value: null };
        for (const [k, v] of entries) {
          const norm = normalizeEntry(k, v);
          if (!norm) return { ok: false, value: null };
          out[norm[0]] = norm[1];
        }
        return { ok: true, value: out };
      }
      const lines = text.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
      if (lines.length > 64) return { ok: false, value: null };
      for (const line of lines) {
        const eq = line.lastIndexOf("=");
        if (eq <= 0) return { ok: false, value: null };
        const rawKey = line.slice(0, eq);
        const rawBool = line.slice(eq + 1).trim().toLowerCase();
        if (rawBool !== "true" && rawBool !== "false") return { ok: false, value: null };
        const norm = normalizeEntry(rawKey, rawBool === "true");
        if (!norm) return { ok: false, value: null };
        out[norm[0]] = norm[1];
      }
      if (Object.keys(out).length > 64) return { ok: false, value: null };
      return { ok: true, value: out };
    }
    function decodeFullLoadedConfig(prevForm, config, inheritedPolicyConfig = null, prevTouched = {}) {
      const sub = decodeServerSubset(config, inheritedPolicyConfig);
      if (prevTouched.advancedOverrides) {
        sub.values.advancedOverridesText = prevForm.advancedOverridesText;
        sub.touched.advancedOverrides = true;
      }
      const idle = String(config?.idleCompactionMinutes ?? inheritedPolicyConfig?.idleCompactionMinutes ?? 0);
      const isPresetIdle = IDLE_PRESETS.includes(idle);
      const hasBreaker = PRESSURE_BREAKER_ACTIONS.includes(config?.pressureBreakerAction);
      const hasReinject = typeof config?.postCompactReinjectEnabled === "boolean";
      const hasConcurrency = Number.isInteger(config?.summaryConcurrency) && config.summaryConcurrency >= 1 && config.summaryConcurrency <= 6;
      const hasReasoning = SUMMARY_REASONING_EFFORTS.includes(config?.summaryReasoningEffort);
      const nextForm = {
        ...config ? prevForm : INITIAL_SETTINGS_FORM,
        ...sub.values,
        idlePreset: isPresetIdle ? idle : "custom",
        idleCustomMinutes: isPresetIdle ? "" : idle,
        pressureBreakerAction: hasBreaker ? config.pressureBreakerAction : inheritedPolicyConfig?.pressureBreakerAction ?? "confirm",
        postCompactReinjectEnabled: hasReinject ? config.postCompactReinjectEnabled : inheritedPolicyConfig?.postCompactReinjectEnabled ?? true,
        summaryConcurrency: String(hasConcurrency ? config.summaryConcurrency : inheritedPolicyConfig?.summaryConcurrency ?? 2),
        summaryReasoningEffort: hasReasoning ? config.summaryReasoningEffort : inheritedPolicyConfig?.summaryReasoningEffort ?? "auto"
      };
      nextForm.retryCount = String(config?.summaryRetryCount ?? inheritedPolicyConfig?.summaryRetryCount ?? 2);
      nextForm.retryDelay = String((config?.summaryRetryDelayMs ?? inheritedPolicyConfig?.summaryRetryDelayMs ?? 1e3) / 1e3);
      nextForm.summaryTimeout = String((config?.summaryTimeoutMs ?? inheritedPolicyConfig?.summaryTimeoutMs ?? 18e4) / 1e3);
      nextForm.provider = config?.provider ?? "";
      nextForm.model = config?.model ?? "";
      nextForm.maxTokens = config?.maxTokens === null || config?.maxTokens === void 0 ? "" : String(config.maxTokens);
      nextForm.loadedThresholdRatio = typeof config?.thresholdRatio === "number" ? config.thresholdRatio : null;
      nextForm.thresholdRatio = Math.round((nextForm.loadedThresholdRatio ?? inheritedPolicyConfig?.thresholdRatio ?? 0.8) * 100);
      const nextTouched = {
        ...sub.touched,
        pressureBreakerAction: hasBreaker,
        postCompactReinjectEnabled: hasReinject,
        summaryConcurrency: hasConcurrency,
        summaryReasoningEffort: hasReasoning
      };
      return { form: nextForm, touched: nextTouched, baseline: sub.baseline, hasSavedModelPoliciesOverride: sub.hasSavedModelPoliciesOverride };
    }
    function isValidIntFieldText(rawText, min, max, requireDigitsOnly) {
      const text = String(rawText ?? "").trim();
      if (text === "") return false;
      if (requireDigitsOnly && !/^\d+$/.test(text)) return false;
      const n = Number(text);
      return Number.isInteger(n) && n >= min && n <= max;
    }
    function stableMapSignatureClient(mapObj) {
      if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) return "";
      return Object.keys(mapObj).sort().map((k) => "".concat(k, "=").concat(mapObj[k])).join("\n");
    }
    function resolveWindowDefaults(inheritedWindowConfig, ws) {
      const inh = inheritedWindowConfig && typeof inheritedWindowConfig === "object" ? inheritedWindowConfig : {};
      const inhMap = inh.windowProviderMap && typeof inh.windowProviderMap === "object" && !Array.isArray(inh.windowProviderMap) ? inh.windowProviderMap : {};
      const inhFallback = Number.isInteger(inh.windowFallback) ? inh.windowFallback : Number.isInteger(inh.defaultWindowFallback) ? inh.defaultWindowFallback : DEFAULT_CONFIG.windowFallback;
      const clampMin = Number.isInteger(inh.windowClampMin) ? inh.windowClampMin : Number.isInteger(ws?.windowClampMin) ? ws.windowClampMin : DEFAULT_CONFIG.windowClampMin;
      return { inhMap, inhFallback, clampMin, explicitFallback: Number.isInteger(inh.windowFallback) };
    }
    function evaluateWindowBudgetClient(form, touched, windowStatus, inheritedWindowConfig, windowBaseline = null) {
      const ws = windowStatus && typeof windowStatus === "object" ? windowStatus : null;
      const rawReserved = ws?.reservedCompletionTokens;
      if (typeof rawReserved !== "number" || !Number.isFinite(rawReserved) || rawReserved < 0) {
        return null;
      }
      const wf = parseWindowFallbackInput(form?.windowFallback);
      const wpm = parseWindowProviderMapInput(form?.windowProviderMap);
      if (!wf.ok || !wpm.ok) return null;
      const { inhMap, inhFallback, clampMin } = resolveWindowDefaults(inheritedWindowConfig, ws);
      const baseClamp = ws.windowClampMin ?? clampMin;
      const draft = touched?.advancedOverrides ? parseAdvancedOverridesText(form.advancedOverridesText) : null;
      const candidateClamp = draft?.ok ? draft.value.windowClampMin ?? clampMin : baseClamp;
      const baseMapOverride = windowBaseline?.windowProviderMap && typeof windowBaseline.windowProviderMap === "object" ? windowBaseline.windowProviderMap : {};
      const hasBaseWf = typeof windowBaseline?.windowFallback === "string" && /^\d+$/.test(windowBaseline.windowFallback);
      const baseFallback = hasBaseWf ? Number(windowBaseline.windowFallback) : inhFallback;
      const baseMap = { ...inhMap, ...baseMapOverride };
      const candidateMapOverride = touched?.windowProviderMap ? wpm.empty ? {} : wpm.value ?? {} : baseMapOverride;
      const candidateMap = { ...inhMap, ...candidateMapOverride };
      const explicitFallback = Boolean(touched?.windowFallback && !wf.empty && Number.isInteger(wf.value));
      const candidateFallback = touched?.windowFallback ? wf.empty ? inhFallback : wf.value : baseFallback;
      const wfTextNow = wf.empty ? "" : String(wf.value);
      const wfEdited = windowBaseline ? Boolean(touched?.windowFallback) && wfTextNow !== String(windowBaseline.windowFallback ?? "") : explicitFallback;
      const wpmEdited = windowBaseline ? Boolean(touched?.windowProviderMap) && stableMapSignatureClient(candidateMapOverride) !== stableMapSignatureClient(baseMapOverride) : Boolean(touched?.windowProviderMap && !wpm.empty && wpm.value);
      const editedWindowFields = wfEdited || wpmEdited || candidateClamp !== baseClamp;
      const previous = ws.lockedEntry;
      const lockedEntry = previous?.trusted === null && ws.trusted === false ? { ...previous, trusted: false } : previous;
      const baseArgs = {
        provider: ws.provider,
        model: ws.model,
        liveAdapterWindow: ws.liveAdapterWindow,
        adapterWindow: ws.adapterWindow,
        rawReserved,
        clampMin: baseClamp,
        lockedEntry,
        allowWindowMapAboveAdapter: Boolean(form?.allowWindowMapAboveAdapter)
      };
      const beforeGuard = windowBaseline ? evaluateWindowBudgetGuard({ ...baseArgs, effectiveFallback: baseFallback, effectiveMap: baseMap }) : null;
      const afterGuard = evaluateWindowBudgetGuard({
        ...baseArgs,
        clampMin: candidateClamp,
        effectiveFallback: candidateFallback,
        effectiveMap: candidateMap
      });
      if (!afterGuard) return null;
      const routeChanged = ["matchedKey", "matchedValue", "window", "effectiveReserved", "effectiveBudget"].some((key) => beforeGuard?.[key] !== afterGuard[key]);
      const affectsActiveRoute = afterGuard.targetKind === "fallback" && candidateFallback !== baseFallback || routeChanged;
      return {
        ...afterGuard,
        wfEdited,
        wpmEdited,
        editedWindowFields,
        affectsActiveRoute,
        shouldBlock: Boolean(editedWindowFields && affectsActiveRoute && afterGuard.effectiveBudget <= 0)
      };
    }
    function parseSoftCapInput(form) {
      if (form.softCapMode === "default") return null;
      if (form.softCapMode === "off") return 0;
      if (form.softCapMode !== "custom" || !isValidIntFieldText(
        form.softCapCustom,
        MIN_LARGE_WINDOW_SOFT_CAP_TOKENS,
        MAX_LARGE_WINDOW_SOFT_CAP_TOKENS,
        true
      )) return NaN;
      return Number(form.softCapCustom);
    }
    function resolveReductionPercent(form, inheritedPolicyConfig, windowStatus) {
      if (form.minimumReductionRatio != null) return form.minimumReductionRatio;
      const inherited = inheritedPolicyConfig?.minimumReductionRatio;
      if (inherited != null) return Math.round(inherited * 100);
      const safetyWindow = windowStatus?.safetyWindow ?? windowStatus?.window ?? 0;
      const ratio = resolveEffectiveMinimumReductionRatio(null, { safetyWindow });
      return Math.round(ratio * 100);
    }
    function parseAdvancedOverridesText(raw) {
      const text = String(raw ?? "").trim();
      if (!text) return { ok: true, value: {} };
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ok: false, code: "ADVANCED_JSON_SYNTAX" };
      }
      return validateAdvancedOverrides(parsed);
    }
    function describeOverrideType(spec) {
      let type = spec.type;
      if (spec.values) type += " " + spec.values.map((value) => JSON.stringify(value)).join(" | ");
      else if (spec.max !== void 0) type += " [".concat(spec.min, ", ").concat(spec.max, "]");
      else if (spec.min !== void 0) type += " ≥ ".concat(spec.min);
      return spec.nullable ? type + " | null" : type;
    }
    function advancedOverridesError(text, t) {
      const verdict = parseAdvancedOverridesText(text);
      if (verdict.ok) return null;
      const spec = getAdvancedOverrideSpec(verdict.key);
      const prefix = verdict.key === void 0 ? "" : "".concat(verdict.key, " · ");
      return prefix + t(verdict.code) + (spec ? " " + describeOverrideType(spec) : "");
    }
    function validateSettingsForm(form, clear, t, touched, windowStatus = null, inheritedWindowConfig = null, windowBaseline = null) {
      if (touched.advancedOverrides || form.advancedOverridesText) {
        const error = advancedOverridesError(form.advancedOverridesText, t);
        if (error) return error;
      }
      const idleText = String(form.idlePreset === "custom" ? form.idleCustomMinutes : form.idlePreset).trim();
      if (!isValidIntFieldText(idleText, form.idlePreset === "custom" ? 1 : 0, MAX_IDLE_COMPACTION_MINUTES, true) || form.idlePreset !== "custom" && !IDLE_PRESETS.includes(form.idlePreset)) return t('idleRange');
      if (!isValidIntFieldText(form.retryCount, 0, 4, true)) return t('retryCountRange');
      const retryDelayText = String(form.retryDelay).trim();
      const delay = /^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(retryDelayText) ? Math.round(Number(retryDelayText) * 1000) : NaN;
      if (!Number.isInteger(delay) || delay < 0 || delay > 3e4) return t('retryDelayRange');
      const timeoutText = String(form.summaryTimeout).trim();
      const timeout = /^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(timeoutText) ? Math.round(Number(timeoutText) * 1000) : NaN;
      if (timeoutText === "" || !Number.isInteger(timeout) || timeout < 5e3 || timeout > 36e5) return t('summaryTimeoutRange');
      if (!isValidIntFieldText(form.summaryConcurrency, 1, 6, true)) return t('concurrencyRange');
      if (!isValidIntFieldText(form.sessionMemoryMaxCalls, 1, 100, true)) return t('sessionMemoryMaxCallsRange');
      if (!isValidIntFieldText(form.archiveWarnMb, 0, 102400, true)) return t('archiveWarnMbRange');
      if (!isValidIntFieldText(form.maxVisibleAttachmentMb, 0, 1024, true)) return t('maxVisibleAttachmentMbRange');
      if (!isValidIntFieldText(form.maxVisibleImagesCount, 0, 500, true)) return t('maxVisibleImagesRange');
      if (!SUMMARY_REASONING_EFFORTS.includes(form.summaryReasoningEffort)) return t('reasoningEffortRange');
      const cjkWeightText = String(form.summaryCjkTokensPerChar ?? "").trim();
      const cjkWeightNum = Number(cjkWeightText);
      if (cjkWeightText === "" || !Number.isFinite(cjkWeightNum) || cjkWeightNum < 0.5 || cjkWeightNum > 1.5) {
        return t('summaryCjkTokensPerCharRange');
      }
      if (!AUDIT_COVERAGE_SCOPES.includes(form.auditCoverageScope)) return t('auditCoverageScopeRange');
      const excludeGlobs = touched.postCompactReinjectExcludeGlobs ? parseReinjectExcludeGlobsInput(form.postCompactReinjectExcludeGlobs) : [];
      if (excludeGlobs.length > 64 || excludeGlobs.some((g) => g.length > 256 || g.includes("\0"))) {
        return t('postCompactReinjectExcludeGlobsRange');
      }
      if (!parseReinjectWorkspaceOverridesInput(form.postCompactReinjectWorkspaceOverrides).ok) {
        return t('postCompactReinjectWorkspaceOverridesRange');
      }
      if (Number.isNaN(parseSoftCapInput(form))) return t('softCapRange');
      if (!parseWindowFallbackInput(form.windowFallback).ok) {
        return t('windowFallbackRange');
      }
      if (!parseWindowProviderMapInput(form.windowProviderMap).ok) {
        return t('windowProviderMapRange');
      }
      if (touched?.windowFallback || touched?.windowProviderMap || touched?.allowWindowMapAboveAdapter || touched?.advancedOverrides) {
        const budgetGuard = evaluateWindowBudgetClient(form, touched, windowStatus, inheritedWindowConfig, windowBaseline);
        if (budgetGuard && budgetGuard.shouldBlock) {
          return formatTemplate(t('windowBudgetExhaustedError'), {
            budget: budgetGuard.effectiveBudget,
            window: budgetGuard.window,
            reserved: budgetGuard.effectiveReserved
          });
        }
      }
      if (touched?.modelPoliciesRows) {
        const mp = parseAndValidateModelPolicyRows(form.modelPoliciesRows, t);
        if (!mp.ok) return mp.error;
      }
      if (!PRESSURE_BREAKER_ACTIONS.includes(form.pressureBreakerAction)) return t('pressureBreakerActionRange');
      if (!SESSION_MEMORY_MODES.includes(form.sessionMemoryMode)) return t('sessionMemoryModeRange');
      const p = form.provider.trim();
      const m = form.model.trim();
      if (!clear && p === "" !== (m === "")) return t('pair');
      if ((touched.thresholdRatio || form.loadedThresholdRatio != null) && (!Number.isInteger(form.thresholdRatio) || form.thresholdRatio < 50 || form.thresholdRatio > 95)) return t('triggerRange');
      if (form.minimumReductionRatio !== null && (touched.minimumReductionRatio || form.loadedMinimumReductionRatio != null) && (!Number.isInteger(form.minimumReductionRatio) || form.minimumReductionRatio < 5 || form.minimumReductionRatio > 90)) return t('reductionRange');
      const v = form.maxTokens.trim();
      if (!clear && v !== "" && !isValidIntFieldText(v, 1, 1e6, true)) return t('badMax');
      return null;
    }
    var TOUCHED_SUBMIT_SPECS = Object.freeze([
      ...FIELD_PARAM_SPECS,
      ["postCompactReinjectExcludeGlobs", "postCompactReinjectExcludeGlobs", parseReinjectExcludeGlobsInput],
      [
        "postCompactReinjectWorkspaceOverrides",
        "postCompactReinjectWorkspaceOverrides",
        (value) => parseReinjectWorkspaceOverridesInput(value).value ?? {}
      ]
    ]);
    function buildSettingsRpcParams(form, touched, clear) {
      const params = {
        provider: clear ? "" : form.provider.trim(),
        model: clear ? "" : form.model.trim(),
        maxTokens: clear || form.maxTokens.trim() === "" ? null : Number(form.maxTokens)
      };
      const clearKeys = [];
      if (touched.advancedOverrides) {
        const overrides = parseAdvancedOverridesText(form.advancedOverridesText);
        if (overrides.ok && Object.keys(overrides.value).length) params.advancedOverrides = overrides.value;
        else if (overrides.ok) clearKeys.push("advancedOverrides");
      }
      if (touched.thresholdRatio || form.loadedThresholdRatio != null) {
        params.thresholdRatio = touched.thresholdRatio ? form.thresholdRatio / 100 : form.loadedThresholdRatio;
      }
      if (touched.minimumReductionRatio && form.minimumReductionRatio === null) {
        clearKeys.push("minimumReductionRatio");
      } else if (touched.minimumReductionRatio || form.loadedMinimumReductionRatio != null) {
        params.minimumReductionRatio = touched.minimumReductionRatio ? form.minimumReductionRatio / 100 : form.loadedMinimumReductionRatio;
      }
      if (touched.softCapMode || touched.softCapCustom) {
        const cap = parseSoftCapInput(form);
        if (cap === null) clearKeys.push("largeWindowSoftCapTokens");
        else if (Number.isInteger(cap)) params.largeWindowSoftCapTokens = cap;
      }
      if (touched.retryCount) params.summaryRetryCount = Number(form.retryCount);
      if (touched.retryDelay) params.summaryRetryDelayMs = Math.round(Number(String(form.retryDelay).trim()) * 1000);
      if (touched.summaryTimeout) params.summaryTimeoutMs = Math.round(Number(String(form.summaryTimeout).trim()) * 1000);
      if (touched.idlePreset || touched.idleCustomMinutes) {
        params.idleCompactionMinutes = Number(form.idlePreset === "custom" ? form.idleCustomMinutes : form.idlePreset);
      }
      for (const [formKey, paramKey, transform] of TOUCHED_SUBMIT_SPECS) {
        if (touched[formKey]) params[paramKey] = transform(form[formKey]);
      }
      if (touched.sessionMemoryMode) {
        params.sessionMemoryEnabled = form.sessionMemoryMode !== "off";
      }
      if (touched.windowFallback) {
        const wf = parseWindowFallbackInput(form.windowFallback);
        if (wf.ok && !wf.empty) params.windowFallback = wf.value;
        else if (wf.ok && wf.empty) clearKeys.push("windowFallback");
      }
      if (touched.windowProviderMap) {
        const wpm = parseWindowProviderMapInput(form.windowProviderMap);
        if (wpm.ok && !wpm.empty) params.windowProviderMap = wpm.value;
        else if (wpm.ok && wpm.empty) clearKeys.push("windowProviderMap");
      }
      if (touched.modelPoliciesRows) {
        const mp = parseAndValidateModelPolicyRows(form.modelPoliciesRows, () => "");
        if (mp.ok) params.modelPolicies = mp.value;
      }
      if (clearKeys.length > 0) params.clear = clearKeys;
      return params;
    }
    function buildCatalogSelectOptions(catalog, provider, model, maxTokens, t) {
      const providerOptions = [{ value: "", label: t('followSession') }];
      for (const entry of catalog) {
        const id = String(entry?.provider ?? "");
        if (id === "") continue;
        providerOptions.push({ value: id, label: entry.name && entry.name !== id ? "".concat(entry.name, " (").concat(id, ")") : id });
      }
      if (provider && !providerOptions.some((option) => option.value === provider)) {
        providerOptions.push({ value: provider, label: "".concat(provider, " (").concat(t('notInCatalog'), ")") });
      }
      const selectedProvider = catalog.find((entry) => entry?.provider === provider);
      const modelOptions = [];
      for (const entry of selectedProvider?.models ?? []) {
        const id = String(entry?.id ?? "");
        if (id === "") continue;
        modelOptions.push({ value: id, label: entry.name && entry.name !== id ? "".concat(entry.name, " (").concat(id, ")") : id });
      }
      if (model && !modelOptions.some((option) => option.value === model)) {
        modelOptions.push({ value: model, label: "".concat(model, " (").concat(t('notInCatalog'), ")") });
      }
      const maxTokenValues = ["8192", "16384", "32768", "65536", "131072"];
      const maxOptions = [{ value: "", label: t('defaultMax') }, ...maxTokenValues.map((value) => ({ value, label: value }))];
      if (maxTokens && !maxOptions.some((option) => option.value === maxTokens)) {
        maxOptions.push({ value: maxTokens, label: maxTokens });
      }
      return { providerOptions, modelOptions, maxOptions };
    }
    function readPresetFormValue(form, key, automaticRatio = DEFAULT_CONFIG.minimumReductionRatio) {
      if (key === "thresholdRatio") return form.thresholdRatio / 100;
      if (key === "minimumReductionRatio") return form.minimumReductionRatio == null ? automaticRatio : form.minimumReductionRatio / 100;
      if (key === "summaryConcurrency") {
        const text = String(form.summaryConcurrency ?? "").trim();
        return /^\d+$/.test(text) ? Number(text) : NaN;
      }
      if (key === "idleCompactionMinutes") {
        const text = String(form.idlePreset === "custom" ? form.idleCustomMinutes : form.idlePreset).trim();
        return /^\d+$/.test(text) ? Number(text) : NaN;
      }
      if (key === "sessionMemoryMaxCallsPerSession") {
        const text = String(form.sessionMemoryMaxCalls ?? "").trim();
        return /^\d+$/.test(text) ? Number(text) : NaN;
      }
      if (key === "sessionMemoryEnabled") {
        return form.sessionMemoryMode !== "off";
      }
      return form[key];
    }
    function presetValuesEqual(a, b) {
      if (typeof a === "number" && typeof b === "number") {
        return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-6;
      }
      return a === b;
    }
    function computePresetDifferences(form, preset, inheritedPolicyConfig, windowStatus) {
      if (!preset?.values || typeof preset.values !== "object") return [];
      const automaticRatio = resolveReductionPercent({ minimumReductionRatio: null }, inheritedPolicyConfig, windowStatus) / 100;
      const differences = [];
      for (const [key, declared] of Object.entries(preset.values)) {
        const isBalancedRatio = preset.id === "balanced" && key === "minimumReductionRatio";
        const target = isBalancedRatio ? automaticRatio : declared;
        const value = readPresetFormValue(form, key, automaticRatio);
        const matches = presetValuesEqual(value, target);
        const override = matches && isBalancedRatio && form.minimumReductionRatio !== null && !presetValuesEqual(target, declared);
        if (!matches || override) differences.push({ key, value, override });
      }
      return differences;
    }
    function detectActivePresetId(form, presets, inheritedPolicyConfig = null, windowStatus = null) {
      if (!Array.isArray(presets) || presets.length === 0) return "custom";
      for (const preset of presets) {
        if (!preset || !preset.values || typeof preset.values !== "object") continue;
        if (Object.keys(preset.values).length === 0) continue;
        if (computePresetDifferences(form, preset, inheritedPolicyConfig, windowStatus).length === 0) return preset.id;
      }
      return "custom";
    }
    function formatPresetDiffChip(t, key, value, override = false) {
      let display = value;
      if (key === "thresholdRatio" || key === "minimumReductionRatio") {
        display = Number.isFinite(value) ? Math.round(value * 100) : "?";
      } else if (typeof value === "boolean") {
        display = t(value ? "presetValOn" : "presetValOff");
      } else if (Number.isNaN(value)) {
        display = "?";
      }
      return formatTemplate(t(override ? "presetField_minimumReductionRatioOverride" : "presetField_".concat(key)), { val: display });
    }
    function buildPresetPatch(preset) {
      const v = preset.values;
      const formPatch = {};
      const touchedPatch = {};
      if (typeof v.thresholdRatio === "number") {
        formPatch.thresholdRatio = Math.round(v.thresholdRatio * 100);
        touchedPatch.thresholdRatio = true;
      }
      if (typeof v.minimumReductionRatio === "number") {
        formPatch.minimumReductionRatio = preset.id === "balanced" ? null : Math.round(v.minimumReductionRatio * 100);
        touchedPatch.minimumReductionRatio = true;
      }
      if (Number.isInteger(v.summaryConcurrency)) {
        formPatch.summaryConcurrency = String(v.summaryConcurrency);
        touchedPatch.summaryConcurrency = true;
      }
      if (typeof v.summaryReasoningEffort === "string") {
        formPatch.summaryReasoningEffort = v.summaryReasoningEffort;
        touchedPatch.summaryReasoningEffort = true;
      }
      if (Number.isInteger(v.idleCompactionMinutes)) {
        const idleStr = String(v.idleCompactionMinutes);
        if (IDLE_PRESETS.includes(idleStr)) {
          formPatch.idlePreset = idleStr;
          formPatch.idleCustomMinutes = "";
        } else {
          formPatch.idlePreset = "custom";
          formPatch.idleCustomMinutes = idleStr;
        }
        touchedPatch.idlePreset = true;
        touchedPatch.idleCustomMinutes = true;
      }
      for (const boolKey of [
        "observationMaskingEnabled",
        "persistedOutputEnabled",
        "microcompactEnabled",
        "postCompactReinjectEnabled",
        "snipEnabled",
        "contextCollapseEnabled"
      ]) {
        if (typeof v[boolKey] === "boolean") {
          formPatch[boolKey] = v[boolKey];
          touchedPatch[boolKey] = true;
        }
      }
      if (SESSION_MEMORY_MODES.includes(v.sessionMemoryMode)) {
        formPatch.sessionMemoryMode = v.sessionMemoryMode;
        touchedPatch.sessionMemoryMode = true;
      } else if (typeof v.sessionMemoryEnabled === "boolean") {
        formPatch.sessionMemoryMode = v.sessionMemoryEnabled ? "continuous" : "off";
        touchedPatch.sessionMemoryMode = true;
      }
      if (Number.isInteger(v.sessionMemoryMaxCallsPerSession)) {
        formPatch.sessionMemoryMaxCalls = String(v.sessionMemoryMaxCallsPerSession);
        touchedPatch.sessionMemoryMaxCalls = true;
      }
      return { formPatch, touchedPatch };
    }

    // lib/client/locales.js
    var dictionaries = {
      zh: {
        nav: "上下文压缩",
        title: "上下文压缩（Weave）",
        intro: "配置 Weave 的摘要模型、触发阈值、闲置压缩与保留检查策略。",
        provider: "摘要模型供应商",
        providerPlaceholder: "例如 deepseek",
        model: "摘要模型",
        modelPlaceholder: "例如 deepseek-v4.1-flash",
        summaryModelSectionHeading: "摘要模型路由（留空跟随会话模型）",
        triggerSectionHeading: "全局触发与压缩幅度",
        maxTokens: "maxTokens（输出上限）",
        maxTokensPlaceholder: "默认 8192",
        save: "保存",
        saving: "保存中…",
        clear: "清除（跟随会话模型）",
        loading: "读取当前配置…",
        saved: "已保存，无需重启 DSH。新设置从后续压缩或请求边界生效。",
        cleared: "已清除摘要模型覆盖，无需重启 DSH。从后续压缩或请求边界跟随会话模型。",
        applyHint: "保存或清除本页设置无需重启 DSH，从后续压缩或请求边界生效。进行中的压缩仍使用开始时的配置。首次安装或升级插件本体仍需按 DSH 提示重载宿主。",
        pair: "Provider 和 Model 必须同时填写，或同时留空。",
        badMax: "maxTokens 必须是 1 到 1000000 之间的整数。",
        statusErrorPrefix: "错误：",
        statusWarningPrefix: "警告：",
        error: "保存失败：",
        loadError: "读取配置失败：",
        follow: "两项都空时清除覆盖，跟随当前会话模型。",
        followSession: "跟随当前会话模型",
        lightweightSummaryModelTip: "推荐：若主对话使用高推理/高单价模型或无前缀缓存的中转路由，可在上方选择独立轻量模型（如 Flash / mini 档）作为摘要模型以降低压缩延迟与费用；代价是摘要质量与细节保留可能略低于主模型，需权衡总 token 与返工率。若使用官方直连且高缓存命中的同路由，可保持“跟随当前会话模型”以复用前缀缓存。",
        notInCatalog: "不在当前模型列表中",
        noModels: "该 Provider 没有可选模型",
        defaultMax: "默认（8192）",
        catalogError: "模型列表读取失败",
        reloadModels: "重新加载模型和设置（放弃未保存的修改）",
        reloadSettings: "重新加载设置",
        trigger: "自动压缩触发线",
        minimumReduction: "最小压缩幅度",
        reductionHint: "自动压缩至少缩减压缩前上下文的 {pct}%。",
        reductionRange: "最小压缩幅度必须在 5% 到 90% 之间。",
        triggerHint: "达窗口 {pct}% 时触发（受输出预留上限约束）。",
        triggerRange: "触发线必须在 50% 到 95% 之间。",
        idleCompaction: "闲置后先压缩",
        idleCompactionHint: "非后台定时压缩——离开超过设定时长后，在您回来发送下一条消息前才先执行 0-LLM 轻压缩（折叠较早大体积工具输出与同路径重复读取），若仍需缩减再运行可选完整闲置摘要以减少缓存重建开销（因此回来第一句会略有等待）；如需趁对话间隙提前在后台预生成摘要以加速后续压缩，请在上方调整“后台摘要预热模式”。",
        idleOff: "关闭",
        idle5: "5 分钟（Claude 默认 / 旧 GPT 参考）",
        idle10: "10 分钟",
        idle30: "30 分钟（GPT / Gemini 参考）",
        idle60: "60 分钟（Claude 延长缓存参考）",
        idle720: "720 分钟（GPT 12 小时参考）",
        idle1440: "1440 分钟（旧 GPT 最长 24 小时参考，非保证）",
        idle10080: "7 天（10080 分钟）",
        idle43200: "30 天（1 个月，43200 分钟）",
        idleCustom: "自定义",
        idleCustomMinutes: "自定义闲置时间（分钟）",
        idleDurationHint: "自定义可填 1–43200 整数分钟；1 个月固定为 30 天（43200 分钟）。7 天／30 天是闲置策略，不代表服务商缓存有效期；停用请选择“关闭”。",
        idleReferences: "闲置规则与各家缓存时间参考",
        idleClaudeHint: "Claude 默认缓存至少保留 5 分钟，可选 1 小时；从使用缓存的请求开始计时，生成回复也占用这段时间。",
        idleHint: "默认关闭，与按上下文压力触发的自动压缩开关独立。按本会话最近一次用户、助手或工具的实际活动，到新用户消息入队时的间隔估计闲置时间；时间未知时不触发。",
        idleTriggerHint: "超过所选时间后，仅在新用户回合的第一步、发送前先执行 0-LLM 轻压缩（保留最新 4 条热点工具输出，折叠更早大体积工具输出与同路径重复读取），若仍需缩减再对仍可压缩的历史运行可选完整闲置摘要；活跃工具循环中不触发。压缩失败则保留新输入并停止该次请求。",
        idleGptHint: "GPT-5.6 及以后模型在 Responses API 中默认最低缓存寿命为 30 分钟，可选 12 小时；这涉及缓存读取计费资格，不保证每次命中或降低延迟。旧模型 in_memory 通常闲置 5–10 分钟、最长 1 小时；24h 通常约 30 分钟、最长 24 小时，支持范围和默认值因模型与组织策略而异，最长值并非保证。",
        idleCacheHint: "这些时间是手动触发参考，并非服务商缓存的实际过期时间。12 / 24 小时选项仅适用于上游已启用相应缓存策略，此设置不会启用或修改上游缓存。Gemini 的 30 分钟是本插件的触发参考，并非官方隐式缓存有效期。DeepSeek / GLM 目前无可靠固定有效期，可自定义时间。",
        idleRange: "自定义闲置时间必须为 1–43200 之间的整数分钟；停用请选择“关闭”。",
        compressing: "正在压缩…",
        retryCount: "失败重试次数",
        retryDelay: "重试基础间隔（秒）",
        summaryTimeout: "每次摘要等待上限（秒）",
        retryHint: "失败最多再试 {count} 次（共 {total} 次）。",
        retryDelayHint: "逐次翻倍，上限 30 秒。",
        timeoutHint: "单次请求超时上限；超时后可重试。",
        retryCountRange: "失败重试次数须为 0–4 之间的整数。",
        retryDelayRange: "重试基础间隔须为 0–30 秒之间（精确到毫秒）。",
        summaryTimeoutRange: "每次摘要等待上限须为 5–3600 秒之间。",
        summaryConcurrency: "摘要并发数",
        summaryConcurrencyHint: "默认 2（1–6）；提高可加速多块压缩，过高易触发服务商 429 限流。",
        concurrencyRange: "摘要并发数须为 1–6 之间的整数。",
        summaryReasoningEffort: "摘要推理强度",
        summaryReasoningAuto: "auto（默认：Anthropic 同路由继承保缓存，其余收敛为 low；主会话关闭思考时不强开）",
        summaryReasoningLow: "low（低推理，更快）",
        summaryReasoningNone: "none（关闭：省略推理强度参数）",
        summaryReasoningMinimal: "minimal（极简推理）",
        summaryReasoningMedium: "medium（中等推理）",
        summaryReasoningHigh: "high（高推理）",
        summaryReasoningXhigh: "xhigh（超高推理）",
        summaryReasoningMax: "max（最高推理）",
        summaryReasoningInherit: "inherit（所有路由均沿用主会话推理强度）",
        summaryReasoningHint: "默认 auto：Anthropic/Claude 同路由自动继承以避免切换 effort 破坏前部 KV 缓存，其余路由（如 DeepSeek/GLM）自动收敛到 low；主会话未开思考时均不强开。手动选择其它档位即强制按指定档位执行（不支持时自动向下回退）。",
        reasoningEffortRange: "摘要推理强度必须为 auto、low、none、minimal、medium、high、xhigh、max 或 inherit。",
        summaryCjkTokensPerChar: "CJK 预算保守权重（summaryCjkTokensPerChar）",
        summaryCjkWeight075: "0.75 tok/字（默认：适配 DeepSeek/Qwen 等现代分词器）",
        summaryCjkWeight085: "0.85 tok/字（偏稳健）",
        summaryCjkWeight10: "1.0 tok/字（兼容较碎分词器，最大余量）",
        summaryCjkWeight125: "1.25 tok/字（极保守预算）",
        summaryCjkWeightCustom: "{weight} tok/字（自定义保存值）",
        summaryCjkTokensPerCharHint: "宿主表层按 chars/4 粗估；摘要分块预算使用可调 CJK 权重（summaryCjkTokensPerChar，默认 0.75 tok/字，仍属启发式估算而非真实 BPE）以保护 128k 中文会话前部 KV 缓存，常驻 4 个历史/压缩工具 Schema 约占 2.5 KB（约 645 DSH / 697 BPE tok）固定前缀；如用较碎旧分词器出现摘要分块溢出，可调回 1.0。",
        summaryCjkTokensPerCharRange: "CJK 预算保守权重须为 0.5–1.5 之间的数值。",
        cachePreservePrefix: "保护已有检查点前缀缓存（cachePreservePrefix）",
        cachePreservePrefixOn: "开启（默认：保留已有检查点作为前缀缓存地板）",
        cachePreservePrefixOff: "关闭（允许跨旧检查点重压，仍保留手动 /compact 尾部）",
        cachePreservePrefixHint: "开启时以最新已有检查点为缓存地板保护前部 KV 缓存命中；关闭时允许自动与手动 /compact 跨过旧检查点重新折叠更早历史，但普通手动 /compact 仍保留近期尾部（manualRetain）。保存即刻生效，无需重启 DSH；清除覆盖将回落继承 cordis.patch.yml。",
        cachePreservePrefixClear: "清除前缀缓存覆盖（恢复继承 cordis.patch.yml）",
        cachePreservePrefixCleared: "已清除前缀缓存覆盖，无需重启 DSH。当前已恢复继承 cordis.patch.yml 配置。",
        auditCoverageScope: "旧版审计范围（auditCoverageScope，仅兼容）",
        auditCoverageScopeRecent: "recent（旧版默认值）",
        auditCoverageScopeSpanNew: "span-new（仅兼容）",
        auditCoverageScopeAll: "all（仅兼容）",
        auditCoverageScopeHint: "已停用摘要正文语义审计。保留旧配置以兼容已有设置。结构、用户原话、通道隔离和预算检查始终生效。",
        auditCoverageScopeRange: "约束覆盖审计范围必须为 recent、span-new 或 all。",
        engineInactiveTitle: "警告：未检测到 Weave 引擎，请检查配置并重启 DSH",
        engineInactiveBody: "插件界面已加载。请检查当前预设是否另有引擎，以及 billion-context 等压缩插件是否同时启用。完全退出并重启 DSH 后再核对。",
        runtimeTitle: "Weave 运行状态",
        runtimeVersions: "已加载 {loaded} · 当前安装目录 {installed}",
        runtimeMounted: "宿主已挂载 {count} 个 Weave 引擎 · 版本 {versions}",
        runtimeUnmounted: "宿主未挂载 Weave 引擎",
        runtimeUnknown: "未知",
        runtimeMismatch: "警告：检测到不同版本。请完全退出并重启 DSH，再次核对版本。",
        runtimeHint: "这里显示整个宿主的状态。请在目标会话中使用 /weave-status 核对实际绑定。",
        runtimeCopy: "复制运行状态",
        runtimeCopied: "已复制版本和引擎统计",
        runtimeCopyFailed: "无法访问剪贴板，请手动复制。",
        pressureBreakerAction: "自动压缩熔断后策略",
        pressureBreakerConfirm: "confirm（默认：阻断并弹出放行确认 / 重试入口）",
        pressureBreakerDegrade: "degrade（直接警告放行：预算红线内允许继续对话）",
        pressureBreakerBlock: "block（严格阻断：仅允许重试压缩或还原，禁用跳过）",
        pressureBreakerActionHint: "当自动压缩连续失败达到阈值时，决定是否允许在预算安全线内先继续对话（仍永久保留持久化失败、续传待办和硬预算红线拦截）。",
        pressureBreakerActionRange: "自动压缩熔断后策略必须为 confirm、degrade 或 block。",
        breakerBlockedTitle: "错误：自动压缩已熔断（已暂停发送）",
        breakerBypassedTitle: "警告：自动压缩已熔断（当前按策略暂跳过，允许继续对话）",
        breakerBillingWarning: "注意：跳过压缩期间将以未压缩的大上下文继续请求模型，按上下文长度计费，费用可能明显上升；硬窗口红线仍会拦截超限请求。",
        breakerFailureCode: "错误码：{code}",
        breakerDiagnosticId: "诊断 ID：{id}",
        breakerRetry: "手动重试压缩",
        breakerRetryBypassed: "重新压缩",
        breakerRetrying: "正在重试…",
        breakerRetryFailed: "重试压缩失败：{error}",
        breakerBypass: "继续对话（暂跳过自动压缩）",
        breakerBypassConfirmHint: "确认后，本会话将在硬预算安全线内暂跳过自动压缩并允许发送消息；不会删除原历史，可随时恢复拦截或点击重试。",
        breakerBypassConfirm: "确认放行",
        breakerRestoreBlock: "恢复拦截",
        breakerBypassFailed: "更新熔断放行失败：{error}",
        runtimeRoute: "摘要模型选择",
        runtimeConfigured: "指定模型优先",
        runtimeSession: "跟随会话",
        runtimeAuto: "自动压力压缩",
        runtimeIdle: "闲置触发（分钟）",
        runtimeWindow: "未知模型回退窗口",
        runtimeInvalid: "警告：已保存的设置无法通过引擎校验。请核对并重新保存。修复前，压缩可能无法运行。",
        runtimeDetails: "查看生效配置、来源和请求统计",
        runtimeBaseHint: "下次操作的基础配置，保存后更新。具体模型策略和正在执行的任务可能不同。",
        runtimeMixed: "各引擎不同",
        runtimeSource_default: "默认",
        runtimeSource_engine: "引擎继承",
        runtimeSource_settings: "设置页",
        runtimeActivity: "摘要请求统计",
        runtimeCalls: "{measured} 个引擎已结束的请求共 {requests} 次，含预热 {warmups} 次。流未完成 {incomplete} 次，用量未知 {missingUsage} 次。预热结果已复用 {reused} 次。",
        runtimeCache: "缓存读取 {readTokens} tokens（{readReports} 次有报告），写入 {writeTokens} tokens（{writeReports} 次有报告）。",
        runtimeCountHint: "仅统计当前挂载期间各会话的摘要调用，含重试，重新挂载后清零。缓存只计上游已报告的数值，无法据此推算聊天命中率或账单。重新打开设置可刷新。",
        runtimeShare: "复制脱敏报告（版本、配置来源及统计）",
        runtimeShared: "已复制脱敏报告",
        breakerShare: "复制脱敏诊断",
        breakerShared: "已复制脱敏诊断",
        breakerCopyDiagnostic: "复制本机定位信息（含路径，勿分享）",
        breakerCopiedDiagnostic: "已复制诊断",
        breakerReportIssue: "反馈问题",
        postCompactReinject: "压缩后工作区文件重注入",
        postCompactReinjectOn: "开启（默认：0 次额外摘要模型调用，重读最近 5 个工作区文件）",
        postCompactReinjectOff: "关闭（不从本地磁盘重注入近期文件）",
        postCompactReinjectHint: "0 次额外摘要模型调用；仅在本地工作区存在时，压缩后从磁盘新鲜读取最近最多 5 个活跃文件（默认上限 24KB，作为后续主回合上下文输入；在 64k 等小安全窗口下会自动按预算缩减上限，除非显式配置自定义上限），自动跳过 AGENTS.md、敏感文件与远程会话。",
        postCompactReinjectExcludeGlobs: "文件重注入排除 Glob（可选，每行或逗号分隔）",
        postCompactReinjectExcludeGlobsPlaceholder: "例如：.dsh/surfcore/**/whale-diary*.md, *.log",
        postCompactReinjectExcludeGlobsHint: "工作区相对路径排除规则（不区分大小写、支持 **/*/?）；最多 64 条、单条不超过 256 字符。可用于排除日记、状态日志等不想在压缩后重注入的工作区文件。",
        postCompactReinjectExcludeGlobsRange: "文件重注入排除 Glob 最多 64 条，且单条不超过 256 字符。",
        postCompactReinjectWorkspaceOverrides: "工作区级文件重注入开关（可选，每行 路径=true|false 或 JSON）",
        postCompactReinjectWorkspaceOverridesPlaceholder: "例如：D:/work/app-a=false\n/srv/repos/app-b=true",
        postCompactReinjectWorkspaceOverridesHint: "按精确工作区根路径覆写文件重注入开关（false 覆盖全局开启，true 覆盖全局关闭；Windows 下不区分大小写且自动兼容 / 与 \\），最多 64 条。仍严格执行敏感文件与软链接逃逸防护。",
        postCompactReinjectWorkspaceOverridesRange: "工作区级重注入开关格式需为“路径=true|false”行列表或合法 JSON 布尔映射，最多 64 条且单路径不超过 512 字符。",
        observationMasking: "第一级 0-LLM 工具输出掩码（Observation Masking）",
        observationMaskingOn: "开启（默认：0 摘要模型调用，优先归档旧大工具输出并留 history_read 指针）",
        observationMaskingOff: "关闭（跳过第一级掩码，达线时直接生成完整检查点摘要）",
        observationMaskingHint: "默认开启，0 次摘要模型调用；超阈值后先将热尾之外 ≥ 4000 字的非报错工具输出归档并替换为首尾预览，若已达标则免调摘要模型（需原文时可由 history_read 取回）；关闭后即使仅含大工具输出也直接走完整摘要模型（仅需兼容极少触发完整重排的模型或压测对比时建议关闭）。",
        persistedOutput: "超大工具结果尾部溢出（Persisted-Output）",
        persistedOutputOn: "开启（默认：0 LLM，仅归档未发送尾部 ≥ 32768 字工具输出）",
        persistedOutputOff: "关闭（保留未发送尾部超大工具输出原文）",
        persistedOutputHint: "0 LLM Token 消耗，0 前缀缓存失效；仅对刚落盘且尚未发给模型的尾部成功工具输出（跳过 isError: true）进行归档并替换为首尾 1200 字预览，绝不改写历史。",
        microcompact: "闲置 0-LLM 轻压缩（Microcompact）",
        microcompactOn: "开启（默认：保留最新 4 条热点输出，折叠更早大输出与重复读取）",
        microcompactOff: "关闭（闲置超时后不执行 0-LLM 轻压缩）",
        microcompactHint: "共用「闲置后先压缩」时间阈值（默认 0 关闭；需在上方设置大于 0 的闲置分钟数才会生效），0 LLM 调用；超时后先保留最新 4 条热点工具输出，并折叠更早大体积工具输出与同路径重复读取，仍需缩减时再按需运行可选完整闲置摘要。",
        snip: "最后兜底 0-LLM 急救裁剪（Snip）",
        snipOn: "开启（默认：0 LLM，逼近硬预算或 413 兜底急救裁剪旧工具循环）",
        snipOff: "关闭（不执行 0-LLM 最后兜底急救裁剪）",
        snipHint: "默认开启，0 LLM 调用；仅在常规压缩与续传仍无法满足、逼近 messageBudgetTokens 硬上限或触发 413 溢出时作为最后兜底触发，将较早工具调用循环归档并留下 history_read 指针，绝不丢弃近期用户消息。",
        sessionMemoryMode: "后台摘要预热模式",
        sessionMemoryModeOff: "off（关闭：0 额外后台调用）",
        sessionMemoryModeJit: "jit（默认：临门单次预热，≥90% 触发线且一级掩码不足时每周期最多 1 次）",
        sessionMemoryModeContinuous: "continuous（回合间隙连续增量预热：受单周期上限保护）",
        sessionMemoryModeRange: "后台摘要预热模式须为 off、jit 或 continuous。",
        sessionMemoryEnabled: "后台摘要预热",
        sessionMemoryEnabledToggle: "回合间隙 / 长循环步骤间隙后台预生成摘要",
        sessionMemoryHint: "默认启用 jit 临门单次预热：仅在空闲、回合结束或单回合长循环步骤结束、上下文达自动压缩线 90% 且一级掩码不足以单独缩减时只读预热，每压缩周期最多 1 次；continuous 模式趁回合间隙按间隔增量预热；均额外消耗 API 用量并受前置校验、跨会话总预算与下方上限保护。可随时切为 off 或一键选用「严控账单（cost-control）」预设关闭。",
        sessionMemoryMaxCalls: "单轮压缩前后台预热上限（1–100）",
        sessionMemoryMaxCallsHint: "在 continuous 模式下限制两次正式压缩之间后台最多自动预热多少次（默认 8 次；jit 模式始终强制每周期最多 1 次）；每次成功压缩后自动清零重算，不影响正常对话与 /compact（回滚、还原备份或失败重试不会重置）。",
        sessionMemoryMaxCallsRange: "单轮压缩前后台预热上限须为 1–100 之间的整数。",
        slowNudgeText: "本次压缩耗时 {sec} 秒 · 开启「临门单次预热」，命中时可缩短等待；可能增加 API 用量，每压缩周期最多一次后台派发。",
        slowNudgeEnable: "开启临门单次预热",
        slowNudgeEnabling: "开启中…",
        slowNudgeEnableFailed: "开启临门单次预热失败：{error}",
        contextCollapseEnabled: "过期窗口上下文折叠（Context Collapse）",
        contextCollapseEnabledToggle: "开启过期闲置窗口渐进折叠（默认关闭）",
        contextCollapseHint: "默认关闭（手动开启）；仅在超过 idleCompactionMinutes 闲置恢复窗口、且 0-LLM 轻压缩（Microcompact）之后触发（绝不在热提示词缓存期间运行，未设闲置时间时不触发），触发时可能调用摘要 LLM 并消耗 API 余额。",
        overallProgress: "总进度 {percent}%",
        overallTokensProgress: "已处理 {processed} / {total} tok",
        phase_idle: "空闲",
        phase_detecting: "正在检查会话状态…",
        phase_backing_up: "正在创建并校验会话备份…",
        phase_masking: "正在掩码冗长工具输出…",
        phase_planning: "正在规划压缩范围…",
        phase_summarizing: "正在生成摘要…",
        phase_folding: "正在合并历史检查点…",
        phase_continuing: "正在分页接续压缩…",
        phase_auditing: "正在检查摘要结构、原话和预算…",
        phase_committing: "正在原子提交检查点…",
        phase_migrating: "正在转换 billion-context 格式…",
        phase_restoring: "正在还原会话备份…",
        phase_done: "压缩完成",
        phase_error: "压缩未完成",
        waveTotalProgress: "波次 {index}/{total}",
        waveProgress: "波次 {index}",
        chunkTotalProgress: "第 {index}/{total} 块",
        chunkProgress: "第 {index} 块",
        pageTotalProgress: "第 {index}/{total} 页",
        pageProgress: "第 {index} 页",
        attemptProgress: "第 {attempt}/{max} 次尝试",
        retryReason_CONSTRAINT_LOST: "上次因约束校验未通过重试",
        retryReason_CONSTRAINT_POLARITY_LOST: "上次因约束极性冲突重试",
        retryReason_SUMMARY_NOT_SMALLER: "上次因摘要体积未缩小重试",
        retryReason_SUMMARY_STRUCTURE_INVALID: "上次因摘要结构不完整重试",
        retryReason_CONTINUATION_STRUCTURE: "上次因摘要结构不完整重试",
        retryReason_PROGRESS_FACT_CONFLICT: "上次因进度事实冲突重试",
        retryReason_RETIRED_MEMORY_REINTRODUCED: "上次因引入已取消要求重试",
        retryReason_EMPTY_SUMMARY: "上次因返回空摘要重试",
        retryReason_MAX_TOKENS: "上次因输出触达上限重试",
        retryReason_SUMMARY_TIMEOUT: "上次因响应超时重试",
        retryReason_RATE_LIMITED: "上次因触发限流重试",
        retryReason_CONTEXT_WINDOW_EXCEEDED: "上次因超输入上限重试",
        retryReason_SUMMARY_FOREIGN_BILI_FORMAT: "上次因输出旧 bili 格式（疑代理残留）重试",
        retryReason_BILI_PROXY_CONFLICT: "上次因疑为 bili 本地代理残留（413/preflight）中止重试",
        retryReason_BILI_COEXISTENCE_CONFLICT: "上次因检测到 billion-context 并存拦截",
        retryReasonGeneric: "上次因 {code} 重试",
        biliConflictTitleActive: "错误：检测到 billion-context 插件仍在并存运行",
        biliConflictTitleProxy: "警告：检测到疑似 billion-context 本地代理残留",
        biliConflictTitleBoth: "错误：检测到 billion-context 并存且存在本地代理残留",
        biliConflictBody: "两个压缩插件或本地代理同时拦截请求会导致 413 拒回或生成非 Weave 格式摘要。请按以下步骤处理后重试：",
        biliConflictStep1: "1. 打开「插件管理」，停用或卸载 billion-context（含 billion-context-dsh）。",
        biliConflictStep2: "2. 检查模型供应商设置，若 baseUrl 仍指向 bili 的 127.0.0.1 / localhost 本地代理，请还原为直连上游地址。",
        biliConflictStep3: "3. 务必彻底重启一次 DSH 主程序（即使刚才已在界面里关闭过 billion-context，也需彻底重启以清理残留内存钩子与代理端口）。",
        biliConflictStep4: "4. 如需保留旧会话历史，重启后可在会话中执行 /compact migrate 或通过备份安全恢复。",
        biliConflictSignal: "探测信号：{signals}",
        biliConflictBannerText: "检测到 billion-context 并存或代理残留，请停用插件、还原 baseUrl 并彻底重启 DSH。",
        biliConflictReopen: "查看处理指引",
        biliConflictDismiss: "已知晓，暂关闭弹窗",
        tokenDelta: "{before} → {current} tok",
        tokenSingle: "{before} tok",
        tokenTarget: "目标 {target}",
        auditFallbackNotice: "旧版受控兜底 {count} 处",
        maskedCount: "已掩码 {count} 条",
        maskedSaved: "已掩码 {count} 条（-{saved} tok）",
        auxCacheHit: "摘要缓存命中 {pct}%",
        auxReasoning: "摘要思考 {tokens}",
        reinjectedFiles: "重注入 {files} 文件 ({bytes})",
        sessionMemoryUpdating: "后台记忆预热中（本周期 {used}/{max}）",
        sessionMemoryReady: "后台记忆已就绪（{nodes} 节点 · 本周期 {used}/{max}）",
        sessionMemoryActive: "后台记忆本周期 {used}/{max}",
        overallNodesProgress: "已处理 {processed} / {total} 节点",
        streamReceiving: "已接收 {chars} 字",
        streamChunks: "流式接收中（{chunks}）",
        streamWaiting: "等待模型响应…",
        streamFirstChunk: "首字 {ms}",
        streamIdle: "静默 {ms}",
        biliDetectedTitle: "检测到 billion-context 格式",
        biliVariantAuthored: "authored 检查点",
        biliVariantRaw: "代理原始记录",
        biliVariantDsh: "billion-context-dsh",
        biliVariantMixed: "混合格式",
        biliFoldBlocks: "{count} 个折叠块",
        biliToolCalls: "{count} 条工具记录",
        biliBrokenPairing: "工具配对异常",
        biliPreflightFoldAdopt: "预检：可复用旧折叠摘要，零模型费用",
        biliPreflightLocalRepair: "预检：可本地修复工具配对 · 零模型费用",
        biliPreflightRolling: "预检：需调用摘要模型分波重压（约 {nodes} 条 / 约 {tokens}）",
        biliPreflightLargeSession: "体量较大，建议先在设置页配置便宜摘要模型或直接新开会话",
        biliConvert: "兼容转换为 Weave",
        biliConverting: "正在备份并转换…",
        biliWaitOpenTurn: "请等待当前回合结束后再转换",
        biliWaitBusy: "请等待当前压缩结束后再转换",
        biliConvertConfirmHint: "转换前会自动备份并校验 SHA-256。仅 JSONL 会话支持从对应的 JSONL 备份还原。SQLite 快照仅供导出。转换及首次续聊可能产生新的上下文前缀，增加未命中缓存的输入费用。",
        backupSnapshotOnly: "SQLite 快照不支持原地还原",
        backupSqliteTarget: "当前会话使用 SQLite，无法直接还原旧 JSONL 备份。",
        biliConvertConfirm: "备份并转换",
        biliConvertDone: "已转换为 Weave 格式并保留完整备份。",
        biliConvertResumedDone: "兼容转换已从断点继续并完成。",
        biliConvertStarted: "完整备份已校验，正在执行转换…",
        biliConvertFailed: "兼容转换失败：{error}",
        biliDismiss: "忽略",
        biliDismissTitle: "不是 billion-context 会话，本会话不再提示",
        backupSaved: "备份：{id}",
        backupPathLabel: "备份路径：",
        backupOriginalLabel: "原始备份",
        backupSnapshotLabel: "快照",
        backupSelectLabel: "选择要查看的备份",
        backupNodeCount: "{count}条",
        backupRestore: "还原备份",
        backupRestoring: "正在准备还原…",
        backupRestoreConfirmHint: "将从备份 {id} 覆盖当前会话历史（执行前会先保存安全副本）；若会话已打开，会先锁定写入，请关闭并重新打开当前会话（或重载 DSH）后自动完成。",
        backupRestoreConfirm: "确认还原备份",
        backupRestored: "备份 {id} 已还原。",
        backupRestoreArmed: "备份还原已就绪（{id}）。请关闭并重新打开当前会话（或重载 DSH）以加载还原后的历史。",
        backupRestoreFailed: "备份还原失败：{error}",
        copyPath: "复制",
        copiedPath: "已复制",
        pause: "暂停",
        pausing: "正在暂停…",
        cancelFailed: "暂停失败：{error}",
        concurrencyChip: "并发 {count}",
        rateLimitedChip: "限流降速",
        resumeMigrationTitle: "上次兼容转换未完成",
        resumeMigrationChunks: "已提交 {count} 段",
        resumeCompactionTitle: "上次压缩未完成",
        resumeSourceChangedTitle: "续传断点已失效（会话源已变更）",
        resumeOrphanedPendingTitle: "存在孤立的续传断点记录",
        resumeSourceChangedDetail: "原对话历史完整保留未被破坏；挂起期间源消息或范围已变更，请放弃旧断点后恢复压缩",
        resumeOrphanedPendingDetail: "检测到分页断点，本次核验通过。可用 /compact 续传，可能产生摘要费用。",
        resumeOrphanBlocked: "暂时无法安全续传。请先检查会话和恢复记录。",
        resumeOrphanConfirmHint: "继续此断点会调用摘要模型，可能产生新的费用。是否继续？",
        resumeOrphanConfirm: "确认继续压缩",
        resumeUnverifiedTitle: "续传断点暂未核验",
        resumeUnverifiedDetail: "会话尚未载入，载入后将重新核验断点。",
        resumeInvalidTitle: "续传断点记录无效",
        resumeInvalidDetail: "断点结构损坏，原对话历史完整保留。请放弃旧断点后重新压缩。",
        resumeSeqRange: "节点 #{start}–#{end}",
        resumeProgressDetail: "已完成 {percent}% · 剩 {remaining} 条",
        resumePausedBudget: "已达单次预算上限",
        resumePausedFailure: "因连续失败已暂停",
        resumeAutoHint: "发消息自动继续",
        resumeMigrationManualHint: "迁移已暂停，请手动点击继续迁移或执行 /compact resume，普通发消息不会自动继续",
        resumeMigrationAction: "继续转换",
        resumeCompactionAction: "继续压缩",
        resumingAction: "正在继续…",
        resumeFailed: "继续执行失败：{error}",
        discardResume: "放弃",
        discardResumeAction: "放弃断点",
        discardingResume: "正在放弃…",
        discardResumeConfirmHint: "放弃将清除已保存的断点续传进度（已创建的完整会话备份仍会保留）。",
        discardResumeConfirm: "确认放弃",
        discardResumeFailed: "放弃断点失败：{error}",
        doneSummary: "压缩完成",
        errorFallback: "压缩未完成，请查看诊断信息或重试。",
        cancel: "取消",
        dismiss: "关闭",
        archiveWarnDockTitle: "本地归档占用提醒",
        archiveWarnDockDetail: "Weave 本地归档（sessions/）已占用 {total}，超过提醒阈值 {warn}。",
        archiveWarnDockNoAutoDelete: "不会自动删除任何归档；可在「设置 → 上下文压缩 → 归档存储与媒体上限」将阈值设为 `0` 关闭提醒，或手动压缩旧段/清理孤儿归档。",
        archiveStorageTitle: "本地归档存储",
        archiveStorageStats: "占用 {total} · 备份 {backup} · 会话 {sessions} 个 · 未压缩旧段 {legacy} 个",
        archiveStorageWarnBanner: "提醒：已超过提醒阈值（{warn}）：不会自动删除任何归档；将阈值设为 `0` 可关闭提醒，或手动压缩旧段/清理已删除会话的孤儿归档。",
        archiveWarnMb: "归档占用提醒阈值（MiB，0=关闭）",
        archiveWarnMbHint: "默认 512 MiB（0=关闭提醒）。仅在底部与设置页软提醒，绝不自动删除或阻断发送。",
        archiveWarnMbRange: "归档占用提醒阈值须为 0–102400 之间的整数 MiB。",
        maxVisibleAttachmentMb: "可见图片字节高水位阈值（MiB，0=关闭）",
        maxVisibleAttachmentMbHint: "默认 16 MiB（0=关闭字节触发）。超出高水位时单批卸载较早图片并保留最新 6 张热点图片（0 LLM，绝不改写用户消息）。",
        maxVisibleAttachmentMbRange: "可见图片字节高水位阈值须为 0–1024 之间的整数 MiB。",
        maxVisibleImages: "可见图片张数高水位阈值（张，0=关闭）",
        maxVisibleImagesHint: "默认 24 张（0=关闭张数触发；含 >2000px 长图 >= 20 张防爆护栏）。触线时单批卸载至低水位保持 KV 缓存稳定。",
        maxVisibleImagesRange: "可见图片张数高水位阈值须为 0–500 之间的整数。",
        archiveCompressLegacy: "无损压缩旧归档",
        archiveCompressing: "压缩中…",
        archiveCompressDone: "已无损压缩 {count} 个旧归档段，释放 {saved}（失败 {failed} 个）。",
        archiveCompressFailed: "无损压缩旧归档失败：{error}",
        archiveCleanupOrphans: "清理孤儿归档",
        archiveCleanupConfirmHint: "仅整目录删除宿主已确认不存在的 {count} 个孤儿会话归档（释放 {bytes}），活跃与存疑会话永久保留。",
        archiveCleanupConfirm: "确认删除孤儿归档",
        archiveCleanupDone: "已清理 {count} 个孤儿会话归档，释放 {bytes}。",
        archiveCleanupUnavailable: "当前宿主环境不支持孤儿核验，已禁用清理以防误删。",
        archiveCleanupFailed: "清理孤儿归档失败：{error}",
        presetsHeading: "体验预设（3 档快速配置）",
        presetsHint: "按日常使用重心一键切换可热保存策略参数；手动改动任意高级参数后自动切回「自定义」。",
        presetActiveLabel: "当前档位：{name}",
        presetCustomLabel: "自定义",
        preset_balanced_label: "均衡推荐",
        preset_balanced_desc: "默认 80% 触发、2 并发、auto 推理、0-LLM 分级保护与 jit 临门单次预热（≥90% 且每周期最多 1 次），兼顾延迟、缓存与质量。",
        "preset_cost-control_label": "严控账单",
        "preset_cost-control_desc": "85% 延后触发、单路并发、low 推理、30 分钟闲置先轻压，关闭重注入与后台预热。",
        "preset_fast-long_label": "极速长程",
        "preset_fast-long_desc": "75% 提前压缩、3 并发、30 分钟闲置轻压，并开启「jit 临门单次预热」（每周期最多 1 次）。",
        presetDiffTitle: "相对「均衡推荐」的参数差异",
        presetDiffSameAsBalanced: "全部策略参数均与「均衡推荐」默认值一致。",
        presetDiffNoModelAuditNote: "预设切换绝不修改您已选的摘要模型/路由，也不改变审核设置。",
        presetFastLongCostNote: "提示：当前开启了后台摘要预热（jit / continuous），可能产生受每周期派发上限保护的额外后台摘要调用。",
        presetField_thresholdRatio: "触发线 {val}%",
        presetField_minimumReductionRatio: "最小压缩幅度 {val}%",
        presetField_minimumReductionRatioOverride: "最小压缩幅度 {val}%（显式覆盖）",
        presetField_summaryConcurrency: "并发 {val}",
        presetField_summaryReasoningEffort: "推理 {val}",
        presetField_idleCompactionMinutes: "闲置 {val} 分钟",
        presetField_observationMaskingEnabled: "一级掩码 {val}",
        presetField_persistedOutputEnabled: "尾部溢出 {val}",
        presetField_microcompactEnabled: "闲置轻压 {val}",
        presetField_postCompactReinjectEnabled: "文件重注入 {val}",
        presetField_snipEnabled: "急救裁剪 {val}",
        presetField_sessionMemoryMode: "后台预热模式 {val}",
        presetField_sessionMemoryEnabled: "后台预热 {val}",
        presetField_sessionMemoryMaxCallsPerSession: "预热上限 {val} 次",
        presetField_contextCollapseEnabled: "过期折叠 {val}",
        presetValOn: "开",
        presetValOff: "关",
        windowGovernanceHeading: "上下文窗口与回退（windowFallback / windowProviderMap）",
        windowGovernanceInheritedTitle: "只读继承配置（来自 cordis.patch.yml）",
        windowGovernanceInheritedNone: "未在配置文件中显式覆盖，默认回退 {fallback} tok · 最小下限 {clampMin} tok",
        windowGovernanceInheritedSummary: "继承映射 {count} 项 · 显式回退 {fallback} tok · 最小下限 {clampMin} tok",
        windowGovernanceOverridesTitle: "设置页覆盖项（热生效，不改写 cordis.patch.yml）",
        windowFallbackLabel: "未知模型回退窗口（windowFallback，4096–10000000，留空继承）",
        windowFallbackPlaceholder: "留空继承（默认 200000）",
        windowFallbackHint: "仅当宿主适配器与 windowProviderMap 都未返回上下文窗口时生效（4096–10000000 整数）；留空或清空将删除设置页覆盖，绝不物化写入默认 200000。",
        windowFallbackRange: "未知模型回退窗口须为留空，或 4096–10000000 之间的整数。",
        windowProviderMapLabel: "模型/路由窗口覆盖（windowProviderMap，每行 provider/model=tokens 或 JSON）",
        windowProviderMapPlaceholder: "例如：\nopenai/gpt-6.1-sol=200000\nopenrouter/us/*=128000",
        windowProviderMapHint: "支持精确键 provider/model 与前缀通配（含 openrouter/us/* 多级通配），最多 128 项、键长 ≤ 160、整数 4096–10000000；严格拒绝 *、*/*、/*、*/model 及 anthropic/claude-*；与继承映射浅合并。",
        windowProviderMapRange: "窗口映射格式需为“provider/model=tokens”行或合法 JSON（最多 128 项、键长 ≤ 160、整数 4096–10000000），禁止不安全通配符。",
        windowClearOverrides: "清空窗口覆盖（恢复继承）",
        windowOverridesCleared: "已清空设置页窗口覆盖并恢复继承配置，无需重启 DSH。",
        windowNoticeFallback: "警告：当前会话窗口命中回退（{route} → {window} tok{clampedNote}，原因：{reason}），建议上方配置对应窗口映射或合适回退值。",
        windowNoticeCurrent: "当前路由 {route} 的窗口为 {window} tok。",
        windowNoticeLocked: "当前会话路由窗口已持久化锁定为 {window} tok（{route}，安全上界 {safetyWindow} tok）。",
        windowClampedSuffix: "；已按 windowClampMin={clampMin} 钳制",
        windowBudgetExhaustedError: "错误：当前窗口配置扣除预留输出后可用消息预算为 {budget} tok（≤ 0，窗口 {window} tok - 预留 {reserved} tok），保存会导致所有对话无法触发或执行压缩；请调大窗口、使用 windowProviderMap 覆盖，或降低主回答 maxTokens。",
        windowBudgetNarrowWarning: "提醒：当前窗口配置扣除预留输出后可用消息预算仅剩 {budget} tok（< 32768 tok，窗口 {window} tok - 预留 {reserved} tok），长对话将频繁触发压缩，请确认是否符合预期。",
        windowFallbackInactiveExhaustedWarning: "提醒：当前活跃路由仍走适配器窗口（{activeBudget} tok 可用），本次保存不会阻塞当前会话；但未知模型若落回此 windowFallback（{fallbackFloor} tok - 预留 {reserved} tok = {fallbackBudget} tok ≤ 0）将无法触发压缩，建议调高回退值或改配 windowProviderMap。",
        dshGoIslandIdle: "Weave 自动压缩已就绪 · 当前无压缩任务，输入 /compact 可手动触发",
        windowGroupSummary: "窗口与容量控制",
        advancedOverridesSummary: "高级配置覆盖（JSON）",
        advancedOverridesHint: "仅供高级用户使用。保存只写入 summary-config.json。留空或填写 {} 后保存，即可恢复 cordis.patch.yml 中的设置和插件默认值。不会改写 cordis.patch.yml。",
        advancedOverridesClear: "清空高级覆盖",
        advancedOverridesReference: "可用配置项、范围与默认值",
        advancedOverridesDefault: "默认值",
        advancedOverridesRetention: "自动和手动保留量各选一种方式，比例与固定 token 数互斥。",
        "advancedGroup_retention": "保留量",
        "advancedGroup_cache": "缓存与深度清理",
        "advancedGroup_window-budget": "窗口与摘要预算",
        "advancedGroup_idle": "闲置压缩",
        "advancedGroup_observation-mask": "工具输出掩码",
        "advancedGroup_microcompact": "轻压缩",
        "advancedGroup_persisted-output": "持久化输出",
        "advancedGroup_snip": "急救裁剪",
        "advancedGroup_context-collapse": "上下文折叠",
        "advancedGroup_proactive-memory": "预热与会话记忆",
        "advancedGroup_reinject": "文件重注入",
        "advancedGroup_continuation-misc": "接续与其他设置",
        ADVANCED_JSON_SYNTAX: "JSON 语法错误，请检查双引号、逗号和括号。",
        ADVANCED_OBJECT_REQUIRED: "请输入一个 JSON 对象，不能使用数组、null 或单个值。",
        ADVANCED_TOO_LARGE: "序列化后的 JSON 超出 16384 字节（UTF-8）。",
        ADVANCED_UNSAFE_KEY: "不允许使用这个对象属性。",
        ADVANCED_UNKNOWN_KEY: "未知配置项，请查看下方列表。",
        ADVANCED_UI_KEY: "请在上方对应设置项修改。",
        ADVANCED_LOCAL_ONLY: "该项仅允许在 cordis.patch.yml 中配置。",
        ADVANCED_INVALID_TYPE: "值的类型错误。",
        ADVANCED_OUT_OF_RANGE: "值超出允许范围。",
        ADVANCED_CONFLICT: "这两项互斥，请只保留一项。",
        preheatGroupSummary: "后台预热与闲置压缩",
        advancedSummaryPolicySummary: "摘要执行与保留保护",
        archiveStorageSummary: "归档存储与媒体上限",
        softCapLabel: "大窗软工作窗",
        softCapDefault: "默认 600K（默认触发线约 480K）",
        softCapInherited: "继承引擎设置（{value}）",
        softCapOff: "关闭软限，使用完整物理窗口",
        softCapCustom: "自定义 token 数",
        softCapRange: "软工作窗须为 65536–4000000 之间的整数。",
        softCapHint: "适用于 ≥512K 的窗口。软限单独保存，清空窗口覆盖只会清除回退值和路由映射。",
        softCapActive: "当前软工作窗 {window} tok，触发线 {threshold} tok，自动压缩至少释放 {ratio}%。",
        reductionDefaults: "未显式设置时，常规窗口默认释放 20%，≥512K 大窗默认释放 25%。",
        reductionOverride: "当前有显式设置，将按滑块值释放。",
        reductionAutomatic: "当前大窗按默认策略释放 25%。",
        idleWakeup: "非真人回复唤醒",
        idleWakeupToggle: "允许非真人回复触发闲置压缩",
        idleWakeupHint: "仅触发 0-LLM 轻压缩，绝不授予非真人消息任何授权效力。",
        idleWakeupOff: "请先开启闲置时间。",
        skipOnce: "仅这次跳过压缩",
        skipOnceBusy: "正在挂起…",
        skipOnceArmedNotice: "已挂起单次跳过，请重新发送消息",
        skipOnceArmedChip: "已挂起单次跳过",
        skipOnceFailed: "挂起单次跳过失败：{error}",
        windowResetLock: "重新探测当前会话窗口",
        windowResetLockDone: "已清除当前会话窗口锁，下次请求将重新探测路由窗口。",
        windowResetLockEmpty: "当前会话未保存窗口锁，无需清除。",
        windowResetLockFailed: "重新探测窗口失败：{error}",
        allowWindowMapAboveAdapter: "允许精确映射覆盖更小的适配器窗口",
        allowWindowMapAboveAdapterToggle: "仅对精确 provider/model 生效（默认关闭）",
        allowWindowMapAboveAdapterHint: "默认关闭，适配器上报的窗口上限始终生效；仅当适配器上报偏小且您明确配置了精确 provider/model 键时，开启后允许使用映射值（通配键永远受适配器上限约束）。",
        windowStatusEffectiveLine: "有效窗口 {window} tok · 来源 {source} · 预计触发 {trigger} tok",
        modelPoliciesTitle: "按模型覆盖（modelPolicies，热保存）",
        modelPoliciesHint: "按精确 provider/model 覆盖阈值、保留量或摘要模型。未修改时保留 cordis.patch.yml 继承值；保存后立即生效。",
        modelPoliciesEmpty: "当前无设置页模型覆盖项。",
        modelPoliciesAdd: "添加模型策略",
        modelPoliciesRemove: "移除",
        modelPoliciesResetInherited: "恢复继承 YAML",
        modelPoliciesSourceOverride: "来源：设置页覆盖",
        modelPoliciesSourceInherited: "来源：继承 YAML（{count} 条）",
        modelPolicyRowError: "第 {index} 条模型策略无效：{reason}",
        modelPolicyMissingRoute: "必须同时填写 provider 和 model"
      },
      en: {
        nav: "Compaction",
        title: "Context Compaction (Weave)",
        intro: "Configure summary model, compaction thresholds, idle compaction, and retention checks.",
        provider: "Summary Model Provider",
        providerPlaceholder: "e.g. deepseek",
        model: "Summary Model",
        modelPlaceholder: "e.g. deepseek-v4.1-flash",
        summaryModelSectionHeading: "Summary Model Route (leave blank to follow session model)",
        triggerSectionHeading: "Global Trigger & Reduction",
        maxTokens: "maxTokens (output cap)",
        maxTokensPlaceholder: "default 8192",
        save: "Save",
        saving: "Saving…",
        clear: "Clear (follow session model)",
        loading: "Reading current configuration…",
        saved: "Saved. No DSH restart needed. Changes apply at subsequent compaction or request boundaries.",
        cleared: "Summary model override cleared. No DSH restart needed. Follow the session model at subsequent compaction or request boundaries.",
        applyHint: "Saving or clearing any setting on this page needs no DSH restart. Changes apply at subsequent compaction or request boundaries. A compaction already in progress keeps the configuration it started with. First installation or plugin upgrades still require a host reload as prompted by DSH.",
        pair: "Provider and Model must be filled together, or both left empty.",
        badMax: "maxTokens must be an integer between 1 and 1000000.",
        statusErrorPrefix: "Error: ",
        statusWarningPrefix: "Warning: ",
        error: "Save failed: ",
        loadError: "Failed to load settings: ",
        follow: "Leave both empty to clear the override and follow the current session model.",
        followSession: "Follow the current session model",
        lightweightSummaryModelTip: 'Tip: If your main chat uses a high-reasoning/high-cost model or a non-caching relay, you can select a lightweight summary model (e.g., Flash / mini tier) above to cut compaction latency and cost; trade-off: summary quality and detail retention may be lower than the main model, so weigh total tokens and rework. Keep "Follow the current session model" on direct high-cache routes to reuse KV prefix cache.',
        notInCatalog: "not in the current catalog",
        noModels: "No models for this provider",
        defaultMax: "Default (8192)",
        catalogError: "Error: Could not read the model catalog",
        reloadModels: "Reload models and settings (discard unsaved changes)",
        reloadSettings: "Reload settings",
        trigger: "Auto-compaction trigger",
        minimumReduction: "Minimum compaction reduction",
        reductionHint: "Auto-compaction must reduce context by at least {pct}%.",
        reductionRange: "Minimum reduction must be between 5% and 90%.",
        triggerHint: "Triggers at {pct}% of window (capped by output reserve).",
        triggerRange: "The trigger line must be between 50% and 95%.",
        idleCompaction: "Compact before resuming",
        idleCompactionHint: 'Not scheduled in the background — after being away past the threshold, runs 0-LLM microcompaction (folding old oversized tool outputs & repeated reads) and an optional full idle summary only when you return and send the next message to reduce cache rebuild cost (so the first reply back may wait briefly). To pre-warm summaries in the background between turns, adjust "Background summary pre-warm mode" above.',
        idleOff: "Off",
        idle5: "5 minutes (Claude default / older GPT reference)",
        idle10: "10 minutes",
        idle30: "30 minutes (GPT / Gemini reference)",
        idle60: "60 minutes (Claude extended cache reference)",
        idle720: "720 minutes (GPT 12-hour reference)",
        idle1440: "1440 minutes (older GPT, up to 24 hours; not guaranteed)",
        idle10080: "7 days (10080 minutes)",
        idle43200: "30 days (1 month, 43200 minutes)",
        idleCustom: "Custom",
        idleCustomMinutes: "Custom idle time (minutes)",
        idleDurationHint: "Custom accepts 1–43200 whole minutes; 1 month is fixed at 30 days (43200 minutes). The 7-day and 30-day presets are idle policies, not provider cache lifetimes. Select Off to disable.",
        idleReferences: "Idle rules & provider cache references",
        idleClaudeHint: "Claude caches last at least 5 minutes by default, with a 1-hour option. Time starts when the request using the cache begins, including response generation.",
        idleHint: "Off by default and independent of the automatic compaction switch for context pressure. Estimate idle time from this session’s latest actual user, assistant or tool activity to when the new user message is queued. Unknown timestamps do not trigger compaction.",
        idleTriggerHint: "After the selected interval, only at the first step of a new user turn, first run 0-LLM microcompaction (folding old oversized tool outputs & repeated reads while keeping the newest 4 hot tool outputs) before optional full idle summary on any history that can still be compacted before sending if still needed. Active tool loops do not trigger it. If compaction fails, keep the new input and stop that request.",
        idleGptHint: "For GPT-5.6 and later in the Responses API, the default minimum cache lifetime is 30 minutes, with 12 hours available. This governs cache-read pricing eligibility, without guaranteeing a cache hit or lower latency. For older models, in_memory typically lasts 5–10 idle minutes, up to 1 hour; 24h typically lasts around 30 minutes, up to 24 hours. Support and defaults vary by model and organization policy; maximum retention is not guaranteed.",
        idleCacheHint: "These times are manual trigger references, not the provider’s actual cache expiry. The 12 / 24-hour options apply only when the upstream enables the corresponding cache policy; this setting does not enable or modify upstream caching. Gemini’s 30 minutes is this plugin’s trigger reference, not an official cache TTL. DeepSeek / GLM currently have no reliable fixed TTL; choose a custom time.",
        idleRange: "Custom idle time must be an integer from 1 to 43200 minutes. Select Off to disable.",
        compressing: "Compacting…",
        retryCount: "Retries after failure",
        retryDelay: "Base retry delay (seconds)",
        summaryTimeout: "Timeout per summary request (seconds)",
        retryHint: "Up to {count} retries ({total} attempts total).",
        retryDelayHint: "Doubles per retry, capped at 30s.",
        timeoutHint: "Per-request timeout; timed-out calls may retry.",
        retryCountRange: "Retries after failure must be an integer from 0 to 4.",
        retryDelayRange: "Base retry delay must be between 0 and 30 seconds (millisecond precision).",
        summaryTimeoutRange: "Timeout per summary request must be between 5 and 3600 seconds.",
        summaryConcurrency: "Summary concurrency",
        summaryConcurrencyHint: "Default 2 (1–6); higher speeds up multi-chunk compaction, too high risks 429 rate limits.",
        concurrencyRange: "Summary concurrency must be an integer from 1 to 6.",
        summaryReasoningEffort: "Summary reasoning effort",
        summaryReasoningAuto: "auto (default: inherit on same-route Anthropic for cache, low elsewhere; off stays off)",
        summaryReasoningLow: "low (reduced reasoning, faster)",
        summaryReasoningNone: "none (omit reasoning effort)",
        summaryReasoningMinimal: "minimal (minimal reasoning)",
        summaryReasoningMedium: "medium (medium reasoning)",
        summaryReasoningHigh: "high (high reasoning)",
        summaryReasoningXhigh: "xhigh (extra-high reasoning)",
        summaryReasoningMax: "max (maximum reasoning)",
        summaryReasoningInherit: "inherit (always follow session reasoning effort)",
        summaryReasoningHint: "Default auto: inherits session effort on same-route Anthropic/Claude to preserve prompt KV caches and caps other routes (e.g. DeepSeek/GLM) to low, while keeping reasoning off when the main session disables it. Explicit selections override per your choice (stepping down automatically if unsupported).",
        reasoningEffortRange: "Summary reasoning effort must be auto, low, none, minimal, medium, high, xhigh, max, or inherit.",
        summaryCjkTokensPerChar: "Conservative CJK budget weight (summaryCjkTokensPerChar)",
        summaryCjkWeight075: "0.75 tok/char (default: fits modern DeepSeek/Qwen tokenizers)",
        summaryCjkWeight085: "0.85 tok/char (moderately conservative)",
        summaryCjkWeight10: "1.0 tok/char (compatibility for finer tokenizers)",
        summaryCjkWeight125: "1.25 tok/char (extra-conservative budget)",
        summaryCjkWeightCustom: "{weight} tok/char (custom saved)",
        summaryCjkTokensPerCharHint: "Host surface estimates with chars/4, while summary chunk budgeting uses configurable CJK weighting (summaryCjkTokensPerChar, default 0.75 tok/char — a conservative heuristic rather than exact model BPE) to preserve prefix KV caching on 128k Chinese sessions; the 4 permanent archive/compact tool schemas occupy ~2.5 KB (~645 DSH / ~697 BPE tok) fixed prefix overhead. Raise to 1.0 if an older tokenizer splits CJK finer.",
        summaryCjkTokensPerCharRange: "Conservative CJK budget weight must be a finite number between 0.5 and 1.5.",
        cachePreservePrefix: "Preserve checkpoint prefix KV cache (cachePreservePrefix)",
        cachePreservePrefixOn: "On (default: keep existing checkpoints as prefix cache floor)",
        cachePreservePrefixOff: "Off (allow re-folding across old checkpoints; keeps manual /compact tail)",
        cachePreservePrefixHint: "When on, uses the latest existing checkpoint as a prefix KV-cache floor. When off, allows auto and manual /compact to re-fold across old checkpoints while still preserving the manual /compact tail (manualRetain). Takes effect immediately without restarting DSH; clearing the override falls back to cordis.patch.yml.",
        cachePreservePrefixClear: "Clear prefix cache override (inherit cordis.patch.yml)",
        cachePreservePrefixCleared: "Prefix cache override cleared. No DSH restart needed; inherited cordis.patch.yml value is active.",
        auditCoverageScope: "Legacy audit scope (auditCoverageScope)",
        auditCoverageScopeRecent: "recent (legacy default)",
        auditCoverageScopeSpanNew: "span-new (legacy)",
        auditCoverageScopeAll: "all (legacy)",
        auditCoverageScopeHint: "Semantic checks on summary prose have been retired. Legacy audit settings are accepted for compatibility. Structure, verbatim quotes, channel isolation and budget checks remain active.",
        auditCoverageScopeRange: "Constraint coverage audit scope must be recent, span-new, or all.",
        engineInactiveTitle: "Warning: Weave engine not detected. Check your settings and restart DSH",
        engineInactiveBody: "The plugin UI has loaded. Check whether your preset supplies its own engine or another compaction plugin such as billion-context is enabled. Fully quit and restart DSH, then check again.",
        runtimeTitle: "Weave runtime",
        runtimeVersions: "Loaded {loaded} · Installation directory {installed}",
        runtimeMounted: "Weave engines mounted on this host: {count} · Versions: {versions}",
        runtimeUnmounted: "Weave engine · Not mounted",
        runtimeUnknown: "Unknown",
        runtimeMismatch: "Warning: Versions differ. Fully quit and restart DSH, then check again.",
        runtimeHint: "This check covers the entire host. Run /weave-status in the target session to verify its engine.",
        runtimeCopy: "Copy runtime status",
        runtimeCopied: "Copied versions and engine counts",
        runtimeCopyFailed: "Clipboard unavailable. Copy the details manually.",
        pressureBreakerAction: "Pressure circuit breaker policy",
        pressureBreakerConfirm: "confirm (default: block and offer bypass confirmation / retry)",
        pressureBreakerDegrade: "degrade (warn and bypass within request budget)",
        pressureBreakerBlock: "block (strictly blocked; allow retry or restore only)",
        pressureBreakerActionHint: "Controls whether a session can continue chatting inside the request budget after repeated automatic pressure failures (persistence failures, pending continuations, and the hard request budget always stay enforced).",
        pressureBreakerActionRange: "Pressure circuit breaker policy must be confirm, degrade, or block.",
        breakerBlockedTitle: "Error: Automatic compaction paused (circuit breaker tripped)",
        breakerBypassedTitle: "Warning: Automatic compaction tripped (temporarily bypassed by policy)",
        breakerBillingWarning: "Warning: while bypassing compaction, turns send full uncompressed context and token billing can rise sharply; hard context-window limits still block oversized requests.",
        breakerFailureCode: "Error code: {code}",
        breakerDiagnosticId: "Diagnostic ID: {id}",
        breakerRetry: "Retry compaction",
        breakerRetryBypassed: "Re-try compaction",
        breakerRetrying: "Retrying…",
        breakerRetryFailed: "Retry compaction failed: {error}",
        breakerBypass: "Continue chat (skip auto-compact)",
        breakerBypassConfirmHint: "Confirm to temporarily skip automatic pressure compaction while total tokens remain under the hard request budget; no history is deleted and you can restore blocking or retry anytime.",
        breakerBypassConfirm: "Confirm bypass",
        breakerRestoreBlock: "Restore block",
        breakerBypassFailed: "Failed to update breaker bypass: {error}",
        runtimeRoute: "Summary model selection",
        runtimeConfigured: "Configured model first",
        runtimeSession: "Follow session",
        runtimeAuto: "Automatic pressure compaction",
        runtimeIdle: "Idle trigger (minutes)",
        runtimeWindow: "Fallback context window",
        runtimeInvalid: "Warning: Saved settings failed engine validation. Review and save them again. Compaction may be blocked until repaired.",
        runtimeDetails: "View effective settings, sources and request counts",
        runtimeBaseHint: "Base settings for the next operation, refreshed on save. Model rules and running operations can differ.",
        runtimeMixed: "Varies by engine",
        runtimeSource_default: "Default",
        runtimeSource_engine: "Engine",
        runtimeSource_settings: "Settings",
        runtimeActivity: "Summary requests",
        runtimeCalls: "{requests} settled requests across {measured} engines, including {warmups} warm-ups. Incomplete streams {incomplete}, unknown usage {missingUsage}, warm-up results reused {reused}.",
        runtimeCache: "Cache reads {readTokens} tokens ({readReports} reports), writes {writeTokens} tokens ({writeReports} reports).",
        runtimeCountHint: "Includes retries across sessions on currently mounted engines. Counts reset on remount. Cache totals include reported values only and cannot establish chat hit rates or cost. Reopen settings to refresh.",
        runtimeShare: "Copy redacted report with versions, settings and counts",
        runtimeShared: "Redacted report copied",
        breakerShare: "Copy redacted diagnostics",
        breakerShared: "Redacted diagnostics copied",
        breakerCopyDiagnostic: "Copy local details (includes path, keep private)",
        breakerCopiedDiagnostic: "Copied",
        breakerReportIssue: "Report issue",
        postCompactReinject: "Post-compact workspace file re-injection",
        postCompactReinjectOn: "On (default: 0 extra summary LLM calls, fresh read of up to 5 recent files)",
        postCompactReinjectOff: "Off (do not re-inject recent local workspace files)",
        postCompactReinjectHint: "Uses 0 extra summary LLM calls; after compaction, freshly reads up to 5 recent local workspace files (default 24KB cap, added to subsequent main-turn context input; auto-scales down on small safety windows such as 64k unless custom limits are configured), skipping AGENTS.md, secrets, and remote sessions.",
        postCompactReinjectExcludeGlobs: "Workspace file re-injection exclude globs (optional, comma or newline separated)",
        postCompactReinjectExcludeGlobsPlaceholder: "e.g. .dsh/surfcore/**/whale-diary*.md, *.log",
        postCompactReinjectExcludeGlobsHint: "Case-insensitive workspace-relative exclude globs (*, ?, ** supported); max 64 entries, 256 chars each. Useful for skipping diary/journal/log files after compaction.",
        postCompactReinjectExcludeGlobsRange: "Re-injection exclude globs must have at most 64 entries of at most 256 characters each.",
        postCompactReinjectWorkspaceOverrides: "Per-workspace file re-injection overrides (optional, path=true|false per line or JSON)",
        postCompactReinjectWorkspaceOverridesPlaceholder: "e.g. D:/work/app-a=false\n/srv/repos/app-b=true",
        postCompactReinjectWorkspaceOverridesHint: "Override file re-injection per exact workspace root path (false disables even if globally on; true enables even if globally off; slash-normalized & case-insensitive on Windows). Up to 64 entries; secret/symlink guards always remain active.",
        postCompactReinjectWorkspaceOverridesRange: 'Workspace re-injection overrides must be "path=true|false" lines or a valid JSON boolean map (max 64 entries, key <= 512 chars).',
        observationMasking: "Stage-1 0-LLM observation masking (observationMaskingEnabled)",
        observationMaskingOn: "On (default: 0 summary LLM calls, archive large old tool outputs with history_read pointers)",
        observationMaskingOff: "Off (skip Stage-1 masking and go straight to summary LLM compaction)",
        observationMaskingHint: "On by default with 0 extra summary LLM calls: archives older non-error tool outputs >= 4000 chars outside the hot tail into head/tail previews, skipping the summary model whenever space targets are met (originals remain accessible via history_read). Disable only if you want every pressure trigger to go straight to full LLM summarization.",
        persistedOutput: "Spill oversized tail tool outputs (Persisted-Output)",
        persistedOutputOn: "On (default: 0 LLM, archive unsent tail tool outputs ≥ 32768 chars)",
        persistedOutputOff: "Off (keep oversized unsent tail tool outputs inline)",
        persistedOutputHint: "Uses 0 LLM tokens with 0 prefix-cache invalidation; archives only newly landed unsent tail successful tool outputs (skipping isError: true) with a 1200-char head/tail preview, never mutating prior history.",
        microcompact: "Idle 0-LLM microcompaction (Microcompact)",
        microcompactOn: "On (default: keep newest 4 hot outputs, fold older large outputs & repeated reads)",
        microcompactOff: "Off (skip 0-LLM microcompaction after idle timeout)",
        microcompactHint: "Shares the idle interval with 0 LLM calls (requires setting an idle interval above > 0 to take effect; inactive when 0); preserves the newest 4 hot tool outputs while folding older oversized tool outputs and same-path repeated reads before optional full idle summary if still needed.",
        snip: "Last-resort 0-LLM emergency pruning (Snip)",
        snipOn: "On (default: 0 LLM, prune old tool loops near hard budget or on 413)",
        snipOff: "Off (disable 0-LLM last-resort emergency pruning)",
        snipHint: "On by default, 0 LLM calls; triggers only as a last resort when approaching messageBudgetTokens or hitting 413 after regular compaction/continuation fails, archiving pruned tool loops with history_read pointers and never dropping recent user messages.",
        sessionMemoryMode: "Background summary pre-warm mode",
        sessionMemoryModeOff: "off (disabled: 0 extra background calls)",
        sessionMemoryModeJit: "jit (default: just-in-time single pre-warm at >=90% threshold & Stage-1 insufficient, max 1/cycle)",
        sessionMemoryModeContinuous: "continuous (continuous incremental pre-warm between turns within cycle cap)",
        sessionMemoryModeRange: "Background summary pre-warm mode must be off, jit, or continuous.",
        sessionMemoryEnabled: "Background summary pre-warming",
        sessionMemoryEnabledToggle: "Pre-generate summaries in background between turns or long-loop steps",
        sessionMemoryHint: "jit is enabled by default: runs a read-only background pre-warm at most once per compaction cycle when idle/turn-end/step-end, >= 90% auto threshold (effective capacity), and Stage-1 observation masking alone is insufficient. Switch to off anytime or choose the Cost Control (cost-control) preset to disable background calls. continuous refreshes incrementally between turns. Both consume extra API usage.",
        sessionMemoryMaxCalls: "Background memory pre-warm limit per cycle (1–100)",
        sessionMemoryMaxCallsHint: "Caps incremental calls per compaction cycle in continuous mode (default 8; jit mode always caps real dispatches at 1/cycle); automatically resets after each successful compaction commit and never blocks normal chat or /compact.",
        sessionMemoryMaxCallsRange: "Background memory pre-warm limit must be an integer between 1 and 100.",
        slowNudgeText: 'This compaction took {sec}s · Enable "Just-in-time single pre-warm" to shorten wait time on cache hits; may increase API usage (at most 1 background dispatch per compaction cycle).',
        slowNudgeEnable: "Enable JIT pre-warm",
        slowNudgeEnabling: "Enabling…",
        slowNudgeEnableFailed: "Failed to enable JIT pre-warm: {error}",
        contextCollapseEnabled: "Expired-window context collapse (Context Collapse)",
        contextCollapseEnabledToggle: "Enable progressive collapse inside expired idle window (off by default)",
        contextCollapseHint: "Opt-in (disabled by default). Triggers ONLY inside the expired idleCompactionMinutes resume window after 0-LLM Microcompact (NEVER runs during a warm prompt cache, and stays inactive when idleCompactionMinutes is 0); may invoke a summary LLM call consuming API balance.",
        overallProgress: "Overall {percent}%",
        overallTokensProgress: "Processed {processed} / {total} tok",
        phase_idle: "Idle",
        phase_detecting: "Inspecting session…",
        phase_backing_up: "Creating & verifying session backup…",
        phase_masking: "Masking verbose tool outputs…",
        phase_planning: "Planning compaction range…",
        phase_summarizing: "Generating summary…",
        phase_folding: "Folding checkpoints…",
        phase_continuing: "Running paged continuation…",
        phase_auditing: "Checking summary structure, quotes and budget…",
        phase_committing: "Committing checkpoint atomically…",
        phase_migrating: "Converting billion-context format…",
        phase_restoring: "Restoring session backup…",
        phase_done: "Compaction complete",
        phase_error: "Compaction failed",
        waveTotalProgress: "Wave {index}/{total}",
        waveProgress: "Wave {index}",
        chunkTotalProgress: "Chunk {index}/{total}",
        chunkProgress: "Chunk {index}",
        pageTotalProgress: "Page {index}/{total}",
        pageProgress: "Page {index}",
        attemptProgress: "Attempt {attempt}/{max}",
        retryReason_CONSTRAINT_LOST: "Retry: constraint audit failed",
        retryReason_CONSTRAINT_POLARITY_LOST: "Retry: polarity conflict",
        retryReason_SUMMARY_NOT_SMALLER: "Retry: summary not smaller",
        retryReason_SUMMARY_STRUCTURE_INVALID: "Retry: invalid structure",
        retryReason_CONTINUATION_STRUCTURE: "Retry: invalid structure",
        retryReason_PROGRESS_FACT_CONFLICT: "Retry: progress fact conflict",
        retryReason_RETIRED_MEMORY_REINTRODUCED: "Retry: retired requirement",
        retryReason_EMPTY_SUMMARY: "Retry: empty summary",
        retryReason_MAX_TOKENS: "Retry: output truncated",
        retryReason_SUMMARY_TIMEOUT: "Retry: timeout",
        retryReason_RATE_LIMITED: "Retry: rate limited",
        retryReason_CONTEXT_WINDOW_EXCEEDED: "Retry: input limit exceeded",
        retryReason_SUMMARY_FOREIGN_BILI_FORMAT: "Retry: legacy bili format (check proxy)",
        retryReason_BILI_PROXY_CONFLICT: "Aborted: bili local proxy preflight conflict",
        retryReason_BILI_COEXISTENCE_CONFLICT: "Blocked: active billion-context plugin conflict",
        retryReasonGeneric: "Retry: {code}",
        biliConflictTitleActive: "Error: Active billion-context plugin detected alongside Weave",
        biliConflictTitleProxy: "Warning: Suspected billion-context local proxy residue detected",
        biliConflictTitleBoth: "Error: Active billion-context plugin and local proxy residue detected",
        biliConflictBody: "Running billion-context or leaving its local proxy active alongside Weave causes 413 rejections or incompatible summary formats. Complete these steps before continuing:",
        biliConflictStep1: "1. Open Plugin Manager and disable or uninstall billion-context (including billion-context-dsh).",
        biliConflictStep2: "2. Check your model provider settings and restore any baseUrl pointing to a 127.0.0.1 / localhost bili proxy back to the direct upstream URL.",
        biliConflictStep3: "3. Fully restart DSH (even if you just toggled billion-context off in the UI, a full restart is required to clear residual in-memory hooks and local proxy ports).",
        biliConflictStep4: "4. To preserve older billion-context sessions, run /compact migrate or restore a verified backup after restarting.",
        biliConflictSignal: "Detected signals: {signals}",
        biliConflictBannerText: "billion-context coexistence or proxy residue detected — disable it, restore baseUrl, and restart DSH.",
        biliConflictReopen: "View fix steps",
        biliConflictDismiss: "Dismiss for now",
        tokenDelta: "{before} → {current} tok",
        tokenSingle: "{before} tok",
        tokenTarget: "target {target}",
        auditFallbackNotice: "Legacy · Controlled fallback: {count}",
        maskedCount: "masked {count}",
        maskedSaved: "masked {count} (-{saved} tok)",
        auxCacheHit: "Summary cache hit {pct}%",
        auxReasoning: "Summary reasoning {tokens}",
        reinjectedFiles: "Reinjected {files} files ({bytes})",
        sessionMemoryUpdating: "Background memory pre-warming ({used}/{max} this cycle)",
        sessionMemoryReady: "Background memory ready ({nodes} nodes · {used}/{max} this cycle)",
        sessionMemoryActive: "Background memory {used}/{max} this cycle",
        overallNodesProgress: "Processed {processed} / {total} nodes",
        streamReceiving: "received {chars} chars",
        streamChunks: "streaming ({chunks})",
        streamWaiting: "Waiting for model…",
        streamFirstChunk: "TTFT {ms}",
        streamIdle: "idle {ms}",
        biliDetectedTitle: "Detected billion-context format",
        biliVariantAuthored: "authored checkpoint",
        biliVariantRaw: "proxy raw log",
        biliVariantDsh: "billion-context-dsh",
        biliVariantMixed: "mixed format",
        biliFoldBlocks: "{count} fold block(s)",
        biliToolCalls: "{count} tool record(s)",
        biliBrokenPairing: "broken tool pairing",
        biliPreflightFoldAdopt: "Preflight: reuses old fold summaries (zero model cost)",
        biliPreflightLocalRepair: "Preflight: can repair broken tool pairing locally · zero model cost",
        biliPreflightRolling: "Preflight: requires rolling summarization (~{nodes} msgs / ~{tokens})",
        biliPreflightLargeSession: "Large session: consider setting a cheaper summary model in Settings or starting a new session",
        biliConvert: "Convert to Weave",
        biliConverting: "Backing up & converting…",
        biliWaitOpenTurn: "Wait for the current turn to finish before converting",
        biliWaitBusy: "Wait for active compaction to finish before converting",
        biliConvertConfirmHint: "Weave creates a SHA-256 verified backup before conversion. Only JSONL sessions can restore a matching JSONL backup. SQLite snapshots are export-only. Conversion and the first follow-up may create a new prefix and increase uncached input costs.",
        backupSnapshotOnly: "SQLite snapshot · export only",
        backupSqliteTarget: "This session uses SQLite. An older JSONL backup cannot be restored in place.",
        biliConvertConfirm: "Backup & Convert",
        biliConvertDone: "Converted to Weave format with a full backup preserved.",
        biliConvertResumedDone: "Migration completed from the saved checkpoint.",
        biliConvertStarted: "Full backup verified; running conversion…",
        biliConvertFailed: "Compatibility conversion failed: {error}",
        biliDismiss: "Ignore",
        biliDismissTitle: "Not a billion-context session; dismiss for this session",
        backupSaved: "Backup: {id}",
        backupPathLabel: "Backup path: ",
        backupOriginalLabel: "Original backup",
        backupSnapshotLabel: "Snapshot",
        backupSelectLabel: "Select backup to view",
        backupNodeCount: "{count} nodes",
        backupRestore: "Restore backup",
        backupRestoring: "Preparing restore…",
        backupRestoreConfirmHint: "Overwrites current session history from backup {id} (a safety copy is saved first); if open, writes lock and restore completes when you close and reopen the session (or reload DSH).",
        backupRestoreConfirm: "Confirm restore",
        backupRestored: "Backup {id} restored.",
        backupRestoreArmed: "Backup restore armed ({id}). Close and reopen the session (or reload DSH) to load the restored history.",
        backupRestoreFailed: "Backup restore failed: {error}",
        copyPath: "Copy",
        copiedPath: "Copied",
        pause: "Pause",
        pausing: "Pausing…",
        cancelFailed: "Failed to pause: {error}",
        concurrencyChip: "{count}×",
        rateLimitedChip: "rate-limited",
        resumeMigrationTitle: "Migration paused",
        resumeMigrationChunks: "{count} chunks committed",
        resumeCompactionTitle: "Compaction paused",
        resumeSourceChangedTitle: "Saved checkpoint invalidated (source changed)",
        resumeOrphanedPendingTitle: "Orphaned continuation checkpoint",
        resumeSourceChangedDetail: "Original conversation history is intact; source messages changed while paused—discard the stale checkpoint to continue",
        resumeOrphanedPendingDetail: "Paged checkpoint verified. Resume with /compact. Summary charges may apply.",
        resumeOrphanBlocked: "Cannot safely resume this checkpoint. Check the session and recovery records first.",
        resumeOrphanConfirmHint: "Resuming this checkpoint calls the summary model and may incur new charges. Continue?",
        resumeOrphanConfirm: "Confirm and resume",
        resumeUnverifiedTitle: "Checkpoint not yet verified",
        resumeUnverifiedDetail: "The session has not loaded yet. Verification will run after loading.",
        resumeInvalidTitle: "Invalid checkpoint record",
        resumeInvalidDetail: "The record is damaged. Original history is intact. Discard the checkpoint before compacting again.",
        resumeSeqRange: "nodes #{start}–#{end}",
        resumeProgressDetail: "{percent}% done · {remaining} remaining",
        resumePausedBudget: "call budget reached",
        resumePausedFailure: "paused after failures",
        resumeAutoHint: "Auto-resumes on next message",
        resumeMigrationManualHint: "Migration paused; click Continue migration or run /compact resume (will not auto-resume on messages)",
        resumeMigrationAction: "Continue migration",
        resumeCompactionAction: "Continue compaction",
        resumingAction: "Resuming…",
        resumeFailed: "Failed to resume: {error}",
        discardResume: "Discard",
        discardResumeAction: "Discard checkpoint",
        discardingResume: "Discarding…",
        discardResumeConfirmHint: "Discarding clears the saved checkpoint progress (any full session backup remains intact).",
        discardResumeConfirm: "Discard",
        discardResumeFailed: "Failed to discard checkpoint: {error}",
        doneSummary: "Compaction complete",
        errorFallback: "Compaction did not complete. Check diagnostics or try again.",
        cancel: "Cancel",
        dismiss: "Dismiss",
        archiveWarnDockTitle: "Local archive storage notice",
        archiveWarnDockDetail: "Weave local archives (sessions/) use {total}, exceeding the {warn} notice threshold.",
        archiveWarnDockNoAutoDelete: "Archives are never auto-deleted. Set the threshold to `0` in Settings → Compaction (Weave) → Archive storage & media limits to disable, or manage archives manually.",
        archiveStorageTitle: "Local Archive Storage",
        archiveStorageStats: "Used {total} · Backups {backup} · {sessions} sessions · {legacy} legacy plain spans",
        archiveStorageWarnBanner: "Warning: Exceeds notice threshold ({warn}): archives are never auto-deleted. Set threshold to `0` to disable, or manually compress legacy spans / clean up verified orphans.",
        archiveWarnMb: "Archive storage notice threshold (MiB, 0 = off)",
        archiveWarnMbHint: "Default 512 MiB (0 = disable notices). Soft warning only; never auto-deletes archives or blocks sending.",
        archiveWarnMbRange: "Archive storage notice threshold must be an integer between 0 and 102400 MiB.",
        maxVisibleAttachmentMb: "Visible image byte high-watermark (MiB, 0 = off)",
        maxVisibleAttachmentMbHint: "Default 16 MiB (0 = disable byte trigger). When exceeded, batch-offloads older images in one shot while keeping newest 6 hot (0 LLM, never mutates user/message).",
        maxVisibleAttachmentMbRange: "Visible image byte threshold must be an integer between 0 and 1024 MiB.",
        maxVisibleImages: "Visible image count high-watermark (0 = off)",
        maxVisibleImagesHint: "Default 24 images (0 = disable count trigger; includes >= 20 guard for >2000px edges). Batch-offloads to low watermark to keep KV cache stable.",
        maxVisibleImagesRange: "Visible image count threshold must be an integer between 0 and 500.",
        archiveCompressLegacy: "Losslessly compress legacy spans",
        archiveCompressing: "Compressing…",
        archiveCompressDone: "Losslessly compressed {count} legacy spans, freeing {saved} ({failed} failed).",
        archiveCompressFailed: "Failed to compress legacy spans: {error}",
        archiveCleanupOrphans: "Clean up orphan archives",
        archiveCleanupConfirmHint: "Delete whole directories for only {count} host-verified missing sessions ({bytes}); active and uncertain sessions are always preserved.",
        archiveCleanupConfirm: "Confirm orphan deletion",
        archiveCleanupDone: "Cleaned up {count} orphan session archives, freeing {bytes}.",
        archiveCleanupUnavailable: "Current host does not support orphan verification; cleanup is disabled to prevent accidental deletion.",
        archiveCleanupFailed: "Failed to clean up orphan archives: {error}",
        presetsHeading: "Experience Presets (3 tiers)",
        presetsHint: "Apply one of 3 hot-savable policy profiles; editing any individual control below switches back to Custom.",
        presetActiveLabel: "Active profile: {name}",
        presetCustomLabel: "Custom",
        preset_balanced_label: "Balanced (Recommended)",
        preset_balanced_desc: "Default 80% trigger, concurrency 2, auto effort, 0-LLM guards, and jit single pre-warm (>=90%, max 1/cycle) for balanced latency and cache.",
        "preset_cost-control_label": "Cost Control",
        "preset_cost-control_desc": "85% trigger, concurrency 1, low effort, 30m idle microcompact, file re-injection & background pre-warm off.",
        "preset_fast-long_label": "Fast Long-Horizon",
        "preset_fast-long_desc": "75% trigger, concurrency 3, 30m idle microcompact, and jit single pre-warm enabled (max 1/cycle).",
        presetDiffTitle: "Parameter differences vs Balanced",
        presetDiffSameAsBalanced: "All preset fields match Balanced defaults.",
        presetDiffNoModelAuditNote: "Switching presets never changes your chosen summary model/route or your audit settings.",
        presetFastLongCostNote: "Note: Background summary pre-warming (jit / continuous) is enabled and may incur cycle-capped background summary calls.",
        presetField_thresholdRatio: "trigger {val}%",
        presetField_minimumReductionRatio: "Min reduction {val}%",
        presetField_minimumReductionRatioOverride: "Min reduction {val}% (override)",
        presetField_summaryConcurrency: "concurrency {val}",
        presetField_summaryReasoningEffort: "reasoning {val}",
        presetField_idleCompactionMinutes: "idle {val}m",
        presetField_observationMaskingEnabled: "obs mask {val}",
        presetField_persistedOutputEnabled: "tail spill {val}",
        presetField_microcompactEnabled: "microcompact {val}",
        presetField_postCompactReinjectEnabled: "reinject {val}",
        presetField_snipEnabled: "snip {val}",
        presetField_sessionMemoryMode: "session memory {val}",
        presetField_sessionMemoryEnabled: "session memory {val}",
        presetField_sessionMemoryMaxCallsPerSession: "memory cap {val}",
        presetField_contextCollapseEnabled: "collapse {val}",
        presetValOn: "on",
        presetValOff: "off",
        windowGovernanceHeading: "Context Window & Fallback (windowFallback / windowProviderMap)",
        windowGovernanceInheritedTitle: "Read-only inherited config (from cordis.patch.yml)",
        windowGovernanceInheritedNone: "No explicit file override; default fallback {fallback} tok · clamp floor {clampMin} tok",
        windowGovernanceInheritedSummary: "Inherited map {count} key(s) · explicit fallback {fallback} tok · clamp floor {clampMin} tok",
        windowGovernanceOverridesTitle: "Settings UI overrides (hot-applied, keeps cordis.patch.yml untouched)",
        windowFallbackLabel: "Unknown model fallback window (windowFallback, 4096–10000000, blank inherits)",
        windowFallbackPlaceholder: "Leave blank to inherit (default 200000)",
        windowFallbackHint: "Used only when neither the host adapter nor windowProviderMap returns a context window (integer 4096–10000000); leaving blank or clearing removes the override without materializing 200000.",
        windowFallbackRange: "Unknown model fallback window must be blank or an integer between 4096 and 10000000.",
        windowProviderMapLabel: "Model/route window map (windowProviderMap, provider/model=tokens lines or JSON)",
        windowProviderMapPlaceholder: "e.g.:\nopenai/gpt-6.1-sol=200000\nopenrouter/us/*=128000",
        windowProviderMapHint: "Supports exact provider/model and prefix wildcards (including multi-segment openrouter/us/*), max 128 keys (<= 160 chars), integer 4096–10000000; strictly rejects *, */*, /*, */model, or anthropic/claude-*. Shallow-merges over inherited map.",
        windowProviderMapRange: 'Window provider map must use "provider/model=tokens" lines or valid JSON (<= 128 entries, key <= 160 chars, integer 4096–10000000) without unsafe wildcards.',
        windowClearOverrides: "Clear window overrides (restore inherited)",
        windowOverridesCleared: "Cleared Settings UI window overrides and restored inherited config without restarting DSH.",
        windowNoticeFallback: "Warning: Active session window hit fallback ({route} → {window} tok{clampedNote}, reason: {reason}); configure an explicit mapping or fallback above.",
        windowNoticeCurrent: "Current route {route} has a window of {window} tok.",
        windowNoticeLocked: "Active session route window is durably locked at {window} tok ({route}, safety cap {safetyWindow} tok).",
        windowClampedSuffix: "; clamped to windowClampMin={clampMin}",
        windowBudgetExhaustedError: "Error: Effective message budget is {budget} tok (<= 0; window {window} tok - reserved {reserved} tok). Saving this would block all chats and compaction; increase the window, map this route in windowProviderMap, or lower main reply maxTokens.",
        windowBudgetNarrowWarning: "Warning: effective message budget is only {budget} tok (< 32768 tok; window {window} tok - reserved {reserved} tok); long sessions will compact very frequently.",
        windowFallbackInactiveExhaustedWarning: "Warning: the active route still uses its adapter window ({activeBudget} tok available) so saving is allowed, but unknown routes hitting this windowFallback ({fallbackFloor} tok - reserved {reserved} tok = {fallbackBudget} tok <= 0) would fail compaction.",
        dshGoIslandIdle: "Weave auto-compaction ready · idle, run /compact anytime",
        windowGroupSummary: "Window & capacity",
        advancedOverridesSummary: "Advanced raw config overrides (JSON)",
        advancedOverridesHint: "For advanced users only. Saving writes only to summary-config.json. Save a blank field or {} to inherit from cordis.patch.yml and plugin defaults. The YAML file stays unchanged.",
        advancedOverridesClear: "Clear advanced overrides",
        advancedOverridesReference: "Available keys, ranges and defaults",
        advancedOverridesDefault: "Default",
        advancedOverridesRetention: "Choose either a ratio or a token count for each of automatic and manual retention.",
        "advancedGroup_retention": "Retention",
        "advancedGroup_cache": "Cache and deep clearing",
        "advancedGroup_window-budget": "Window and summary budgets",
        "advancedGroup_idle": "Idle compaction",
        "advancedGroup_observation-mask": "Observation masking",
        "advancedGroup_microcompact": "Microcompaction",
        "advancedGroup_persisted-output": "Persisted output",
        "advancedGroup_snip": "Emergency trimming",
        "advancedGroup_context-collapse": "Context collapse",
        "advancedGroup_proactive-memory": "Preheat and session memory",
        "advancedGroup_reinject": "File re-injection",
        "advancedGroup_continuation-misc": "Continuation and other settings",
        ADVANCED_JSON_SYNTAX: "Invalid JSON syntax. Check double quotes, commas and brackets.",
        ADVANCED_OBJECT_REQUIRED: "Enter a JSON object. Arrays, null and individual values are invalid.",
        ADVANCED_TOO_LARGE: "Serialized JSON exceeds 16384 UTF-8 bytes.",
        ADVANCED_UNSAFE_KEY: "This object property is unsafe.",
        ADVANCED_UNKNOWN_KEY: "Unknown key. Check the reference below.",
        ADVANCED_UI_KEY: "Edit this key in the matching control above.",
        ADVANCED_LOCAL_ONLY: "Configure this key in cordis.patch.yml only.",
        ADVANCED_INVALID_TYPE: "Wrong value type.",
        ADVANCED_OUT_OF_RANGE: "Value outside the allowed range.",
        ADVANCED_CONFLICT: "These keys are mutually exclusive. Keep only one.",
        preheatGroupSummary: "Background preheat & idle compaction",
        advancedSummaryPolicySummary: "Summary execution & retention",
        archiveStorageSummary: "Archive storage & media limits",
        softCapLabel: "Large-window soft cap",
        softCapDefault: "Default 600K (about 480K at the default trigger)",
        softCapInherited: "Inherit engine setting ({value})",
        softCapOff: "Off, use the full physical window",
        softCapCustom: "Custom token count",
        softCapRange: "Enter a whole number from 65536 to 4000000 for the soft cap.",
        softCapHint: "Applies to windows ≥512K. The soft cap is saved separately. Clearing window overrides resets only the fallback and route map.",
        softCapActive: "Current working window {window} tok, trigger {threshold} tok, minimum automatic reduction {ratio}%.",
        reductionDefaults: "Without an override, the default is 20% for regular windows and 25% for windows ≥512K.",
        reductionOverride: "An explicit setting overrides the automatic default.",
        reductionAutomatic: "The current large window uses the automatic 25% default.",
        idleWakeup: "Non-human reply wakeup",
        idleWakeupToggle: "Allow non-human replies to trigger idle compaction",
        idleWakeupHint: "Only triggers 0-LLM lightweight compaction. Non-human messages never grant authorization.",
        idleWakeupOff: "Set an idle duration first.",
        skipOnce: "Skip compaction once",
        skipOnceBusy: "Arming…",
        skipOnceArmedNotice: "One-shot skip armed. Please resend your message.",
        skipOnceArmedChip: "Skip-once armed",
        skipOnceFailed: "Failed to arm one-shot skip: {error}",
        windowResetLock: "Re-probe session window",
        windowResetLockDone: "Cleared session window lock; the next request will re-probe the route window.",
        windowResetLockEmpty: "No persisted session window lock found.",
        windowResetLockFailed: "Failed to re-probe window: {error}",
        allowWindowMapAboveAdapter: "Allow exact map to override smaller adapter window",
        allowWindowMapAboveAdapterToggle: "Exact provider/model keys only (off by default)",
        allowWindowMapAboveAdapterHint: "Off by default so adapter ceilings remain enforced. When enabled, only an exact provider/model entry may raise a smaller adapter window (wildcards remain capped).",
        windowStatusEffectiveLine: "Effective window {window} tok · source {source} · est. trigger {trigger} tok",
        modelPoliciesTitle: "Per-model policies (modelPolicies, hot-saved)",
        modelPoliciesHint: "Override thresholds, retention, or summary model per exact provider/model. Untouched state keeps cordis.patch.yml inheritance; changes apply immediately.",
        modelPoliciesEmpty: "No Settings model policy overrides configured.",
        modelPoliciesAdd: "Add model policy",
        modelPoliciesRemove: "Remove",
        modelPoliciesResetInherited: "Restore YAML inheritance",
        modelPoliciesSourceOverride: "Source: Settings override",
        modelPoliciesSourceInherited: "Source: Inherited YAML ({count})",
        modelPolicyRowError: "Model policy #{index} is invalid: {reason}",
        modelPolicyMissingRoute: "both provider and model are required"
      }
    };

    // lib/client/settings-sections.js
    function renderSelectControl({ id, label, value, options, emptyOption, disabled, describedBy, hint, hintId, actionButton, onChange }) {
      const children = options.length === 0 && emptyOption ? h("option", { value: "" }, emptyOption) : options.map((opt) => h("option", { key: opt.value, value: opt.value }, opt.label));
      return h(
        "div",
        { key: id, style: fieldStyle },
        h("label", { style: labelStyle, htmlFor: id }, label),
        h("select", {
          id,
          style: inputStyle,
          value,
          ...disabled !== void 0 ? { disabled } : {},
          ...describedBy ? { "aria-describedby": describedBy } : {},
          onChange
        }, children),
        actionButton ?? null,
        hint ? h("p", { ...hintId ? { id: hintId } : {}, style: mutedStyle }, hint) : null
      );
    }
    function renderNumberControl({ id, label, min, max, step = 1, value, dataField, disabled, describedBy, hint, hintId, wrapperOpacity, onChange }) {
      return h(
        "div",
        { key: id, style: wrapperOpacity === void 0 ? fieldStyle : { ...fieldStyle, opacity: wrapperOpacity } },
        h("label", { style: labelStyle, htmlFor: id }, label),
        h("input", {
          id,
          type: "number",
          min,
          max,
          step,
          ...dataField ? { "data-field": dataField } : {},
          ...disabled !== void 0 ? { disabled } : {},
          ...describedBy ? { "aria-describedby": describedBy } : {},
          style: inputStyle,
          value,
          onChange
        }),
        hint ? h("p", { ...hintId ? { id: hintId } : {}, style: mutedStyle }, hint) : null
      );
    }
    function renderRangeControl({ id, label, min, max, step = 1, value, hint, onChange }) {
      return h(
        "div",
        { key: id, style: fieldStyle },
        h("label", { style: labelStyle, htmlFor: id }, label),
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 8 } },
          h("input", {
            id,
            type: "range",
            min,
            max,
            step,
            value,
            style: { flex: 1, accentColor: TOKEN_ACCENT },
            "aria-label": label,
            onChange: (event) => onChange(Number(event.target.value))
          }),
          h("span", { style: { minWidth: 36, textAlign: "right", fontSize: 12, fontVariantNumeric: "tabular-nums", color: TOKEN_TEXT_PRIMARY } }, "".concat(value, "%"))
        ),
        h("p", { style: mutedStyle }, hint)
      );
    }
    function renderCheckboxControl({ id, heading, toggleLabel, checked, hint, hintId, minHeight, onChange }) {
      return h(
        "div",
        { key: id, style: fieldStyle },
        h("span", { style: labelStyle }, heading),
        h(
          "label",
          {
            htmlFor: id,
            style: { display: "flex", alignItems: "center", gap: 6, minHeight, fontSize: 12, color: TOKEN_TEXT_PRIMARY, cursor: "pointer" }
          },
          h("input", {
            id,
            type: "checkbox",
            checked: Boolean(checked),
            "aria-describedby": hintId,
            style: { accentColor: TOKEN_ACCENT, margin: 0 },
            onChange: (event) => {
              const next = typeof event?.target?.checked === "boolean" ? event.target.checked : event?.target?.value === true || event?.target?.value === "true";
              onChange(next);
            }
          }),
          h("span", null, toggleLabel)
        ),
        h("p", { id: hintId, style: mutedStyle }, hint)
      );
    }
    function renderIdleWakeup({ t, form, updateField }) {
      const idleOff = form.idlePreset === "0";
      const hint = idleOff ? t('idleWakeupHint') + " " + t('idleWakeupOff') : t('idleWakeupHint');
      return h(
        "div",
        { style: { opacity: idleOff ? 0.65 : 1 } },
        renderCheckboxControl({
          id: 'weave-idle-non-human-wakeup',
          heading: t('idleWakeup'),
          toggleLabel: t('idleWakeupToggle'),
          checked: form.idleNonHumanWakeupEnabled,
          hint,
          hintId: "weave-idle-non-human-wakeup-hint",
          minHeight: 26,
          onChange: (checked) => updateField("idleNonHumanWakeupEnabled", checked)
        })
      );
    }
    function renderIdleCompactionSection({ t, form, updateField }) {
      const idleControl = renderSelectControl({
        id: 'weave-idle-compaction',
        label: t('idleCompaction'),
        value: form.idlePreset,
        describedBy: "weave-idle-duration-hint weave-idle-hint weave-idle-trigger-hint",
        options: [
          ...IDLE_PRESETS.map((value) => ({ value, label: t(value === "0" ? "idleOff" : "idle".concat(value)) })),
          { value: "custom", label: t('idleCustom') }
        ],
        onChange: (event) => updateField("idlePreset", event.target.value)
      });
      const idleCustomControl = form.idlePreset === "custom" ? renderNumberControl({
        id: 'weave-idle-custom-minutes',
        label: t('idleCustomMinutes'),
        min: 1,
        max: MAX_IDLE_COMPACTION_MINUTES,
        step: 1,
        value: form.idleCustomMinutes,
        describedBy: "weave-idle-duration-hint weave-idle-hint weave-idle-trigger-hint",
        onChange: (event) => updateField("idleCustomMinutes", event.target.value)
      }) : null;
      const cacheRefs = [
        ["OpenAI", "https://developers.openai.com/api/docs/guides/prompt-caching"],
        ["Claude", "https://platform.claude.com/docs/en/build-with-claude/prompt-caching"],
        ["Gemini", "https://ai.google.dev/gemini-api/docs/caching"],
        ["DeepSeek", "https://api-docs.deepseek.com/guides/kv_cache/"],
        ["GLM", "https://docs.bigmodel.cn/cn/guide/capabilities/cache"]
      ];
      return h(
        "div",
        { style: fieldStyle },
        h(
          "div",
          { style: idleCustomControl ? row2Style : fieldStyle },
          h("div", { id: 'weave-idle-preset' }, idleControl),
          idleCustomControl ? h("div", { id: 'weave-idle-custom' }, idleCustomControl) : null
        ),
        renderIdleWakeup({ t, form, updateField }),
        h("p", { style: mutedStyle }, t('idleCompactionHint')),
        h(
          "details",
          { style: { ...mutedStyle, marginTop: 2 } },
          h("summary", { style: { cursor: "pointer", color: TOKEN_TEXT_SECONDARY } }, t('idleReferences')),
          h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 4, paddingTop: 4 } },
            h("p", { id: 'weave-idle-duration-hint', style: mutedStyle }, t('idleDurationHint')),
            h("p", { id: 'weave-idle-hint', style: mutedStyle }, t('idleHint')),
            h("p", { id: 'weave-idle-trigger-hint', style: mutedStyle }, t('idleTriggerHint')),
            h("p", { id: 'weave-idle-gpt-hint', style: mutedStyle }, t('idleGptHint')),
            h("p", { style: mutedStyle }, t('idleClaudeHint')),
            h("p", { id: 'weave-idle-cache-hint', style: mutedStyle }, t('idleCacheHint')),
            h(
              "p",
              { style: mutedStyle },
              cacheRefs.map(
                ([label, href]) => h("a", { key: label, href, target: "_blank", rel: "noopener noreferrer", style: { marginRight: 10, color: "inherit" } }, label)
              )
            )
          )
        )
      );
    }
    function renderArchiveStoragePanel({
      t,
      form,
      loading,
      saving,
      archiveStorage,
      archiveBusy,
      archiveFeedback,
      archiveCleanupConfirm,
      setArchiveCleanupConfirm,
      updateField,
      onCompressLegacy,
      onCleanupOrphans
    }) {
      const compressDisabled = Boolean(loading || saving || archiveBusy !== null || !archiveStorage || archiveStorage.legacyPlainSpanCount === 0);
      const cleanupDisabled = Boolean(loading || saving || archiveBusy !== null || !archiveStorage || !archiveStorage.orphanProbeAvailable || archiveStorage.orphanSessionCount === 0);
      return h(
        "div",
        {
          "data-settings-archive-storage": "true",
          style: {
            display: "flex",
            flexDirection: "column",
            gap: 8,
            padding: "10px 12px",
            borderRadius: 6,
            borderWidth: 1,
            borderStyle: "solid",
            borderColor: TOKEN_BORDER_1,
            background: TOKEN_SURFACE_2
          }
        },
        h("div", { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('archiveStorageTitle')),
        archiveStorage ? h(
          "div",
          { "data-archive-stats": "true", style: { ...mutedStyle, fontVariantNumeric: "tabular-nums" } },
          formatTemplate(t('archiveStorageStats'), {
            total: formatBytes(archiveStorage.totalBytes),
            backup: formatBytes(archiveStorage.backupBytes),
            sessions: archiveStorage.sessionCount,
            legacy: archiveStorage.legacyPlainSpanCount
          })
        ) : null,
        archiveStorage?.warnExceeded === true ? h("div", {
          "data-archive-warn-banner": "true",
          style: statusNoticeStyle(TOKEN_STATE_WARNING, { fontSize: 11, lineHeight: 1.4, display: "block" })
        }, formatTemplate(t('archiveStorageWarnBanner'), { warn: formatBytes(archiveStorage.warnBytes) })) : null,
        ...ARCHIVE_NUMBER_FIELDS.map(
          (spec) => renderNumberControl({
            id: spec.id,
            label: t(spec.labelKey),
            min: spec.min,
            max: spec.max,
            step: spec.step,
            dataField: spec.dataField,
            value: form[spec.key],
            disabled: loading || saving,
            hint: t(spec.hintKey),
            hintId: spec.hintId,
            onChange: (e) => updateField(spec.key, e.target.value)
          })
        ),
        h(
          "div",
          { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
          h("button", {
            type: "button",
            "data-action": "archive-compress-legacy",
            disabled: compressDisabled,
            style: disabledStyle(buttonStyle, compressDisabled),
            onClick: onCompressLegacy
          }, archiveBusy === "compress" ? t('archiveCompressing') : t('archiveCompressLegacy')),
          h("button", {
            type: "button",
            "data-action": "archive-cleanup-orphans",
            disabled: cleanupDisabled,
            style: disabledStyle(buttonStyle, cleanupDisabled),
            onClick: () => setArchiveCleanupConfirm((v) => !v)
          }, t('archiveCleanupOrphans'))
        ),
        archiveStorage && !archiveStorage.orphanProbeAvailable ? h("p", { "data-archive-probe-unavailable": "true", style: mutedStyle }, t('archiveCleanupUnavailable')) : null,
        archiveCleanupConfirm && archiveStorage?.orphanProbeAvailable && archiveStorage.orphanSessionCount > 0 ? h(
          "div",
          {
            "data-confirm": "archive-cleanup-orphans",
            style: { ...confirmBannerStyle, flexDirection: "column", alignItems: "stretch", padding: "6px 8px" }
          },
          h(
            "span",
            { style: { fontSize: 11, color: TOKEN_TEXT_PRIMARY, lineHeight: 1.4 } },
            formatTemplate(t('archiveCleanupConfirmHint'), {
              count: archiveStorage.orphanSessionCount,
              bytes: formatBytes(archiveStorage.orphanBytes)
            })
          ),
          h(
            "div",
            { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
            h("button", {
              type: "button",
              "data-action": "archive-cleanup-confirm",
              disabled: archiveBusy !== null,
              style: primaryStyle,
              onClick: onCleanupOrphans
            }, t('archiveCleanupConfirm')),
            h("button", {
              type: "button",
              "data-action": "archive-cleanup-cancel",
              disabled: archiveBusy !== null,
              style: buttonStyle,
              onClick: () => setArchiveCleanupConfirm(false)
            }, t('cancel'))
          )
        ) : null,
        archiveFeedback ? h(
          "p",
          {
            "data-archive-feedback": archiveFeedback.kind,
            style: {
              display: "flex",
              alignItems: "center",
              gap: 6,
              margin: 0,
              fontSize: 11,
              lineHeight: 1.4,
              color: TOKEN_TEXT_PRIMARY
            }
          },
          h("span", {
            "aria-hidden": "true",
            style: statusDotStyle(
              archiveFeedback.kind === "error" ? TOKEN_STATE_ERROR : archiveFeedback.kind === "warning" ? TOKEN_STATE_WARNING : TOKEN_STATE_SUCCESS
            )
          }),
          h("span", null, archiveFeedback.text)
        ) : null
      );
    }
    function renderSoftCapStatus(t, ws) {
      if (ws?.largeWindowSoftCapApplied !== true) return null;
      return h(
        "p",
        { style: mutedStyle, "data-soft-cap-status": "true" },
        formatTemplate(t('softCapActive'), {
          window: ws.workingWindow,
          threshold: ws.thresholdTokens,
          ratio: Math.round(ws.effectiveMinimumReductionRatio * 100)
        })
      );
    }
    function renderSoftCapControls({ t, form, inheritedPolicyConfig, updateField, saving }) {
      const inherited = inheritedPolicyConfig?.largeWindowSoftCapTokens;
      const defaultLabel = inherited == null ? t('softCapDefault') : formatTemplate(t('softCapInherited'), {
        value: inherited === 0 ? t('softCapOff') : inherited + " tok"
      });
      return h(
        "div",
        { style: row2Style },
        renderSelectControl({
          id: 'weave-large-window-soft-cap-mode',
          label: t('softCapLabel'),
          value: form.softCapMode,
          disabled: saving,
          options: [
            { value: "default", label: defaultLabel },
            { value: "off", label: t('softCapOff') },
            { value: "custom", label: t('softCapCustom') }
          ],
          hint: t('softCapHint'),
          onChange: (event) => updateField("softCapMode", event.target.value)
        }),
        renderNumberControl({
          id: 'weave-large-window-soft-cap-custom',
          label: t('softCapCustom'),
          min: MIN_LARGE_WINDOW_SOFT_CAP_TOKENS,
          max: MAX_LARGE_WINDOW_SOFT_CAP_TOKENS,
          value: form.softCapCustom,
          disabled: saving || form.softCapMode !== "custom",
          onChange: (event) => updateField("softCapCustom", event.target.value)
        })
      );
    }
    function renderInheritedWindow(t, { inhMap, inhFallback, clampMin, explicitFallback }) {
      const inhEntries = Object.entries(inhMap);
      const inheritedLine = inhEntries.length > 0 || explicitFallback ? formatTemplate(t('windowGovernanceInheritedSummary'), {
        count: inhEntries.length,
        fallback: inhFallback,
        clampMin
      }) : formatTemplate(t('windowGovernanceInheritedNone'), {
        fallback: inhFallback,
        clampMin
      });
      return h(
        "div",
        {
          "data-window-inherited-panel": "true",
          style: {
            border: "1px solid ".concat(TOKEN_BORDER_1),
            borderRadius: 6,
            padding: "6px 8px",
            display: "flex",
            flexDirection: "column",
            gap: 4,
            fontSize: 12
          }
        },
        h("span", { style: { fontWeight: 600, color: TOKEN_TEXT_SECONDARY } }, t('windowGovernanceInheritedTitle')),
        h("span", { style: { color: TOKEN_TEXT_PRIMARY, fontVariantNumeric: "tabular-nums" } }, inheritedLine),
        inhEntries.length > 0 ? h(
          "div",
          { style: { display: "flex", gap: 6, flexWrap: "wrap", fontVariantNumeric: "tabular-nums" } },
          inhEntries.slice(0, 12).map(
            ([k, v]) => h("span", { key: k, style: pillStyle(TOKEN_TEXT_SECONDARY) }, "".concat(k, "=").concat(v))
          )
        ) : null
      );
    }
    function renderRouteNotice(t, ws, { inhFallback, clampMin }) {
      const routeText = ws?.provider && ws?.model ? "".concat(ws.provider, "/").concat(ws.model) : ws?.provider || ws?.model || "—";
      let noticeKind = null;
      let noticeText = "";
      if (ws && (ws.source === "fallback" || ws.clamped || ws.lookupFailure)) {
        noticeKind = "warning";
        noticeText = formatTemplate(t('windowNoticeFallback'), {
          route: routeText,
          window: ws.window ?? ws.effectiveWindowFallback ?? inhFallback,
          clampedNote: ws.clamped ? formatTemplate(t('windowClampedSuffix'), { clampMin: ws.windowClampMin ?? clampMin }) : "",
          reason: ws.lookupFailure?.reason ?? "missing-window"
        });
      } else if (ws && ws.source === "locked" && ws.window) {
        noticeKind = "info";
        noticeText = formatTemplate(t('windowNoticeLocked'), {
          route: routeText,
          window: ws.window,
          safetyWindow: ws.safetyWindow ?? ws.window
        });
      } else if (ws?.window) {
        noticeKind = "info";
        noticeText = formatTemplate(t('windowNoticeCurrent'), { route: routeText, window: ws.window });
      }
      return noticeText ? h("p", {
        "data-window-status-notice": noticeKind,
        style: noticeKind === "warning" ? statusNoticeStyle(TOKEN_STATE_WARNING, { margin: 0, fontSize: 12, lineHeight: 1.4 }) : { margin: 0, fontSize: 12, lineHeight: 1.4, color: TOKEN_TEXT_SECONDARY }
      }, noticeText) : null;
    }
    function renderBudgetAlert(t, budgetAlert) {
      let budgetAlertKind = null;
      let budgetAlertText = "";
      if (budgetAlert && budgetAlert.effectiveBudget <= 0) {
        budgetAlertKind = "error";
        budgetAlertText = formatTemplate(t('windowBudgetExhaustedError'), {
          budget: budgetAlert.effectiveBudget,
          window: budgetAlert.window,
          reserved: budgetAlert.effectiveReserved
        });
      } else if (budgetAlert && budgetAlert.effectiveBudget < 32768) {
        budgetAlertKind = "warning";
        budgetAlertText = formatTemplate(t('windowBudgetNarrowWarning'), {
          budget: budgetAlert.effectiveBudget,
          window: budgetAlert.window,
          reserved: budgetAlert.effectiveReserved
        });
      } else if (budgetAlert && budgetAlert.wfEdited && budgetAlert.targetKind === "adapter" && typeof budgetAlert.fallbackBudget === "number" && budgetAlert.fallbackBudget <= 0) {
        budgetAlertKind = "warning";
        budgetAlertText = formatTemplate(t('windowFallbackInactiveExhaustedWarning'), {
          activeBudget: budgetAlert.effectiveBudget,
          fallbackFloor: budgetAlert.fallbackFloor,
          reserved: budgetAlert.rawReserved,
          fallbackBudget: budgetAlert.fallbackBudget
        });
      }
      return budgetAlertKind ? h("p", {
        "data-window-budget-alert": budgetAlertKind,
        style: statusNoticeStyle(
          budgetAlertKind === "error" ? TOKEN_STATE_ERROR : TOKEN_STATE_WARNING,
          { margin: 0, fontSize: 12, lineHeight: 1.4, fontWeight: budgetAlertKind === "error" ? 600 : 400 }
        )
      }, budgetAlertText) : null;
    }
    function renderWindowGovernanceSection({
      t,
      form,
      touched,
      saving,
      windowStatus,
      inheritedWindowConfig,
      inheritedPolicyConfig,
      windowBaseline,
      updateField,
      onClearWindowOverrides,
      onResetWindowLock,
      settingsSessionId
    }) {
      const defaults = resolveWindowDefaults(inheritedWindowConfig, windowStatus);
      const budgetAlert = evaluateWindowBudgetClient(form, touched, windowStatus, inheritedWindowConfig, windowBaseline);
      const effectiveWindow = windowStatus?.workingWindow ?? windowStatus?.safetyWindow ?? windowStatus?.window ?? null;
      const effectiveTrigger = windowStatus?.thresholdTokens ?? null;
      return h(
        "div",
        {
          "data-window-governance-section": "true",
          style: {
            border: "1px solid ".concat(TOKEN_BORDER_1),
            borderRadius: 8,
            background: TOKEN_SURFACE_2,
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: 8
          }
        },
        h("span", { style: { fontSize: 13, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('windowGovernanceHeading')),
        effectiveWindow ? h(
          "p",
          { "data-window-effective-summary": "true", style: { ...mutedStyle, color: TOKEN_TEXT_PRIMARY, fontVariantNumeric: "tabular-nums" } },
          formatTemplate(t('windowStatusEffectiveLine'), {
            window: effectiveWindow,
            source: windowStatus?.source ?? "—",
            trigger: effectiveTrigger ?? "—"
          })
        ) : null,
        renderRouteNotice(t, windowStatus, defaults),
        renderSoftCapStatus(t, windowStatus),
        renderSoftCapControls({ t, form, inheritedPolicyConfig, updateField, saving }),
        renderCheckboxControl({
          id: 'weave-allow-window-map-above-adapter',
          heading: t('allowWindowMapAboveAdapter'),
          toggleLabel: t('allowWindowMapAboveAdapterToggle'),
          checked: form.allowWindowMapAboveAdapter,
          hint: t('allowWindowMapAboveAdapterHint'),
          hintId: "weave-allow-window-map-above-adapter-hint",
          minHeight: 26,
          onChange: (checked) => updateField("allowWindowMapAboveAdapter", checked)
        }),
        renderInheritedWindow(t, defaults),
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 6 } },
          h("span", { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_SECONDARY } }, t('windowGovernanceOverridesTitle')),
          h(
            "div",
            { style: fieldStyle },
            h("label", { style: labelStyle, htmlFor: "weave-window-fallback" }, t('windowFallbackLabel')),
            h("input", {
              id: 'weave-window-fallback',
              type: "text",
              inputMode: "numeric",
              placeholder: t('windowFallbackPlaceholder'),
              "aria-describedby": "weave-window-fallback-hint",
              style: inputStyle,
              value: form.windowFallback,
              disabled: Boolean(saving),
              onChange: (event) => updateField("windowFallback", event.target.value)
            }),
            h("p", { id: 'weave-window-fallback-hint', style: mutedStyle }, t('windowFallbackHint'))
          ),
          h(
            "div",
            { style: fieldStyle },
            h("label", { style: labelStyle, htmlFor: "weave-window-provider-map" }, t('windowProviderMapLabel')),
            h("textarea", {
              id: 'weave-window-provider-map',
              rows: 3,
              placeholder: t('windowProviderMapPlaceholder'),
              "aria-describedby": "weave-window-provider-map-hint",
              style: { ...inputStyle, minHeight: 62, resize: "vertical", fontFamily: "inherit" },
              value: form.windowProviderMap,
              disabled: Boolean(saving),
              onChange: (event) => updateField("windowProviderMap", event.target.value)
            }),
            h("p", { id: 'weave-window-provider-map-hint', style: mutedStyle }, t('windowProviderMapHint'))
          ),
          renderBudgetAlert(t, budgetAlert),
          h(
            "div",
            { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
            h("button", {
              id: 'weave-window-clear-overrides',
              type: "button",
              style: disabledStyle(buttonStyle, Boolean(saving)),
              disabled: Boolean(saving),
              onClick: () => onClearWindowOverrides && onClearWindowOverrides()
            }, t('windowClearOverrides')),
            settingsSessionId && onResetWindowLock ? h("button", {
              id: 'weave-window-reset-lock',
              type: "button",
              "data-action": "reset-window",
              style: disabledStyle(buttonStyle, Boolean(saving)),
              disabled: Boolean(saving),
              onClick: () => onResetWindowLock()
            }, t('windowResetLock')) : null
          )
        )
      );
    }
    function renderExperiencePresetsSection({ t, form, presets, saving, onApplyPreset, inheritedPolicyConfig, windowStatus }) {
      if (!Array.isArray(presets) || presets.length === 0) return null;
      const activeId = detectActivePresetId(form, presets, inheritedPolicyConfig, windowStatus);
      const baseline = presets.find((p) => p?.id === "balanced") ?? presets[0];
      const activeLabel = activeId === "custom" ? t('presetCustomLabel') : t('preset_'.concat(activeId, "_label"));
      const activePresetObj = presets.find((p) => p?.id === activeId) ?? null;
      const differences = computePresetDifferences(form, baseline, inheritedPolicyConfig, windowStatus);
      const diffItems = differences.filter(({ key }) => key !== "sessionMemoryEnabled" || !Object.hasOwn(baseline.values, "sessionMemoryMode")).map(({ key, value, override }) => ({ key, label: formatPresetDiffChip(t, key, value, override) }));
      return h(
        "div",
        {
          "data-settings-presets": "true",
          "data-preset-active": activeId,
          style: {
            display: "flex",
            flexDirection: "column",
            gap: 8,
            padding: "10px 12px",
            borderRadius: 6,
            borderWidth: 1,
            borderStyle: "solid",
            borderColor: TOKEN_BORDER_1,
            background: TOKEN_SURFACE_2
          }
        },
        h(
          "div",
          { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" } },
          h("span", { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('presetsHeading')),
          h(
            "span",
            {
              "data-preset-badge": activeId,
              style: pillStyle(TOKEN_TEXT_PRIMARY, { display: "inline-flex", alignItems: "center", gap: 5 })
            },
            h("span", { "aria-hidden": "true", style: statusDotStyle(activeId === "custom" ? TOKEN_STATE_WARNING : TOKEN_ACCENT) }),
            formatTemplate(t('presetActiveLabel'), { name: activeLabel })
          )
        ),
        h("p", { style: mutedStyle }, t('presetsHint')),
        h(
          "div",
          { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 6 } },
          presets.map((preset) => {
            const isSelected = activeId === preset.id;
            return h(
              "button",
              {
                key: preset.id,
                type: "button",
                "data-preset-id": preset.id,
                "aria-pressed": String(isSelected),
                disabled: Boolean(saving),
                style: {
                  ...isSelected ? primaryStyle : buttonStyle,
                  textAlign: "left",
                  display: "flex",
                  flexDirection: "column",
                  gap: 3,
                  padding: "7px 9px"
                },
                onClick: () => onApplyPreset(preset)
              },
              h("span", { style: { fontWeight: 600, fontSize: 12 } }, t('preset_'.concat(preset.id, "_label"))),
              h("span", { style: { fontSize: 11, lineHeight: 1.3, opacity: isSelected ? 0.95 : 0.82 } }, t('preset_'.concat(preset.id, "_desc")))
            );
          })
        ),
        h(
          "div",
          { "data-preset-diff": "true", style: { display: "flex", flexDirection: "column", gap: 4 } },
          h("span", { style: { fontSize: 11, fontWeight: 600, color: TOKEN_TEXT_SECONDARY } }, t('presetDiffTitle')),
          diffItems.length === 0 ? h("p", { style: mutedStyle }, t('presetDiffSameAsBalanced')) : h(
            "div",
            { style: { display: "flex", gap: 6, flexWrap: "wrap", fontVariantNumeric: "tabular-nums" } },
            diffItems.map(
              (item) => h("span", { key: item.key, "data-preset-diff-key": item.key, style: pillStyle(TOKEN_TEXT_PRIMARY) }, item.label)
            )
          )
        ),
        activePresetObj?.hasBackgroundCost || form.sessionMemoryMode !== "off" ? h("p", { style: statusNoticeStyle(TOKEN_STATE_WARNING, { margin: 0, fontSize: 11, lineHeight: 1.35 }) }, t('presetFastLongCostNote')) : null,
        h("p", { style: mutedStyle }, t('presetDiffNoModelAuditNote'))
      );
    }
    function renderRuntimeDetails(t, details, onCopy, copyState) {
      if (!details) return null;
      const { state, settings, activity, measured } = details;
      const formatValue = (value, type) => {
        if (value === "configured") return t('runtimeConfigured');
        if (value === "session") return t('runtimeSession');
        if (type === "percent") return String(Math.round(value * 1e4) / 100) + "%";
        if (type === "seconds") return String(value / 1e3);
        return String(value);
      };
      return h(
        "div",
        { "data-weave-details": state },
        state === "invalid" ? h("p", { role: "alert", style: statusNoticeStyle(TOKEN_STATE_WARNING, { margin: 0, fontSize: 12, lineHeight: 1.4 }) }, t('runtimeInvalid')) : null,
        h(
          "details",
          { style: { marginTop: 4 } },
          h("summary", { style: collapsibleSummaryStyle }, t('runtimeDetails')),
          h("p", { style: mutedStyle }, t('runtimeBaseHint')),
          state === "ready" ? h(
            "dl",
            { style: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 5 } },
            runtimeFields.map(([key, label, type]) => {
              const row = settings[key];
              if (!row) return null;
              return [
                h("dt", { key: key + "-label" }, t(label)),
                h(
                  "dd",
                  { key, "data-runtime-setting": key, style: { margin: 0, textAlign: "right" } },
                  row.source === "mixed" ? t('runtimeMixed') : formatValue(row.value, type) + " · " + t('runtimeSource_' + row.source)
                )
              ];
            })
          ) : h("p", { style: mutedStyle }, t('runtimeUnknown')),
          h("strong", null, t('runtimeActivity')),
          activity ? h(
            "div",
            { "data-weave-activity": "true" },
            h("p", null, formatTemplate(t('runtimeCalls'), { ...activity, measured })),
            h("p", null, formatTemplate(t('runtimeCache'), {
              ...activity,
              readTokens: activity.readReports ? activity.readTokens : t('runtimeUnknown'),
              writeTokens: activity.writeReports ? activity.writeTokens : t('runtimeUnknown')
            }))
          ) : h("p", { style: mutedStyle }, t('runtimeUnknown')),
          h("p", { style: mutedStyle }, t('runtimeCountHint')),
          h("button", { type: "button", "data-action": "copy-weave-report", style: compactButtonStyle, onClick: onCopy }, t('runtimeShare')),
          copyState ? h(
            "span",
            { role: "status", "data-report-copy": copyState },
            t(copyState === "copied" ? "runtimeShared" : "runtimeCopyFailed")
          ) : null
        )
      );
    }
    function renderRuntimeInfo(t, info, copyState, onCopy) {
      if (!info) return null;
      const { pluginVersion, installedVersion, engineCount, engineVersions, unknownEngineCount } = info;
      const mismatch = new Set([pluginVersion, installedVersion, ...engineVersions].filter(Boolean)).size > 1;
      const labels = [...engineVersions];
      if (unknownEngineCount || !labels.length) labels.push(t('runtimeUnknown'));
      return h(
        "section",
        { "data-weave-runtime": "host", style: { ...collapsibleGroupStyle, gap: 5, fontSize: 12 } },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 } },
          h("strong", null, t('runtimeTitle')),
          h("button", { type: "button", style: compactButtonStyle, "data-action": "copy-weave-runtime", onClick: onCopy }, t('runtimeCopy'))
        ),
        h("div", null, formatTemplate(t('runtimeVersions'), {
          loaded: pluginVersion ?? t('runtimeUnknown'),
          installed: installedVersion ?? t('runtimeUnknown')
        })),
        h("div", null, engineCount ? formatTemplate(t('runtimeMounted'), { count: engineCount, versions: labels.join(", ") }) : t('runtimeUnmounted')),
        mismatch ? h("div", { "data-version-mismatch": "true", role: "alert", style: statusNoticeStyle(TOKEN_STATE_WARNING, { fontSize: 12, lineHeight: 1.4 }) }, t('runtimeMismatch')) : null,
        h("p", { style: mutedStyle }, t('runtimeHint')),
        copyState ? h(
          "div",
          { "data-runtime-copy": copyState, role: "status", style: mutedStyle },
          t(copyState === "copied" ? "runtimeCopied" : "runtimeCopyFailed")
        ) : null
      );
    }
    function renderSettingsGroup(group, label, ...controls) {
      return h(
        "details",
        { id: 'weave-'.concat(group, "-group"), "data-settings-group": group, style: collapsibleGroupStyle },
        h("summary", { style: collapsibleSummaryStyle }, label),
        h("div", { style: collapsibleBodyStyle }, ...controls)
      );
    }
    function renderPolicyControls({ t, form, saving, loadFailed, updateField, onClearPolicyOverride }, group) {
      return POLICY_SELECT_SPECS.filter((spec) => spec.group === group).map((spec) => {
        const isBool = spec.kind === "boolean";
        const options = isBool ? [{ value: "true", label: t(spec.onKey) }, { value: "false", label: t(spec.offKey) }] : spec.values.map((val) => ({ value: val, label: t(spec.optionKeys[val]) }));
        const actionButton = spec.clearButtonId ? h(
          "div",
          { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
          h("button", {
            id: spec.clearButtonId,
            type: "button",
            style: disabledStyle(buttonStyle, saving || loadFailed),
            disabled: saving || loadFailed,
            onClick: () => onClearPolicyOverride && onClearPolicyOverride(spec.key)
          }, t(spec.clearLabelKey))
        ) : null;
        return renderSelectControl({
          id: spec.id,
          label: t(spec.labelKey),
          value: isBool ? form[spec.key] ? "true" : "false" : form[spec.key],
          options,
          describedBy: spec.useHintId ? "".concat(spec.id, "-hint") : void 0,
          hint: t(spec.hintKey),
          hintId: spec.useHintId ? "".concat(spec.id, "-hint") : void 0,
          actionButton,
          onChange: (event) => updateField(spec.key, isBool ? event.target.value !== "false" : event.target.value)
        });
      });
    }
    function renderPreheatIdleGroup(props) {
      const { t, form, updateField } = props;
      return renderSettingsGroup(
        "preheat-idle",
        t('preheatGroupSummary'),
        h(
          "div",
          { style: row2Style },
          renderSelectControl({
            id: 'weave-session-memory-mode',
            label: t('sessionMemoryMode'),
            value: form.sessionMemoryMode,
            options: [
              { value: "off", label: t('sessionMemoryModeOff') },
              { value: "jit", label: t('sessionMemoryModeJit') },
              { value: "continuous", label: t('sessionMemoryModeContinuous') }
            ],
            describedBy: "weave-session-memory-hint",
            hint: t('sessionMemoryHint'),
            hintId: "weave-session-memory-hint",
            onChange: (event) => updateField("sessionMemoryMode", event.target.value)
          }),
          renderNumberControl({
            id: 'weave-session-memory-max-calls',
            label: t('sessionMemoryMaxCalls'),
            min: 1,
            max: 100,
            step: 1,
            value: form.sessionMemoryMaxCalls,
            describedBy: "weave-session-memory-max-calls-hint",
            hint: t('sessionMemoryMaxCallsHint'),
            hintId: "weave-session-memory-max-calls-hint",
            wrapperOpacity: form.sessionMemoryMode === "off" ? 0.65 : void 0,
            onChange: (event) => updateField("sessionMemoryMaxCalls", event.target.value)
          })
        ),
        renderIdleCompactionSection({ t, form, updateField }),
        ...renderPolicyControls(props, "preheat-idle")
      );
    }
    function renderSummaryPolicyGroup(props, maxOptions) {
      const { t, form, updateField } = props;
      const reasoningOptions = REASONING_OPTIONS.map((value) => ({
        value,
        label: t('summaryReasoning'.concat(value[0].toUpperCase()).concat(value.slice(1)))
      }));
      const cjkWeightOptions = CJK_WEIGHT_PRESETS.map(([value, key]) => ({ value, label: t(key) }));
      if (!CJK_WEIGHT_PRESETS.some(([val]) => val === form.summaryCjkTokensPerChar)) {
        cjkWeightOptions.push({
          value: form.summaryCjkTokensPerChar,
          label: formatTemplate(t('summaryCjkWeightCustom'), { weight: form.summaryCjkTokensPerChar })
        });
      }
      return renderSettingsGroup(
        "advanced-summary-policy",
        t('advancedSummaryPolicySummary'),
        h(
          "div",
          { style: row2Style },
          renderSelectControl({
            id: 'weave-summary-max-tokens',
            label: t('maxTokens'),
            value: form.maxTokens,
            options: maxOptions,
            onChange: (event) => updateField("maxTokens", event.target.value)
          }),
          renderNumberControl({
            id: 'weave-summary-retry-count',
            label: t('retryCount'),
            min: 0,
            max: 4,
            step: 1,
            value: form.retryCount,
            hint: t('retryHint').replace("{count}", String(form.retryCount)).replace("{total}", String(Number(form.retryCount) + 1)),
            onChange: (event) => updateField("retryCount", event.target.value)
          })
        ),
        h(
          "div",
          { style: row2Style },
          renderNumberControl({
            id: 'weave-summary-retry-delay',
            label: t('retryDelay'),
            min: 0,
            max: 30,
            step: 1e-3,
            value: form.retryDelay,
            hint: t('retryDelayHint'),
            onChange: (event) => updateField("retryDelay", event.target.value)
          }),
          renderNumberControl({
            id: 'weave-summary-timeout',
            label: t('summaryTimeout'),
            min: 5,
            max: 3600,
            step: 1e-3,
            value: form.summaryTimeout,
            hint: t('timeoutHint'),
            onChange: (event) => updateField("summaryTimeout", event.target.value)
          })
        ),
        h(
          "div",
          { style: row2Style },
          renderNumberControl({
            id: 'weave-summary-concurrency',
            label: t('summaryConcurrency'),
            min: 1,
            max: 6,
            step: 1,
            value: form.summaryConcurrency,
            hint: t('summaryConcurrencyHint'),
            onChange: (event) => updateField("summaryConcurrency", event.target.value)
          }),
          renderSelectControl({
            id: 'weave-summary-reasoning-effort',
            label: t('summaryReasoningEffort'),
            value: form.summaryReasoningEffort,
            options: reasoningOptions,
            hint: t('summaryReasoningHint'),
            onChange: (event) => updateField("summaryReasoningEffort", event.target.value)
          })
        ),
        renderSelectControl({
          id: 'weave-summary-cjk-tokens-per-char',
          label: t('summaryCjkTokensPerChar'),
          value: form.summaryCjkTokensPerChar,
          options: cjkWeightOptions,
          hint: t('summaryCjkTokensPerCharHint'),
          onChange: (event) => updateField("summaryCjkTokensPerChar", event.target.value)
        }),
        ...renderPolicyControls(props),
        h(
          "div",
          { style: fieldStyle },
          h("label", { style: labelStyle, htmlFor: "weave-reinject-exclude-globs" }, t('postCompactReinjectExcludeGlobs')),
          h("textarea", {
            id: 'weave-reinject-exclude-globs',
            rows: 2,
            placeholder: t('postCompactReinjectExcludeGlobsPlaceholder'),
            "aria-describedby": "weave-reinject-exclude-globs-hint",
            style: { ...inputStyle, minHeight: 54, resize: "vertical", fontFamily: "inherit" },
            value: form.postCompactReinjectExcludeGlobs,
            onChange: (event) => updateField("postCompactReinjectExcludeGlobs", event.target.value)
          }),
          h("p", { id: 'weave-reinject-exclude-globs-hint', style: mutedStyle }, t('postCompactReinjectExcludeGlobsHint'))
        ),
        h(
          "div",
          { style: fieldStyle },
          h("label", { style: labelStyle, htmlFor: "weave-reinject-workspace-overrides" }, t('postCompactReinjectWorkspaceOverrides')),
          h("textarea", {
            id: 'weave-reinject-workspace-overrides',
            rows: 2,
            placeholder: t('postCompactReinjectWorkspaceOverridesPlaceholder'),
            "aria-describedby": "weave-reinject-workspace-overrides-hint",
            style: { ...inputStyle, minHeight: 54, resize: "vertical", fontFamily: "inherit" },
            value: form.postCompactReinjectWorkspaceOverrides,
            onChange: (event) => updateField("postCompactReinjectWorkspaceOverrides", event.target.value)
          }),
          h("p", { id: 'weave-reinject-workspace-overrides-hint', style: mutedStyle }, t('postCompactReinjectWorkspaceOverridesHint'))
        ),
        renderCheckboxControl({
          id: 'weave-context-collapse-enabled',
          heading: t('contextCollapseEnabled'),
          toggleLabel: t('contextCollapseEnabledToggle'),
          checked: form.contextCollapseEnabled,
          hint: t('contextCollapseHint'),
          hintId: "weave-context-collapse-hint",
          minHeight: 26,
          onChange: (next) => updateField("contextCollapseEnabled", next)
        }),
        renderModelPoliciesEditor({
          h,
          t,
          rows: form.modelPoliciesRows,
          inheritedCount: Array.isArray(props.inheritedPolicyConfig?.modelPolicies) ? props.inheritedPolicyConfig.modelPolicies.length : 0,
          touched: Boolean(props.touched?.modelPoliciesRows),
          isOverride: Boolean(props.hasSavedModelPoliciesOverride || props.touched?.modelPoliciesRows),
          disabled: Boolean(props.saving || props.loadFailed),
          onChangeRows: props.onChangeModelPolicies,
          onResetInherited: props.onResetModelPolicies
        })
      );
    }
    function renderWindowGroup(props) {
      return renderSettingsGroup(
        "window-governance",
        props.t('windowGroupSummary'),
        renderWindowGovernanceSection({ ...props, saving: props.saving || props.loadFailed })
      );
    }
    function renderArchiveGroup(props) {
      return renderSettingsGroup(
        "archive-storage",
        props.t('archiveStorageSummary'),
        renderArchiveStoragePanel(props)
      );
    }
    var overrideGroups = /* @__PURE__ */ Object.create(null);
    for (const spec of ADVANCED_OVERRIDE_SPECS) (overrideGroups[spec.group] ??= []).push(spec);
    function renderAdvancedReference(t) {
      return h(
        "details",
        { id: 'weave-advanced-overrides-reference' },
        h("summary", { style: collapsibleSummaryStyle }, t('advancedOverridesReference')),
        h(
          "div",
          { style: { ...collapsibleBodyStyle, overflowWrap: "anywhere" } },
          h("p", { style: mutedStyle }, t('advancedOverridesRetention')),
          ...Object.entries(overrideGroups).map(([group, specs]) => h(
            "div",
            { key: group },
            h("strong", { style: labelStyle }, t('advancedGroup_' + group)),
            h(
              "dl",
              { style: { margin: 0, fontSize: 12 } },
              ...specs.map((spec) => h(
                "div",
                { key: spec.key, style: { ...row2Style, padding: "3px 0" } },
                h("dt", { style: { color: TOKEN_TEXT_PRIMARY } }, h("code", null, spec.key)),
                h(
                  "dd",
                  { style: mutedStyle },
                  describeOverrideType(spec),
                  " · ",
                  t('advancedOverridesDefault'),
                  " ",
                  h("code", null, JSON.stringify(spec.defaultValue))
                )
              ))
            )
          ))
        )
      );
    }
    function renderAdvancedOverridesGroup({ t, form, saving, loadFailed, updateField, onClearAdvancedOverrides }) {
      const error = advancedOverridesError(form.advancedOverridesText, t);
      const disabled = saving || loadFailed;
      return renderSettingsGroup(
        "advanced-overrides",
        t('advancedOverridesSummary'),
        h("p", { id: 'weave-advanced-overrides-hint', style: mutedStyle }, t('advancedOverridesHint')),
        h("textarea", {
          id: 'weave-advanced-overrides-json',
          value: form.advancedOverridesText,
          "aria-label": t('advancedOverridesSummary'),
          "aria-describedby": "weave-advanced-overrides-hint" + (error ? " weave-advanced-overrides-error" : ""),
          "aria-invalid": Boolean(error),
          rows: 7,
          spellCheck: false,
          disabled,
          style: { ...inputStyle, fontFamily: "ui-monospace, Consolas, monospace", resize: "vertical" },
          onChange: (event) => updateField("advancedOverridesText", event.target.value)
        }),
        error ? h("p", {
          id: 'weave-advanced-overrides-error',
          role: "alert",
          style: statusNoticeStyle(TOKEN_STATE_ERROR, { ...mutedStyle, color: TOKEN_TEXT_PRIMARY, overflowWrap: "anywhere" })
        }, error) : null,
        h("div", null, h("button", {
          type: "button",
          id: 'weave-advanced-overrides-clear',
          disabled,
          style: disabledStyle(compactButtonStyle, disabled),
          onClick: onClearAdvancedOverrides
        }, t('advancedOverridesClear'))),
        renderAdvancedReference(t)
      );
    }
    function buildReductionHint(t, percent, form, inheritedPolicyConfig, ws) {
      const lines = [formatTemplate(t('reductionHint'), { pct: percent }), t('reductionDefaults')];
      if (form.minimumReductionRatio != null || inheritedPolicyConfig?.minimumReductionRatio != null) {
        lines.push(t('reductionOverride'));
      } else if (percent === DEFAULT_LARGE_WINDOW_REDUCTION_RATIO * 100 && (ws?.largeWindowSoftCapApplied || (ws?.safetyWindow ?? ws?.window ?? 0) >= LARGE_WINDOW_THRESHOLD_TOKENS)) {
        lines.push(t('reductionAutomatic'));
      }
      return lines.join(" ");
    }
    function renderSettingsWarnings(t, engineActive, biliConflict) {
      return [
        engineActive === false ? h(
          "div",
          {
            key: "engine-inactive",
            role: "alert",
            "data-settings-engine-inactive": "true",
            style: statusNoticeStyle(TOKEN_STATE_WARNING, {
              borderRadius: 8,
              padding: "8px 10px",
              display: "flex",
              flexDirection: "column",
              gap: 4,
              fontSize: 12,
              lineHeight: 1.4
            })
          },
          h("div", { style: { fontWeight: 700, color: TOKEN_TEXT_PRIMARY } }, t('engineInactiveTitle')),
          h("div", { style: { color: TOKEN_TEXT_PRIMARY } }, t('engineInactiveBody'))
        ) : null,
        biliConflict?.detected ? h(
          "div",
          {
            key: "bili-conflict",
            role: "alert",
            "data-settings-bili-conflict": biliConflict.kind,
            style: statusNoticeStyle(biliConflict.activePlugin ? TOKEN_STATE_ERROR : TOKEN_STATE_WARNING, {
              borderRadius: 8,
              padding: "8px 10px",
              display: "flex",
              flexDirection: "column",
              gap: 4,
              fontSize: 12,
              lineHeight: 1.4
            })
          },
          h(
            "div",
            { style: { fontWeight: 700, color: TOKEN_TEXT_PRIMARY } },
            t(biliConflictTitleKey(biliConflict.kind))
          ),
          h("div", { style: { color: TOKEN_TEXT_PRIMARY } }, t('biliConflictStep1')),
          h("div", { style: { color: TOKEN_TEXT_PRIMARY } }, t('biliConflictStep2')),
          h("div", { style: { color: TOKEN_TEXT_PRIMARY, fontWeight: 600 } }, t('biliConflictStep3'))
        ) : null
      ];
    }
    function renderSettingsSectionBody(props) {
      const {
        t,
        loading,
        loadFailed,
        saving,
        form,
        presets,
        catalog,
        catalogError,
        status,
        biliConflict,
        engineActive,
        runtimeInfo,
        runtimeDetails,
        reportCopyState,
        onCopyReport,
        runtimeCopyState,
        onCopyRuntime,
        onProviderChange,
        onApplyPreset,
        updateField,
        windowStatus,
        inheritedPolicyConfig,
        onSubmit,
        onReload
      } = props;
      if (loading) {
        return h("section", { style: { maxWidth: 640, padding: "12px 16px" } }, h("p", { style: mutedStyle }, t('loading')));
      }
      const { providerOptions, modelOptions, maxOptions } = buildCatalogSelectOptions(
        catalog,
        form.provider,
        form.model,
        form.maxTokens,
        t
      );
      const percent = resolveReductionPercent(form, inheritedPolicyConfig, windowStatus);
      return h(
        "section",
        { style: { maxWidth: 640, width: "100%", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: 10, padding: "12px 16px" } },
        h(
          "header",
          { style: { display: "flex", flexDirection: "column", gap: 2 } },
          h("h2", { style: { fontSize: 16, fontWeight: 600, margin: 0, color: TOKEN_TEXT_PRIMARY } }, t('title')),
          h("p", { style: mutedStyle }, t('intro'))
        ),
        renderRuntimeInfo(t, runtimeInfo, runtimeCopyState, onCopyRuntime),
        renderRuntimeDetails(t, runtimeDetails, onCopyReport, reportCopyState),
        renderExperiencePresetsSection({ t, form, presets, saving, onApplyPreset, inheritedPolicyConfig, windowStatus }),
        ...renderSettingsWarnings(t, engineActive, biliConflict),
        h(
          "div",
          {
            "data-settings-summary-route": "true",
            style: {
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: "10px 12px",
              borderRadius: 6,
              border: "1px solid ".concat(TOKEN_BORDER_1),
              background: TOKEN_SURFACE_2
            }
          },
          h("span", { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('summaryModelSectionHeading')),
          h(
            "div",
            { style: row2Style },
            renderSelectControl({
              id: 'weave-summary-provider',
              label: t('provider'),
              value: form.provider,
              options: providerOptions,
              onChange: onProviderChange
            }),
            renderSelectControl({
              id: 'weave-summary-model',
              label: t('model'),
              value: form.model,
              options: modelOptions,
              emptyOption: form.provider === "" ? t('followSession') : t('noModels'),
              disabled: form.provider === "" || modelOptions.length === 0,
              onChange: (event) => updateField("model", event.target.value)
            })
          ),
          form.provider === "" ? h("div", {
            id: 'weave-lightweight-model-tip',
            style: {
              padding: "8px 10px",
              borderRadius: "6px",
              background: TOKEN_SURFACE_2,
              border: "1px solid ".concat(TOKEN_BORDER_1),
              color: TOKEN_TEXT_SECONDARY,
              fontSize: 12,
              lineHeight: 1.45
            }
          }, t('lightweightSummaryModelTip')) : null
        ),
        h(
          "div",
          {
            "data-settings-global-triggers": "true",
            style: {
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: "10px 12px",
              borderRadius: 6,
              border: "1px solid ".concat(TOKEN_BORDER_1)
            }
          },
          h("span", { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('triggerSectionHeading')),
          h(
            "div",
            { style: row2Style },
            renderRangeControl({
              id: 'weave-summary-threshold',
              label: t('trigger'),
              min: 50,
              max: 95,
              value: form.thresholdRatio,
              hint: t('triggerHint').replace("{pct}", String(form.thresholdRatio)),
              onChange: (value) => updateField("thresholdRatio", value)
            }),
            renderRangeControl({
              id: 'weave-minimum-reduction',
              label: t('minimumReduction'),
              min: 5,
              max: 90,
              value: percent,
              hint: buildReductionHint(t, percent, form, inheritedPolicyConfig, windowStatus),
              onChange: (value) => updateField("minimumReductionRatio", value)
            })
          )
        ),
        renderSoftCapStatus(t, windowStatus),
        renderWindowGroup(props),
        renderPreheatIdleGroup(props),
        renderSummaryPolicyGroup(props, maxOptions),
        renderArchiveGroup(props),
        renderAdvancedOverridesGroup(props),
        catalogError === null ? null : h("p", { role: "alert", style: statusNoticeStyle(TOKEN_STATE_ERROR, { margin: 0, fontSize: 11, lineHeight: 1.35 }) }, "".concat(t('catalogError'), ": ").concat(catalogError)),
        h(
          "div",
          { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } },
          h(
            "button",
            { type: "button", style: primaryStyle, disabled: saving || loadFailed, onClick: () => onSubmit(false) },
            saving ? t('saving') : t('save')
          ),
          h(
            "button",
            { type: "button", style: buttonStyle, disabled: saving || loadFailed, onClick: () => onSubmit(true) },
            t('clear')
          ),
          catalogError === null && !loadFailed ? null : h(
            "button",
            { type: "button", style: buttonStyle, disabled: saving, onClick: onReload },
            t(loadFailed ? "reloadSettings" : "reloadModels")
          )
        ),
        status === null ? null : h(
          "p",
          {
            role: "status",
            style: { ...mutedStyle, display: "flex", alignItems: "center", gap: 6, color: TOKEN_TEXT_PRIMARY }
          },
          h("span", { "aria-hidden": "true", style: statusDotStyle(status.kind === "error" ? TOKEN_STATE_ERROR : TOKEN_STATE_SUCCESS) }),
          h("span", null, status.text)
        ),
        h("p", { style: mutedStyle }, t('applyHint'))
      );
    }

    // lib/client/progress-card.js
    function isPageHidden() {
      const doc = globalThis.document;
      if (!doc) return false;
      return doc.visibilityState === "hidden" || doc.hidden === true;
    }
    function startStatusPolling(sessionId, actionBusy, setStatus, setSkipOnceNotice) {
      if (sessionId === "") return void 0;
      let alive = true;
      let timer = null;
      let inFlight = false;
      let lastActive = false;
      const clearTimer = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const schedule = (delayMs) => {
        clearTimer();
        if (!alive || isPageHidden()) return;
        timer = setTimeout(() => {
          timer = null;
          void tick();
        }, delayMs);
      };
      const tick = async () => {
        if (!alive || inFlight || isPageHidden()) return;
        inFlight = true;
        try {
          const value = await rpc("status", { sessionId });
          if (!alive) return;
          if (value) {
            const next = normalizeStatus(value);
            lastActive = next.active;
            if (next.skipOnceArmed === false && typeof setSkipOnceNotice === "function") {
              setSkipOnceNotice((prev) => prev ? "" : prev);
            }
            setStatus((previous) => statusChanged(previous, next) ? next : previous);
          }
        } catch {
        } finally {
          inFlight = false;
          if (alive) {
            const busyActive = actionBusy !== null && actionBusy !== "discarding";
            schedule(lastActive || busyActive ? ACTIVE_POLL_MS : IDLE_POLL_MS);
          }
        }
      };
      const onVisibilityChange = () => {
        if (!alive) return;
        clearTimer();
        if (!isPageHidden()) void tick();
      };
      const doc = globalThis.document;
      if (doc && typeof doc.addEventListener === "function") {
        doc.addEventListener("visibilitychange", onVisibilityChange);
      }
      void tick();
      return () => {
        alive = false;
        clearTimer();
        if (doc && typeof doc.removeEventListener === "function") {
          doc.removeEventListener("visibilitychange", onVisibilityChange);
        }
      };
    }
    function createCompactionProgressCard(boundT) {
      return function CompactionProgressCard(props) {
        const sessionId = typeof props?.sessionId === "string" && props.sessionId ? props.sessionId : typeof props?.session?.id === "string" && props.session.id ? props.session.id : "";
        const [status, setStatus] = import_react.default.useState(EMPTY_STATUS);
        const [confirmAction, setConfirmAction] = import_react.default.useState(null);
        const [actionBusy, setActionBusy] = import_react.default.useState(null);
        const [cancelBusy, setCancelBusy] = import_react.default.useState(false);
        const [copiedPath, setCopiedPath] = import_react.default.useState("");
        const [copiedDiagnostic, setCopiedDiagnostic] = import_react.default.useState(false);
        const [actionError, setActionError] = import_react.default.useState(null);
        const [migrationReceipt, setMigrationReceipt] = import_react.default.useState(null);
        const [restoreResult, setRestoreResult] = import_react.default.useState(null);
        const [selectedBackupId, setSelectedBackupId] = import_react.default.useState(null);
        const [dismissedKey, setDismissedKey] = import_react.default.useState("");
        const [dismissedBackupKey, setDismissedBackupKey] = import_react.default.useState(() => readDismissedBackupKey(sessionId));
        const [biliCompatDismissed, setBiliCompatDismissed] = import_react.default.useState(() => readDismissedBiliSession(sessionId));
        const [biliModalDismissedKey, setBiliModalDismissedKey] = import_react.default.useState("");
        const [archiveWarnDismissedKey, setArchiveWarnDismissedKey] = import_react.default.useState(() => readDismissedArchiveWarnKey());
        const [skipOnceNotice, setSkipOnceNotice] = import_react.default.useState("");
        const [slowNudgeDismissed, setSlowNudgeDismissed] = import_react.default.useState(false);
        const [pollNonce, setPollNonce] = import_react.default.useState(0);
        const [actionContext] = import_react.default.useState({ sessionId, epoch: 0 });
        if (actionContext.sessionId !== sessionId) {
          actionContext.sessionId = sessionId;
          actionContext.epoch += 1;
        }
        import_react.default.useEffect(() => {
          setStatus(EMPTY_STATUS);
          setConfirmAction(null);
          setActionBusy(null);
          setCancelBusy(false);
          setCopiedPath("");
          setCopiedDiagnostic(false);
          setActionError(null);
          setMigrationReceipt(null);
          setRestoreResult(null);
          setSelectedBackupId(null);
          setDismissedKey("");
          setDismissedBackupKey(readDismissedBackupKey(sessionId));
          setBiliCompatDismissed(readDismissedBiliSession(sessionId));
          setBiliModalDismissedKey("");
          setArchiveWarnDismissedKey(readDismissedArchiveWarnKey());
          setSkipOnceNotice("");
          setSlowNudgeDismissed(false);
          return () => {
            actionContext.epoch += 1;
          };
        }, [sessionId]);
        import_react.default.useEffect(() => {
          if (!copiedPath) return void 0;
          const timer = setTimeout(() => setCopiedPath(""), 1800);
          return () => clearTimeout(timer);
        }, [copiedPath]);
        import_react.default.useEffect(() => {
          if (!copiedDiagnostic) return void 0;
          const timer = setTimeout(() => setCopiedDiagnostic(false), 1800);
          return () => clearTimeout(timer);
        }, [copiedDiagnostic]);
        import_react.default.useEffect(
          () => startStatusPolling(sessionId, actionBusy, setStatus, setSkipOnceNotice),
          [sessionId, actionBusy, pollNonce]
        );
        const tr = typeof props?.t === "function" ? props.t : boundT;
        const view = deriveProgressCardView({
          status,
          actionBusy,
          actionError,
          dismissedKey,
          dismissedBackupKey,
          biliCompatDismissed,
          biliModalDismissedKey,
          archiveWarnDismissedKey,
          slowNudgeDismissed,
          migrationReceipt,
          restoreResult,
          selectedBackupId
        });
        if (!view.isActive && !view.showBreakerRow && !view.showResumeRow && !view.showBiliRow && !view.showTerminalRow && !view.showEngineInactiveRow && !view.hasSettledTelemetry && !view.showBackupRow && !view.showBiliConflict && !view.showArchiveWarning && !view.showSessionMemoryRow && !view.showSlowNudgeRow && !status.skipOnceArmed && !skipOnceNotice) {
          if (!isDshGoIslandContext()) return null;
          return h("div", {
            role: "status",
            "aria-live": "polite",
            "data-weave-island-idle": "true",
            style: {
              width: "calc(100% - 2 * var(--dsh-composer-side-clearance, 16px))",
              maxWidth: "var(--dsh-composer-card-max-width, 760px)",
              margin: "0 auto",
              alignSelf: "center",
              boxSizing: "border-box",
              padding: "6px 10px",
              borderRadius: 8,
              border: "1px solid ".concat(TOKEN_BORDER_1),
              background: TOKEN_SURFACE_1,
              color: TOKEN_TEXT_SECONDARY,
              fontSize: 12,
              lineHeight: 1.35
            }
          }, tr('dshGoIslandIdle'));
        }
        const telemetryItems = status.active ? buildTelemetryItems(tr, status) : [];
        const settledTelemetryItems = !view.isActive && view.hasSettledTelemetry ? buildSettledTelemetryItems(tr, status) : [];
        const handlers = createDockHandlers({
          sessionId,
          actionContext,
          actionBusy,
          cancelBusy,
          tr,
          view,
          status,
          setActionBusy,
          setCancelBusy,
          setActionError,
          setConfirmAction,
          setPollNonce,
          setStatus,
          setMigrationReceipt,
          setRestoreResult,
          setSelectedBackupId,
          setDismissedKey,
          setDismissedBackupKey,
          setBiliCompatDismissed,
          setBiliModalDismissedKey,
          setArchiveWarnDismissedKey,
          setSkipOnceNotice,
          setSlowNudgeDismissed,
          setCopiedPath,
          setCopiedDiagnostic
        });
        const sections = buildProgressCardSections({
          tr,
          view,
          status,
          actionError,
          actionBusy,
          skipOnceNotice,
          copiedDiagnostic,
          copiedPath,
          confirmAction,
          cancelBusy,
          migrationReceipt,
          restoreResult,
          telemetryItems,
          settledTelemetryItems,
          handlers
        });
        return h("div", {
          role: "status",
          "aria-live": "polite",
          "data-compaction-progress": view.progressAttr,
          style: {
            width: "calc(100% - 2 * var(--dsh-composer-side-clearance, 16px))",
            maxWidth: "var(--dsh-composer-card-max-width, 760px)",
            margin: "0 auto",
            alignSelf: "center",
            boxSizing: "border-box",
            display: "flex",
            flexDirection: "column",
            gap: 5,
            padding: "6px 10px",
            borderRadius: 8,
            border: "1px solid ".concat(TOKEN_BORDER_1),
            background: TOKEN_SURFACE_1,
            color: TOKEN_TEXT_PRIMARY,
            fontSize: 12,
            lineHeight: 1.35
          }
        }, sections);
      };
    }
    function createDockHandlers({
      sessionId,
      actionContext,
      actionBusy,
      cancelBusy,
      tr,
      view,
      status,
      setActionBusy,
      setCancelBusy,
      setActionError,
      setConfirmAction,
      setPollNonce,
      setStatus,
      setMigrationReceipt,
      setRestoreResult,
      setSelectedBackupId,
      setDismissedKey,
      setDismissedBackupKey,
      setBiliCompatDismissed,
      setBiliModalDismissedKey,
      setArchiveWarnDismissedKey,
      setSkipOnceNotice,
      setSlowNudgeDismissed,
      setCopiedPath,
      setCopiedDiagnostic
    }) {
      async function runDockAction(busyKey, errorKey, task, beforeStart) {
        if (!sessionId || actionBusy !== null) return;
        const epoch = actionContext.epoch;
        const isCurrent = () => actionContext.sessionId === sessionId && actionContext.epoch === epoch;
        setActionBusy(busyKey);
        setConfirmAction(null);
        setActionError(null);
        if (beforeStart) beforeStart();
        try {
          await task(isCurrent);
        } catch (error) {
          if (isCurrent()) setActionError(formatTemplate(tr(errorKey), { error: error?.message ?? String(error) }));
        } finally {
          if (isCurrent()) {
            setActionBusy(null);
            setPollNonce((n) => n + 1);
          }
        }
      }
      async function handleCancelCompaction() {
        if (!sessionId || cancelBusy) return;
        const epoch = actionContext.epoch;
        const isCurrent = () => actionContext.sessionId === sessionId && actionContext.epoch === epoch;
        setCancelBusy(true);
        setActionError(null);
        try {
          await rpc("cancel-compaction", { sessionId });
        } catch (error) {
          if (isCurrent()) setActionError(formatTemplate(tr('cancelFailed'), { error: error?.message ?? String(error) }));
        } finally {
          if (isCurrent()) {
            setCancelBusy(false);
            setPollNonce((n) => n + 1);
          }
        }
      }
      const handleResumeCompaction = () => runDockAction("resuming", "resumeFailed", () => rpc("resume-compaction", {
        sessionId,
        ...view.resumable?.orphanedPending ? { confirmResume: true, pendingId: view.resumable.jobId } : {}
      }));
      const handleConfirmDiscardResume = () => runDockAction("discarding", "discardResumeFailed", () => rpc("discard-resume", { sessionId, confirmDiscard: true }));
      const handleRetryCompaction = () => runDockAction("retrying", "breakerRetryFailed", () => rpc("retry-compaction", { sessionId }));
      const handleSkipOnce = () => runDockAction("skipping-once", "skipOnceFailed", async (isCurrent) => {
        await rpc("skip-once", { sessionId });
        if (!isCurrent()) return;
        setSkipOnceNotice(tr('skipOnceArmedNotice'));
        setStatus((previous) => {
          const next = normalizeStatus({ ...previous, skipOnceArmed: true, canSkipOnce: false });
          return statusChanged(previous, next) ? next : previous;
        });
      });
      const handleBypassBreaker = (bypass) => runDockAction("bypassing", "breakerBypassFailed", async (isCurrent) => {
        const params = bypass ? { sessionId, bypass: true, confirmBypass: true } : { sessionId, bypass: false };
        const updated = await rpc("bypass-breaker", params);
        if (!isCurrent()) return;
        if (updated && typeof updated === "object") {
          setStatus((previous) => {
            const next = normalizeStatus({ ...previous, ...updated, breaker: updated });
            return statusChanged(previous, next) ? next : previous;
          });
        }
      });
      const handleConfirmConvert = () => runDockAction(
        "migrating",
        "biliConvertFailed",
        async (isCurrent) => {
          const result = await rpc("bili-migrate", { sessionId, confirmIrreversible: true });
          if (!isCurrent()) return;
          const backupId = typeof result?.backupId === "string" && result.backupId ? result.backupId : null;
          const backupPath = typeof result?.backupPath === "string" && result.backupPath ? result.backupPath : null;
          if (backupId || backupPath || result?.accepted) {
            setMigrationReceipt({
              backupId,
              backupPath,
              snapshotOnly: result?.snapshotOnly === true,
              completed: result?.completed === true,
              beforeTokens: positiveInt(result?.beforeTokens),
              afterTokens: positiveInt(result?.afterTokens)
            });
          }
        },
        () => {
          setRestoreResult(null);
          setSelectedBackupId(null);
          setDismissedBackupKey("");
          clearDismissedBackupKey(sessionId);
        }
      );
      const handleConfirmRestore = (backupId) => {
        if (!backupId) return void 0;
        return runDockAction("restoring", "backupRestoreFailed", async (isCurrent) => {
          const result = await rpc("backup-restore", { sessionId, backupId, confirmRestore: true });
          if (!isCurrent()) return;
          setRestoreResult({
            status: typeof result?.status === "string" ? result.status : result?.requiresReopen ? "armed" : "restored",
            requiresReopen: result?.requiresReopen === true || result?.status === "armed",
            backupId: typeof result?.backupId === "string" && result.backupId ? result.backupId : backupId,
            backupPath: typeof result?.backupPath === "string" ? result.backupPath : view.effectiveBackupPath,
            targetPath: typeof result?.targetPath === "string" ? result.targetPath : null
          });
        });
      };
      async function handleCopyPath(path) {
        if (await copyTextToClipboard(path)) setCopiedPath(path);
      }
      async function handleCopyDiagnostic(share) {
        const epoch = actionContext.epoch;
        const text = JSON.stringify(share ? shareableSessionReport(status) : {
          pluginVersion: status.pluginVersion ?? null,
          lastFailureCode: status.lastFailureCode ?? null,
          lastDiagnosticId: status.lastDiagnosticId ?? null,
          lastDiagnosticPath: status.lastDiagnosticPath ?? null
        }, null, 2);
        const ok = await copyTextToClipboard(text);
        if (actionContext.sessionId === sessionId && actionContext.epoch === epoch) {
          setCopiedDiagnostic(ok ? share ? "shared" : "local" : "failed");
        }
      }
      return {
        toggleConfirm: (key) => setConfirmAction((current) => current === key ? null : key),
        onReopenBiliModal: () => setBiliModalDismissedKey(""),
        onDismissBiliModal: setBiliModalDismissedKey,
        onCancel: () => void handleCancelCompaction(),
        onDismissTerminal: () => {
          setActionError(null);
          if (view.terminalKey) setDismissedKey(view.terminalKey);
        },
        onRetry: () => void handleRetryCompaction(),
        onSkipOnce: () => void handleSkipOnce(),
        onBypass: (bypass) => void handleBypassBreaker(bypass),
        onCancelConfirm: () => setConfirmAction(null),
        onCopyDiagnostic: handleCopyDiagnostic,
        onResume: () => void handleResumeCompaction(),
        onConfirmDiscard: () => void handleConfirmDiscardResume(),
        onConfirmConvert: () => void handleConfirmConvert(),
        onDismissBiliCompat: () => {
          setBiliCompatDismissed(true);
          setConfirmAction((current) => current === "convert" ? null : current);
          writeDismissedBiliSession(sessionId);
        },
        onCopyPath: (path) => void handleCopyPath(path),
        onSelectBackup: (event) => {
          setSelectedBackupId(event.target.value);
          setConfirmAction(null);
        },
        onConfirmRestore: (id) => void handleConfirmRestore(id),
        onDismissRestored: () => {
          setRestoreResult(null);
          setMigrationReceipt(null);
        },
        onDismissReceipt: () => {
          setConfirmAction(null);
          setMigrationReceipt(null);
          if (view.backupReceiptKey) {
            setDismissedBackupKey(view.backupReceiptKey);
            writeDismissedBackupKey(sessionId, view.backupReceiptKey);
          }
          if (view.terminalKey) setDismissedKey(view.terminalKey);
        },
        onDismissArchiveWarning: () => {
          setArchiveWarnDismissedKey(view.archiveWarnKey);
          writeDismissedArchiveWarnKey(view.archiveWarnKey);
        },
        onEnableSlowNudgeJit: () => void runDockAction("enabling-jit", "slowNudgeEnableFailed", async (isCurrent) => {
          await rpc("set", { sessionMemoryMode: "jit", slowCompactionNudgeDismissed: true });
          if (isCurrent()) setSlowNudgeDismissed(true);
        }),
        onDismissSlowNudge: () => {
          setSlowNudgeDismissed(true);
          void rpc("set", { slowCompactionNudgeDismissed: true }).catch(() => {
          });
        }
      };
    }

    // lib/client/entry.js
    function useArchiveStorage(t, loadState) {
      const [archiveStorage, setArchiveStorage] = import_react.default.useState(null);
      const [archiveBusy, setArchiveBusy] = import_react.default.useState(null);
      const [archiveFeedback, setArchiveFeedback] = import_react.default.useState(null);
      const [archiveCleanupConfirm, setArchiveCleanupConfirm] = import_react.default.useState(false);
      async function runArchiveAction(busyKey, rpcMethod, rpcParams, failedKey, onResult) {
        if (archiveBusy) return;
        setArchiveBusy(busyKey);
        setArchiveFeedback(null);
        try {
          const res = await rpc(rpcMethod, rpcParams);
          if (!loadState.mounted) return;
          if (res?.storage) setArchiveStorage(normalizeArchiveStorage(res.storage));
          onResult(res);
        } catch (error) {
          if (!loadState.mounted) return;
          setArchiveFeedback({
            kind: "error",
            text: formatTemplate(t(failedKey), { error: error?.message ?? String(error) })
          });
        } finally {
          if (!loadState.mounted) return;
          setArchiveBusy(null);
        }
      }
      const handleCompressLegacy = () => runArchiveAction("compress", "archive-compress-legacy", void 0, "archiveCompressFailed", (res) => {
        const hasFailures = Number(res?.failedCount) > 0;
        const text = formatTemplate(t('archiveCompressDone'), {
          count: nonNegativeInt(res?.compressedCount),
          saved: formatBytes(res?.bytesSaved ?? 0),
          failed: nonNegativeInt(res?.failedCount)
        });
        setArchiveFeedback({
          kind: hasFailures ? "warning" : "success",
          text: hasFailures ? "".concat(t('statusWarningPrefix')).concat(text) : text
        });
      });
      const handleCleanupOrphans = () => runArchiveAction("cleanup", "archive-cleanup-orphans", { confirmDelete: true }, "archiveCleanupFailed", (res) => {
        setArchiveCleanupConfirm(false);
        setArchiveFeedback(
          res?.supported === false ? { kind: "warning", text: "".concat(t('statusWarningPrefix')).concat(t('archiveCleanupUnavailable')) } : {
            kind: "success",
            text: formatTemplate(t('archiveCleanupDone'), {
              count: nonNegativeInt(res?.deletedSessions),
              bytes: formatBytes(res?.freedBytes ?? 0)
            })
          }
        );
      });
      function applyStorage(raw) {
        setArchiveStorage(normalizeArchiveStorage(raw));
        setArchiveCleanupConfirm(false);
      }
      function applyWarningLimit(nextWarnBytes) {
        setArchiveStorage((prev) => prev ? { ...prev, warnBytes: nextWarnBytes, warnExceeded: nextWarnBytes > 0 && prev.totalBytes >= nextWarnBytes } : prev);
      }
      return {
        applyStorage,
        applyWarningLimit,
        controls: {
          archiveStorage,
          archiveBusy,
          archiveFeedback,
          archiveCleanupConfirm,
          setArchiveCleanupConfirm,
          onCompressLegacy: () => void handleCompressLegacy(),
          onCleanupOrphans: () => void handleCleanupOrphans()
        }
      };
    }
    function useRuntimeReport(loadState) {
      const [runtimeInfo, setRuntimeInfo] = import_react.default.useState(null);
      const [runtimeCopyState, setRuntimeCopyState] = import_react.default.useState(null);
      const [runtimeDetails, setRuntimeDetails] = import_react.default.useState(null);
      const [reportCopyState, setReportCopyState] = import_react.default.useState(null);
      function updateReport(result) {
        setReportCopyState(null);
        setRuntimeDetails(normalizeRuntimeDetails(result?.runtimeDetails));
      }
      async function onCopyReport() {
        if (!runtimeDetails) return;
        const seq = loadState.seq;
        const host = runtimeInfo ? {
          ...runtimeInfo,
          pluginVersion: releaseNumber(runtimeInfo.pluginVersion),
          installedVersion: releaseNumber(runtimeInfo.installedVersion),
          engineVersions: runtimeInfo.engineVersions.map(releaseNumber)
        } : null;
        const ok = await copyTextToClipboard(JSON.stringify({ host, ...runtimeDetails }, null, 2));
        if (loadState.mounted && loadState.seq === seq) setReportCopyState(ok ? "copied" : "failed");
      }
      async function onCopyRuntime() {
        if (!runtimeInfo) return;
        const seq = loadState.seq;
        const ok = await copyTextToClipboard(JSON.stringify(runtimeInfo, null, 2));
        if (loadState.mounted && loadState.seq === seq) setRuntimeCopyState(ok ? "copied" : "failed");
      }
      function applyRuntimeInfo(raw) {
        setRuntimeInfo(normalizeRuntimeInfo(raw));
        setRuntimeCopyState(null);
      }
      return {
        applyRuntimeInfo,
        updateReport,
        controls: { runtimeInfo, runtimeDetails, reportCopyState, onCopyReport, runtimeCopyState, onCopyRuntime }
      };
    }
    function useSettingsLoader({ t, loadState, settingsSessionId, report, setStatus, setEngineActive, applyLoadedSettings }) {
      const [loading, setLoading] = import_react.default.useState(true);
      const [loadFailed, setLoadFailed] = import_react.default.useState(false);
      const [catalog, setCatalog] = import_react.default.useState([]);
      const [catalogError, setCatalogError] = import_react.default.useState(null);
      function reload() {
        const reqSeq = loadState.seq += 1;
        try {
          loadState.controller?.abort?.();
        } catch {
        }
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        loadState.controller = controller;
        const sig = controller?.signal;
        setLoading(true);
        setStatus(null);
        report.applyRuntimeInfo(null);
        report.updateReport(null);
        setEngineActive(null);
        setLoadFailed(false);
        setCatalogError(null);
        Promise.allSettled([
          rpc("get", settingsSessionId ? { sessionId: settingsSessionId } : void 0, sig),
          rpc("models", void 0, sig)
        ]).then(([configResult, catalogResult]) => {
          if (!loadState.mounted || reqSeq !== loadState.seq) return;
          if (configResult.status === "fulfilled") {
            applyLoadedSettings(configResult.value ?? {});
          } else {
            setLoadFailed(true);
            setStatus({ kind: "error", text: (t('loadError') ?? "Failed to load settings: ") + (configResult.reason?.message ?? configResult.reason) });
          }
          if (catalogResult.status === "fulfilled") {
            const providers = catalogResult.value?.providers;
            setCatalog(Array.isArray(providers) ? providers : []);
          } else {
            setCatalog([]);
            setCatalogError(catalogResult.reason?.message ?? String(catalogResult.reason));
          }
        }).finally(() => {
          if (loadState.mounted && reqSeq === loadState.seq) {
            setLoading(false);
          }
        });
        return () => {
          loadState.mounted = false;
          try {
            loadState.controller?.abort?.();
          } catch {
          }
        };
      }
      import_react.default.useEffect(() => {
        loadState.mounted = true;
        return reload();
      }, []);
      return { loading, loadFailed, catalog, catalogError, reload };
    }
    function useSettingsSection(t, props) {
      const settingsSessionId = typeof props?.sessionId === "string" && props.sessionId.trim() ? props.sessionId.trim() : "";
      const [loadState] = import_react.default.useState({ mounted: true, seq: 0, controller: null });
      const [form, setForm] = import_react.default.useState(INITIAL_SETTINGS_FORM);
      const [presets, setPresets] = import_react.default.useState([]);
      const [touched, setTouched] = import_react.default.useState({});
      const [saving, setSaving] = import_react.default.useState(false);
      const [status, setStatus] = import_react.default.useState(null);
      const [biliConflict, setBiliConflict] = import_react.default.useState(null);
      const [engineActive, setEngineActive] = import_react.default.useState(true);
      const [windowStatus, setWindowStatus] = import_react.default.useState(null);
      const [inheritedWindowConfig, setInheritedWindowConfig] = import_react.default.useState(null);
      const [windowBaseline, setWindowBaseline] = import_react.default.useState({ windowFallback: "", windowProviderMap: {} });
      const [inheritedPolicyConfig, setInheritedPolicyConfig] = import_react.default.useState(null);
      const [hasSavedModelPoliciesOverride, setHasSavedModelPoliciesOverride] = import_react.default.useState(false);
      const archive = useArchiveStorage(t, loadState);
      const report = useRuntimeReport(loadState);
      const updateField = (key, value) => {
        setForm((prev) => ({ ...prev, [key]: value }));
        const touchedKey = key === "advancedOverridesText" ? "advancedOverrides" : key;
        setTouched((prev) => ({ ...prev, [touchedKey]: true }));
      };
      function applyExperiencePreset(preset) {
        if (!preset?.values || typeof preset.values !== "object") return;
        const { formPatch, touchedPatch } = buildPresetPatch(preset);
        setForm((prev) => ({ ...prev, ...formPatch }));
        setTouched((prev) => ({ ...prev, ...touchedPatch }));
        setStatus(null);
      }
      function applySettingsSnapshot(result) {
        report.updateReport(result);
        if (Object.hasOwn(result, "windowStatus")) setWindowStatus(result.windowStatus ?? null);
        if (Object.hasOwn(result, "inheritedWindowConfig")) setInheritedWindowConfig(result.inheritedWindowConfig ?? null);
        if (!Object.hasOwn(result, "inheritedPolicyConfig")) return inheritedPolicyConfig;
        const inherited = result.inheritedPolicyConfig ?? null;
        setInheritedPolicyConfig(inherited);
        return inherited;
      }
      function applyLoadedSettings(result) {
        const inherited = applySettingsSnapshot(result);
        const config = result.config ?? null;
        const decoded = decodeFullLoadedConfig(form, config, inherited, touched);
        setBiliConflict(normalizeBiliConflict(result.biliConflict));
        setEngineActive(result.engineActive);
        report.applyRuntimeInfo(result.runtimeInfo);
        archive.applyStorage(result.archiveStorage);
        setPresets(Array.isArray(result.presets) ? result.presets : []);
        setWindowBaseline(decoded.baseline);
        setHasSavedModelPoliciesOverride(Boolean(decoded.hasSavedModelPoliciesOverride));
        setForm(decoded.form);
        setTouched(decoded.touched);
      }
      const { loading, loadFailed, catalog, catalogError, reload } = useSettingsLoader({
        t,
        loadState,
        settingsSessionId,
        report,
        setStatus,
        setEngineActive,
        applyLoadedSettings
      });
      function onProviderChange(event) {
        const next = event.target.value;
        const entry = catalog.find((item) => item?.provider === next);
        setForm((prev) => ({ ...prev, provider: next, model: entry?.models?.[0]?.id ?? "" }));
      }
      async function saveSettings(params, onSaved) {
        setSaving(true);
        setStatus(null);
        try {
          if (settingsSessionId) params.sessionId = settingsSessionId;
          const result = await rpc("set", params) ?? {};
          if (!loadState.mounted) return;
          const inherited = applySettingsSnapshot(result);
          const message = onSaved(result, inherited);
          setStatus({ kind: "ok", text: t(message) });
        } catch (error) {
          if (!loadState.mounted) return;
          setStatus({ kind: "error", text: (t('error') ?? "Save failed: ") + (error?.message ?? error) });
        } finally {
          if (loadState.mounted) setSaving(false);
        }
      }
      function submit(clear) {
        const problem = validateSettingsForm(form, clear, t, touched, windowStatus, inheritedWindowConfig, windowBaseline);
        if (problem) {
          const errorPrefix = t('statusErrorPrefix');
          setStatus({ kind: "error", text: problem.startsWith(errorPrefix) ? problem : "".concat(errorPrefix).concat(problem) });
          return;
        }
        const params = buildSettingsRpcParams(form, touched, clear);
        return saveSettings(params, (result, inherited) => {
          if (touched.archiveWarnMb) archive.applyWarningLimit(params.archiveWarnBytes);
          if (Object.hasOwn(result, "config")) {
            const sub = decodeServerSubset(result.config, inherited);
            setWindowBaseline(sub.baseline);
            setHasSavedModelPoliciesOverride(Boolean(sub.hasSavedModelPoliciesOverride));
            setForm((prev) => ({ ...prev, ...sub.values, maxTokens: String(result.config?.maxTokens ?? "") }));
            setTouched((prev) => ({ ...prev, ...sub.touched }));
          }
          if (clear) setForm((prev) => ({ ...prev, provider: "", model: "", maxTokens: "" }));
          return clear ? "cleared" : "saved";
        });
      }
      function clearAdvancedOverrides() {
        return saveSettings({ clear: ["advancedOverrides"] }, () => {
          setForm((prev) => ({ ...prev, advancedOverridesText: "" }));
          setTouched((prev) => ({ ...prev, advancedOverrides: false }));
          return "saved";
        });
      }
      function clearPolicyOverride(key) {
        if (key !== "cachePreservePrefix") return;
        return saveSettings({ clear: [key] }, (result, inherited) => {
          const sub = decodeServerSubset(result.config, inherited);
          setForm((prev) => ({ ...prev, [key]: sub.values[key] }));
          setTouched((prev) => ({ ...prev, [key]: false }));
          return "cachePreservePrefixCleared";
        });
      }
      function clearWindowOverrides() {
        const clearedForm = { ...form, windowFallback: "", windowProviderMap: "" };
        const clearedTouched = { ...touched, windowFallback: true, windowProviderMap: true, advancedOverrides: false };
        const clearGuard = evaluateWindowBudgetClient(
          clearedForm,
          clearedTouched,
          windowStatus,
          inheritedWindowConfig,
          windowBaseline
        );
        if (clearGuard && clearGuard.shouldBlock) {
          setStatus({
            kind: "error",
            text: formatTemplate(t('windowBudgetExhaustedError'), {
              budget: clearGuard.effectiveBudget,
              window: clearGuard.window,
              reserved: clearGuard.effectiveReserved
            })
          });
          return;
        }
        return saveSettings({ clear: ["windowProviderMap", "windowFallback"] }, () => {
          setWindowBaseline({ windowFallback: "", windowProviderMap: {} });
          setForm((prev) => ({ ...prev, windowFallback: "", windowProviderMap: "" }));
          setTouched((prev) => ({ ...prev, windowFallback: false, windowProviderMap: false }));
          return "windowOverridesCleared";
        });
      }
      function resetWindowLock() {
        if (!settingsSessionId) return;
        setSaving(true);
        setStatus(null);
        return rpc("reset-window", { sessionId: settingsSessionId }).then((result) => {
          if (!loadState.mounted) return;
          if (result && Object.hasOwn(result, "windowStatus")) setWindowStatus(result.windowStatus ?? null);
          setStatus({ kind: "ok", text: t(result?.cleared ? "windowResetLockDone" : "windowResetLockEmpty") });
        }).catch((error) => {
          if (!loadState.mounted) return;
          setStatus({ kind: "error", text: formatTemplate(t('windowResetLockFailed'), { error: error?.message ?? String(error) }) });
        }).finally(() => {
          if (loadState.mounted) setSaving(false);
        });
      }
      function resetModelPolicies() {
        return saveSettings({ clear: ["modelPolicies"] }, (result, inherited) => {
          setHasSavedModelPoliciesOverride(false);
          setForm((prev) => ({ ...prev, modelPoliciesRows: decodeModelPoliciesRows(inherited?.modelPolicies) }));
          setTouched((prev) => ({ ...prev, modelPoliciesRows: false }));
          return "saved";
        });
      }
      return {
        t,
        loading,
        loadFailed,
        saving,
        form,
        touched,
        presets,
        catalog,
        catalogError,
        status,
        biliConflict,
        engineActive,
        ...report.controls,
        ...archive.controls,
        windowStatus,
        inheritedWindowConfig,
        inheritedPolicyConfig,
        windowBaseline,
        settingsSessionId,
        hasSavedModelPoliciesOverride,
        onClearWindowOverrides: () => void clearWindowOverrides(),
        onResetWindowLock: () => void resetWindowLock(),
        onChangeModelPolicies: (rows) => updateField("modelPoliciesRows", rows),
        onResetModelPolicies: () => void resetModelPolicies(),
        onClearPolicyOverride: (key) => void clearPolicyOverride(key),
        onClearAdvancedOverrides: () => void clearAdvancedOverrides(),
        onProviderChange,
        onApplyPreset: applyExperiencePreset,
        updateField,
        onSubmit: (clear) => void submit(clear),
        onReload: () => void reload()
      };
    }
    function apply(ctx) {
      const fallback = (key) => dictionaries.zh[key] ?? key;
      let t = fallback;
      try {
        if (typeof ctx.locale?.register === "function") {
          ctx.effect?.(() => ctx.locale.register(NS, dictionaries), "compaction-weave: settings locale");
        }
        if (typeof ctx.locale?.bind === "function") t = ctx.locale.bind(NS);
        setClientLocale(t('nav') === "Compaction" ? "en" : "zh");
      } catch (error) {
        console.warn("[dsh-compaction-weave] settings locale unavailable:", error?.message ?? error);
      }
      function Section(props) {
        setClientLocale(t('nav') === "Compaction" ? "en" : "zh");
        return renderSettingsSectionBody(useSettingsSection(t, props));
      }
      function PluginSection(props) {
        const subject = props?.subject;
        const pkg = subject?.pkg;
        const name = typeof pkg === "string" ? pkg : pkg?.name;
        if (subject?.kind !== "bundle" || name !== "dsh-compaction-weave") return null;
        return typeof props?.sessionId === "string" && props.sessionId ? h(Section, { sessionId: props.sessionId }) : h(Section);
      }
      try {
        ctx.slots.inject(
          "settings.section",
          () => ctx.slots.register(
            { name: "settings.section", id: PAGE_ID, order: 5, label: () => t('nav'), locale: NS },
            Section
          )
        );
      } catch (error) {
        console.warn("[dsh-compaction-weave] settings.section unavailable:", error?.message ?? error);
      }
      const CompactionProgressCard = createCompactionProgressCard((key) => {
        setClientLocale(t('nav') === "Compaction" ? "en" : "zh");
        return t(key);
      });
      try {
        ctx.slots.inject(
          "conversation.input.dock",
          () => ctx.slots.register(
            { name: "conversation.input.dock", id: 'compaction-weave-progress', order: 3, locale: NS },
            CompactionProgressCard
          )
        );
      } catch (error) {
        console.warn("[dsh-compaction-weave] composer progress card unavailable:", error?.message ?? error);
      }
      try {
        ctx.slots.inject(
          "plugins.detail.section",
          () => ctx.slots.register(
            { name: "plugins.detail.section", id: PAGE_ID, order: 10, label: () => t('nav'), locale: NS },
            PluginSection
          )
        );
      } catch (error) {
        console.warn("[dsh-compaction-weave] plugins.detail.section unavailable:", error?.message ?? error);
      }
    }
    var inject = ["slots", "locale"];
    var entry_default = { apply, inject };
    return module.exports.default ?? module.exports;
  },
});
