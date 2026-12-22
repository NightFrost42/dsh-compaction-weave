// Shared UI defaults, validated DSH theme tokens and control descriptors.
// Keep form state and event handlers out of the descriptors.
// The browser and server share the bounds and option sets in settings-schema.

import {
  AUDIT_COVERAGE_SCOPES, AUDIT_EXHAUSTION_POLICIES, PRESSURE_BREAKER_ACTIONS, SUMMARY_REASONING_EFFORTS,
} from '../settings-schema.js';

export const NS = 'weaveSummary';
export const RPC_PATH = '/plugins/dsh-compaction-weave/rpc';
export const PAGE_ID = 'compaction-weave-summary';
export const IDLE_PRESETS = ['0', '5', '10', '30', '60', '720', '1440', '10080', '43200'];
// Keep the inherited choice last in the UI while sharing the accepted values.
export const REASONING_OPTIONS = [...SUMMARY_REASONING_EFFORTS.filter(value => value !== 'inherit'), 'inherit'];
export const ISSUE_REPORT_URL = 'https://github.com/NightFrost42/dsh-compaction-weave/issues/new';
export const ACTIVE_POLL_MS = 500;
export const IDLE_POLL_MS = 3000;

// Verified DSH theme CSS tokens (from dsh-config-manager & dsh-client-ui-theme).
export const TOKEN_TEXT_PRIMARY = 'var(--dsw-alias-label-primary, inherit)';
export const TOKEN_TEXT_SECONDARY = 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.85))';
export const TOKEN_TEXT_ERROR = 'var(--dsw-alias-state-error-primary, #c0392b)';
export const TOKEN_TEXT_SUCCESS = 'var(--dsw-alias-state-success-primary, #1e8449)';
export const TOKEN_TEXT_WARNING = 'var(--dsw-alias-state-warning-primary, #b45309)';
export const TOKEN_ACCENT = 'var(--dsw-alias-state-business-primary, var(--dsw-alias-button-info-fill, #2f6fed))';
const TOKEN_PRIMARY_BG = 'var(--dsw-alias-button-info-fill, var(--dsw-alias-state-business-primary, #2f6fed))';
const TOKEN_PRIMARY_FG = 'var(--dsw-alias-label-primary-foreground, #ffffff)';
export const TOKEN_SURFACE_1 = 'var(--dsw-alias-bg-layer-1, transparent)';
export const TOKEN_SURFACE_2 = 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))';
const TOKEN_SECONDARY_BG = 'var(--dsw-alias-bg-layer-2, transparent)';
export const TOKEN_BORDER_1 = 'var(--dsw-alias-border-l1, rgba(127,127,127,0.2))';
const TOKEN_BORDER_2 = 'var(--dsw-alias-border-l2, rgba(127,127,127,0.35))';

export const compactButtonStyle = {
  borderWidth: 1,
  borderStyle: 'solid',
  borderColor: TOKEN_BORDER_2,
  borderRadius: 5,
  padding: '3px 8px',
  fontSize: 11,
  lineHeight: 1.35,
  fontFamily: 'inherit',
  cursor: 'pointer',
  background: TOKEN_SECONDARY_BG,
  color: TOKEN_TEXT_PRIMARY,
  whiteSpace: 'nowrap',
};
export const compactPrimaryButtonStyle = {
  ...compactButtonStyle,
  background: TOKEN_PRIMARY_BG,
  borderColor: 'transparent',
  color: TOKEN_PRIMARY_FG,
};
export const compactMicroButtonStyle = {
  ...compactButtonStyle,
  padding: '1px 6px',
  flexShrink: 0,
};
export const compactSelectStyle = {
  borderWidth: 1,
  borderStyle: 'solid',
  borderColor: TOKEN_BORDER_2,
  borderRadius: 5,
  padding: '2px 6px',
  fontSize: 11,
  lineHeight: 1.35,
  fontFamily: 'inherit',
  background: TOKEN_SURFACE_2,
  color: TOKEN_TEXT_PRIMARY,
  maxWidth: 210,
};
export const compactDismissButtonStyle = {
  border: 'none',
  background: 'transparent',
  color: TOKEN_TEXT_SECONDARY,
  cursor: 'pointer',
  padding: '0 4px',
  fontSize: 14,
  lineHeight: 1,
};
export const codePathStyle = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: 11,
  padding: '1px 5px',
  borderRadius: 4,
  background: TOKEN_SURFACE_2,
  color: TOKEN_TEXT_SECONDARY,
  display: 'inline-block',
  maxWidth: 180,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  verticalAlign: 'bottom',
  userSelect: 'all',
};
export const dividerStyle = {
  borderTop: `1px solid ${TOKEN_BORDER_1}`,
  paddingTop: 5,
};

export function disabledStyle(baseStyle, disabled) {
  return disabled ? { ...baseStyle, opacity: 0.55, cursor: 'not-allowed' } : baseStyle;
}

export function statusDotStyle(background) {
  return {
    display: 'inline-block',
    width: 7,
    height: 7,
    borderRadius: '50%',
    flexShrink: 0,
    background,
  };
}

export function pillStyle(color = TOKEN_TEXT_SECONDARY, extra) {
  return {
    fontSize: 11,
    padding: '0 6px',
    borderRadius: 999,
    background: TOKEN_SURFACE_2,
    color,
    ...(extra ?? {}),
  };
}

export function sectionRowStyle(hasPrev, extra) {
  return {
    ...(hasPrev ? dividerStyle : {}),
    display: 'flex',
    flexDirection: 'column',
    gap: 5,
    ...(extra ?? {}),
  };
}

export const confirmBannerStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  flexWrap: 'wrap',
  padding: '5px 8px',
  borderRadius: 6,
  border: '1px solid rgba(217, 119, 6, 0.35)',
  background: 'rgba(217, 119, 6, 0.08)',
};

export const inputStyle = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '5px 8px',
  borderRadius: 6,
  borderWidth: 1,
  borderStyle: 'solid',
  borderColor: TOKEN_BORDER_2,
  background: TOKEN_SURFACE_1,
  color: TOKEN_TEXT_PRIMARY,
  fontSize: 12,
  lineHeight: 1.4,
  fontFamily: 'inherit',
};
export const labelStyle = {
  display: 'block',
  fontSize: 11,
  fontWeight: 600,
  color: TOKEN_TEXT_SECONDARY,
  lineHeight: 1.3,
  marginBottom: 2,
};
export const fieldStyle = { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 };
export const row2Style = {
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: 10,
  alignItems: 'start',
};
export const buttonStyle = {
  borderWidth: 1,
  borderStyle: 'solid',
  borderColor: TOKEN_BORDER_2,
  borderRadius: 6,
  padding: '6px 12px',
  fontSize: 12,
  lineHeight: 1.4,
  fontFamily: 'inherit',
  cursor: 'pointer',
  background: TOKEN_SECONDARY_BG,
  color: TOKEN_TEXT_PRIMARY,
};
export const primaryStyle = {
  ...buttonStyle,
  background: TOKEN_PRIMARY_BG,
  borderColor: 'transparent',
  color: TOKEN_PRIMARY_FG,
};
export const mutedStyle = {
  color: TOKEN_TEXT_SECONDARY,
  fontSize: 11,
  lineHeight: 1.35,
  margin: 0,
};
export const collapsibleGroupStyle = {
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  padding: '8px 12px',
  borderRadius: 8,
  borderWidth: 1,
  borderStyle: 'solid',
  borderColor: TOKEN_BORDER_1,
  background: TOKEN_SURFACE_2,
};
export const collapsibleSummaryStyle = {
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: 600,
  color: TOKEN_TEXT_PRIMARY,
  lineHeight: 1.4,
  userSelect: 'none',
};
export const collapsibleBodyStyle = {
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  marginTop: 10,
};

export const MB = 1024 * 1024;
export const INITIAL_SETTINGS_FORM = Object.freeze({
  provider: '',
  model: '',
  maxTokens: '',
  thresholdRatio: 80,
  minimumReductionRatio: 20,
  retryCount: '2',
  retryDelay: '1',
  summaryTimeout: '180',
  summaryConcurrency: '2',
  summaryReasoningEffort: 'auto',
  summaryCjkTokensPerChar: '0.75',
  idlePreset: '0',
  idleNonHumanWakeupEnabled: false,
  softCapMode: 'default',
  softCapCustom: '',
  idleCustomMinutes: '',
  auditBlockOnLoss: true,
  cachePreservePrefix: true,
  auditCoverageScope: 'recent',
  auditExhaustionPolicy: 'fallback',
  pressureBreakerAction: 'confirm',
  postCompactReinjectEnabled: true,
  postCompactReinjectExcludeGlobs: '',
  postCompactReinjectWorkspaceOverrides: '',
  observationMaskingEnabled: true,
  persistedOutputEnabled: true,
  microcompactEnabled: true,
  sessionMemoryMode: 'jit',
  sessionMemoryMaxCalls: '8',
  contextCollapseEnabled: false,
  snipEnabled: true,
  archiveWarnMb: '512',
  maxVisibleAttachmentMb: '16',
  maxVisibleImagesCount: '24',
  windowFallback: '',
  windowProviderMap: '',
  allowWindowMapAboveAdapter: false,
  modelPoliciesRows: [],
});

export const FIELD_PARAM_SPECS = Object.freeze([
  ['cachePreservePrefix', 'cachePreservePrefix', v => Boolean(v)],
  ['auditCoverageScope', 'auditCoverageScope', v => v],
  ['auditExhaustionPolicy', 'auditExhaustionPolicy', v => v],
  ['summaryConcurrency', 'summaryConcurrency', v => Number(v)],
  ['summaryReasoningEffort', 'summaryReasoningEffort', v => v],
  ['summaryCjkTokensPerChar', 'summaryCjkTokensPerChar', v => Math.round(Number(v) * 100) / 100],
  ['pressureBreakerAction', 'pressureBreakerAction', v => v],
  ['postCompactReinjectEnabled', 'postCompactReinjectEnabled', v => Boolean(v)],
  ['observationMaskingEnabled', 'observationMaskingEnabled', v => Boolean(v)],
  ['persistedOutputEnabled', 'persistedOutputEnabled', v => Boolean(v)],
  ['idleNonHumanWakeupEnabled', 'idleNonHumanWakeupEnabled', Boolean],
  ['microcompactEnabled', 'microcompactEnabled', v => Boolean(v)],
  ['sessionMemoryMode', 'sessionMemoryMode', v => v],
  ['sessionMemoryMaxCalls', 'sessionMemoryMaxCallsPerSession', v => Number(v)],
  ['contextCollapseEnabled', 'contextCollapseEnabled', v => Boolean(v)],
  ['snipEnabled', 'snipEnabled', v => Boolean(v)],
  ['archiveWarnMb', 'archiveWarnBytes', v => Number(String(v).trim()) * MB],
  ['maxVisibleAttachmentMb', 'maxVisibleAttachmentBytes', v => Number(String(v).trim()) * MB],
  ['maxVisibleImagesCount', 'maxVisibleImages', v => Number(String(v).trim())],
  ['allowWindowMapAboveAdapter', 'allowWindowMapAboveAdapter', Boolean],
]);

export const POLICY_SELECT_SPECS = Object.freeze([
  {
    key: 'auditBlockOnLoss',
    id: 'weave-audit-block-on-loss',
    labelKey: 'auditBlockOnLoss',
    hintKey: 'auditBlockOnLossHint',
    kind: 'boolean',
    useHintId: false,
    onKey: 'auditBlockOnLossOn',
    offKey: 'auditBlockOnLossOff',
  },
  {
    key: 'cachePreservePrefix',
    id: 'weave-cache-preserve-prefix',
    labelKey: 'cachePreservePrefix',
    hintKey: 'cachePreservePrefixHint',
    kind: 'boolean',
    useHintId: true,
    clearButtonId: 'weave-cache-preserve-prefix-clear',
    clearLabelKey: 'cachePreservePrefixClear',
    onKey: 'cachePreservePrefixOn',
    offKey: 'cachePreservePrefixOff',
  },
  {
    key: 'auditCoverageScope',
    id: 'weave-audit-coverage-scope',
    labelKey: 'auditCoverageScope',
    hintKey: 'auditCoverageScopeHint',
    kind: 'enum',
    useHintId: true,
    values: AUDIT_COVERAGE_SCOPES,
    optionKeys: {
      recent: 'auditCoverageScopeRecent',
      'span-new': 'auditCoverageScopeSpanNew',
      all: 'auditCoverageScopeAll',
    },
  },
  {
    key: 'auditExhaustionPolicy',
    id: 'weave-audit-exhaustion-policy',
    labelKey: 'auditExhaustionPolicy',
    hintKey: 'auditExhaustionPolicyHint',
    kind: 'enum',
    useHintId: false,
    values: AUDIT_EXHAUSTION_POLICIES,
    optionKeys: { fallback: 'auditExhaustionFallback', block: 'auditExhaustionBlock' },
  },
  {
    key: 'pressureBreakerAction',
    id: 'weave-pressure-breaker-action',
    labelKey: 'pressureBreakerAction',
    hintKey: 'pressureBreakerActionHint',
    kind: 'enum',
    useHintId: false,
    values: PRESSURE_BREAKER_ACTIONS,
    optionKeys: { confirm: 'pressureBreakerConfirm', degrade: 'pressureBreakerDegrade', block: 'pressureBreakerBlock' },
  },
  {
    key: 'postCompactReinjectEnabled',
    id: 'weave-post-compact-reinject',
    labelKey: 'postCompactReinject',
    hintKey: 'postCompactReinjectHint',
    kind: 'boolean',
    useHintId: false,
    onKey: 'postCompactReinjectOn',
    offKey: 'postCompactReinjectOff',
  },
  {
    key: 'observationMaskingEnabled',
    id: 'weave-observation-masking',
    labelKey: 'observationMasking',
    hintKey: 'observationMaskingHint',
    kind: 'boolean',
    useHintId: true,
    onKey: 'observationMaskingOn',
    offKey: 'observationMaskingOff',
  },
  {
    key: 'persistedOutputEnabled',
    id: 'weave-persisted-output',
    labelKey: 'persistedOutput',
    hintKey: 'persistedOutputHint',
    kind: 'boolean',
    useHintId: true,
    onKey: 'persistedOutputOn',
    offKey: 'persistedOutputOff',
  },
  {
    group: 'preheat-idle',
    key: 'microcompactEnabled',
    id: 'weave-microcompact',
    labelKey: 'microcompact',
    hintKey: 'microcompactHint',
    kind: 'boolean',
    useHintId: true,
    onKey: 'microcompactOn',
    offKey: 'microcompactOff',
  },
  {
    key: 'snipEnabled',
    id: 'weave-snip',
    labelKey: 'snip',
    hintKey: 'snipHint',
    kind: 'boolean',
    useHintId: true,
    onKey: 'snipOn',
    offKey: 'snipOff',
  },
]);

export const ARCHIVE_NUMBER_FIELDS = Object.freeze([
  {
    key: 'archiveWarnMb',
    id: 'weave-archive-warn-mb',
    dataField: 'archiveWarnMb',
    min: 0,
    max: 102400,
    step: 1,
    labelKey: 'archiveWarnMb',
    hintKey: 'archiveWarnMbHint',
    hintId: 'weave-archive-warn-mb-hint',
  },
  {
    key: 'maxVisibleAttachmentMb',
    id: 'weave-max-visible-attachment-mb',
    dataField: 'maxVisibleAttachmentMb',
    min: 0,
    max: 1024,
    step: 1,
    labelKey: 'maxVisibleAttachmentMb',
    hintKey: 'maxVisibleAttachmentMbHint',
    hintId: 'weave-max-visible-attachment-mb-hint',
  },
  {
    key: 'maxVisibleImagesCount',
    id: 'weave-max-visible-images',
    dataField: 'maxVisibleImages',
    min: 0,
    max: 500,
    step: 1,
    labelKey: 'maxVisibleImages',
    hintKey: 'maxVisibleImagesHint',
    hintId: 'weave-max-visible-images-hint',
  },
]);

export const CJK_WEIGHT_PRESETS = Object.freeze([
  ['0.75', 'summaryCjkWeight075'],
  ['0.85', 'summaryCjkWeight085'],
  ['1', 'summaryCjkWeight10'],
  ['1.25', 'summaryCjkWeight125'],
]);

export const SERVER_SYNC_DEFAULTS = Object.freeze([
  ['observationMaskingEnabled', true],
  ['persistedOutputEnabled', true],
  ['microcompactEnabled', true],
  ['idleNonHumanWakeupEnabled', false],
  ['contextCollapseEnabled', false],
  ['snipEnabled', true],
]);
