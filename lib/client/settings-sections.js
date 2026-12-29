// Render Settings from a draft and host snapshots. No hooks, I/O or persistence.
// The common controls stay visible and optional groups start closed.
// Keep control IDs stable across the Settings and Plugin Manager slots.

import { h } from './progress-sections.js';
import {
  fieldStyle, labelStyle, inputStyle, mutedStyle, TOKEN_ACCENT, TOKEN_TEXT_PRIMARY, IDLE_PRESETS,
  row2Style, TOKEN_TEXT_SECONDARY, TOKEN_BORDER_1, TOKEN_SURFACE_2, confirmBannerStyle,
  TOKEN_STATE_WARNING, ARCHIVE_NUMBER_FIELDS, disabledStyle, buttonStyle, primaryStyle,
  TOKEN_STATE_ERROR, TOKEN_STATE_SUCCESS, statusDotStyle, statusNoticeStyle, pillStyle,
  collapsibleSummaryStyle, compactButtonStyle, collapsibleGroupStyle, collapsibleBodyStyle,
  POLICY_SELECT_SPECS, REASONING_OPTIONS, CJK_WEIGHT_PRESETS,
} from './constants.js';
import {
  MAX_IDLE_COMPACTION_MINUTES, MIN_LARGE_WINDOW_SOFT_CAP_TOKENS,
  MAX_LARGE_WINDOW_SOFT_CAP_TOKENS, LARGE_WINDOW_THRESHOLD_TOKENS,
  ADVANCED_OVERRIDE_SPECS,
} from '../settings-schema.js';
import { DEFAULT_LARGE_WINDOW_REDUCTION_RATIO } from '../config.js';
import { formatTemplate, formatBytes } from './rpc.js';
import {
  resolveWindowDefaults, evaluateWindowBudgetClient, detectActivePresetId, computePresetDifferences,
  formatPresetDiffChip, buildCatalogSelectOptions, resolveReductionPercent,
  advancedOverridesError, describeOverrideType,
} from './settings-state.js';
import { renderModelPoliciesEditor } from './model-policies-editor.js';
import { runtimeFields, biliConflictTitleKey } from './status.js';

function renderSelectControl({ id, label, value, options, emptyOption, disabled, describedBy, hint, hintId, actionButton, onChange }) {
  const children = options.length === 0 && emptyOption
    ? h('option', { value: '' }, emptyOption)
    : options.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label));
  return h('div', { key: id, style: fieldStyle },
    h('label', { style: labelStyle, htmlFor: id }, label),
    h('select', {
      id,
      style: inputStyle,
      value,
      ...(disabled !== undefined ? { disabled } : {}),
      ...(describedBy ? { 'aria-describedby': describedBy } : {}),
      onChange,
    }, children),
    actionButton ?? null,
    hint ? h('p', { ...(hintId ? { id: hintId } : {}), style: mutedStyle }, hint) : null,
  );
}

function renderNumberControl({ id, label, min, max, step = 1, value, dataField, disabled, describedBy, hint, hintId, wrapperOpacity, onChange }) {
  return h('div', { key: id, style: wrapperOpacity === undefined ? fieldStyle : { ...fieldStyle, opacity: wrapperOpacity } },
    h('label', { style: labelStyle, htmlFor: id }, label),
    h('input', {
      id,
      type: 'number',
      min,
      max,
      step,
      ...(dataField ? { 'data-field': dataField } : {}),
      ...(disabled !== undefined ? { disabled } : {}),
      ...(describedBy ? { 'aria-describedby': describedBy } : {}),
      style: inputStyle,
      value,
      onChange,
    }),
    hint ? h('p', { ...(hintId ? { id: hintId } : {}), style: mutedStyle }, hint) : null,
  );
}

function renderRangeControl({ id, label, min, max, step = 1, value, hint, onChange }) {
  return h('div', { key: id, style: fieldStyle },
    h('label', { style: labelStyle, htmlFor: id }, label),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
      h('input', {
        id,
        type: 'range',
        min,
        max,
        step,
        value,
        style: { flex: 1, accentColor: TOKEN_ACCENT },
        'aria-label': label,
        onChange: event => onChange(Number(event.target.value)),
      }),
      h('span', { style: { minWidth: 36, textAlign: 'right', fontSize: 12, fontVariantNumeric: 'tabular-nums', color: TOKEN_TEXT_PRIMARY } }, `${value}%`),
    ),
    h('p', { style: mutedStyle }, hint),
  );
}

function renderCheckboxControl({ id, heading, toggleLabel, checked, hint, hintId, minHeight, onChange }) {
  return h('div', { key: id, style: fieldStyle },
    h('span', { style: labelStyle }, heading),
    h('label', {
      htmlFor: id,
      style: { display: 'flex', alignItems: 'center', gap: 6, minHeight, fontSize: 12, color: TOKEN_TEXT_PRIMARY, cursor: 'pointer' },
    },
      h('input', {
        id,
        type: 'checkbox',
        checked: Boolean(checked),
        'aria-describedby': hintId,
        style: { accentColor: TOKEN_ACCENT, margin: 0 },
        onChange: event => {
          const next = typeof event?.target?.checked === 'boolean'
            ? event.target.checked
            : event?.target?.value === true || event?.target?.value === 'true';
          onChange(next);
        },
      }),
      h('span', null, toggleLabel),
    ),
    h('p', { id: hintId, style: mutedStyle }, hint),
  );
}

function renderIdleWakeup({ t, form, updateField }) {
  const idleOff = form.idlePreset === '0';
  const hint = idleOff ? t('idleWakeupHint') + ' ' + t('idleWakeupOff') : t('idleWakeupHint');
  return h('div', { style: { opacity: idleOff ? 0.65 : 1 } },
    renderCheckboxControl({
      id: 'weave-idle-non-human-wakeup',
      heading: t('idleWakeup'),
      toggleLabel: t('idleWakeupToggle'),
      checked: form.idleNonHumanWakeupEnabled,
      hint,
      hintId: 'weave-idle-non-human-wakeup-hint',
      minHeight: 26,
      onChange: checked => updateField('idleNonHumanWakeupEnabled', checked),
    }),
  );
}

function renderIdleCompactionSection({ t, form, updateField }) {
  const idleControl = renderSelectControl({
    id: 'weave-idle-compaction',
    label: t('idleCompaction'),
    value: form.idlePreset,
    describedBy: 'weave-idle-duration-hint weave-idle-hint weave-idle-trigger-hint',
    options: [
      ...IDLE_PRESETS.map(value => ({ value, label: t(value === '0' ? 'idleOff' : `idle${value}`) })),
      { value: 'custom', label: t('idleCustom') },
    ],
    onChange: event => updateField('idlePreset', event.target.value),
  });
  const idleCustomControl = form.idlePreset === 'custom'
    ? renderNumberControl({
        id: 'weave-idle-custom-minutes',
        label: t('idleCustomMinutes'),
        min: 1,
        max: MAX_IDLE_COMPACTION_MINUTES,
        step: 1,
        value: form.idleCustomMinutes,
        describedBy: 'weave-idle-duration-hint weave-idle-hint weave-idle-trigger-hint',
        onChange: event => updateField('idleCustomMinutes', event.target.value),
      })
    : null;
  const cacheRefs = [
    ['OpenAI', 'https://developers.openai.com/api/docs/guides/prompt-caching'],
    ['Claude', 'https://platform.claude.com/docs/en/build-with-claude/prompt-caching'],
    ['Gemini', 'https://ai.google.dev/gemini-api/docs/caching'],
    ['DeepSeek', 'https://api-docs.deepseek.com/guides/kv_cache/'],
    ['GLM', 'https://docs.bigmodel.cn/cn/guide/capabilities/cache'],
  ];
  return h('div', { style: fieldStyle },
    h('div', { style: idleCustomControl ? row2Style : fieldStyle },
      h('div', { id: 'weave-idle-preset' }, idleControl),
      idleCustomControl ? h('div', { id: 'weave-idle-custom' }, idleCustomControl) : null,
    ),
    renderIdleWakeup({ t, form, updateField }),
    h('p', { style: mutedStyle }, t('idleCompactionHint')),
    h('details', { style: { ...mutedStyle, marginTop: 2 } },
      h('summary', { style: { cursor: 'pointer', color: TOKEN_TEXT_SECONDARY } }, t('idleReferences')),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 4 } },
        h('p', { id: 'weave-idle-duration-hint', style: mutedStyle }, t('idleDurationHint')),
        h('p', { id: 'weave-idle-hint', style: mutedStyle }, t('idleHint')),
        h('p', { id: 'weave-idle-trigger-hint', style: mutedStyle }, t('idleTriggerHint')),
        h('p', { id: 'weave-idle-gpt-hint', style: mutedStyle }, t('idleGptHint')),
        h('p', { style: mutedStyle }, t('idleClaudeHint')),
        h('p', { id: 'weave-idle-cache-hint', style: mutedStyle }, t('idleCacheHint')),
        h('p', { style: mutedStyle },
          cacheRefs.map(([label, href]) =>
            h('a', { key: label, href, target: '_blank', rel: 'noopener noreferrer', style: { marginRight: 10, color: 'inherit' } }, label),
          )),
      ),
    ),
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
  onCleanupOrphans,
}) {
  const compressDisabled = Boolean(loading || saving || archiveBusy !== null || !archiveStorage || archiveStorage.legacyPlainSpanCount === 0);
  const cleanupDisabled = Boolean(loading || saving || archiveBusy !== null || !archiveStorage || !archiveStorage.orphanProbeAvailable || archiveStorage.orphanSessionCount === 0);
  return h('div', {
    'data-settings-archive-storage': 'true',
    style: {
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      padding: '10px 12px',
      borderRadius: 6,
      borderWidth: 1,
      borderStyle: 'solid',
      borderColor: TOKEN_BORDER_1,
      background: TOKEN_SURFACE_2,
    },
  },
    h('div', { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('archiveStorageTitle')),
    archiveStorage
      ? h('div', { 'data-archive-stats': 'true', style: { ...mutedStyle, fontVariantNumeric: 'tabular-nums' } },
          formatTemplate(t('archiveStorageStats'), {
            total: formatBytes(archiveStorage.totalBytes),
            backup: formatBytes(archiveStorage.backupBytes),
            sessions: archiveStorage.sessionCount,
            legacy: archiveStorage.legacyPlainSpanCount,
          }))
      : null,
    archiveStorage?.warnExceeded === true
      ? h('div', {
          'data-archive-warn-banner': 'true',
          style: statusNoticeStyle(TOKEN_STATE_WARNING, { fontSize: 11, lineHeight: 1.4, display: 'block' }),
        }, formatTemplate(t('archiveStorageWarnBanner'), { warn: formatBytes(archiveStorage.warnBytes) }))
      : null,
    ...ARCHIVE_NUMBER_FIELDS.map(spec =>
      renderNumberControl({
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
        onChange: e => updateField(spec.key, e.target.value),
      }),
    ),
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
      h('button', {
        type: 'button',
        'data-action': 'archive-compress-legacy',
        disabled: compressDisabled,
        style: disabledStyle(buttonStyle, compressDisabled),
        onClick: onCompressLegacy,
      }, archiveBusy === 'compress' ? t('archiveCompressing') : t('archiveCompressLegacy')),
      h('button', {
        type: 'button',
        'data-action': 'archive-cleanup-orphans',
        disabled: cleanupDisabled,
        style: disabledStyle(buttonStyle, cleanupDisabled),
        onClick: () => setArchiveCleanupConfirm(v => !v),
      }, t('archiveCleanupOrphans')),
    ),
    archiveStorage && !archiveStorage.orphanProbeAvailable
      ? h('p', { 'data-archive-probe-unavailable': 'true', style: mutedStyle }, t('archiveCleanupUnavailable'))
      : null,
    archiveCleanupConfirm && archiveStorage?.orphanProbeAvailable && archiveStorage.orphanSessionCount > 0
      ? h('div', {
          'data-confirm': 'archive-cleanup-orphans',
          style: { ...confirmBannerStyle, flexDirection: 'column', alignItems: 'stretch', padding: '6px 8px' },
        },
          h('span', { style: { fontSize: 11, color: TOKEN_TEXT_PRIMARY, lineHeight: 1.4 } },
            formatTemplate(t('archiveCleanupConfirmHint'), {
              count: archiveStorage.orphanSessionCount,
              bytes: formatBytes(archiveStorage.orphanBytes),
            })),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              'data-action': 'archive-cleanup-confirm',
              disabled: archiveBusy !== null,
              style: primaryStyle,
              onClick: onCleanupOrphans,
            }, t('archiveCleanupConfirm')),
            h('button', {
              type: 'button',
              'data-action': 'archive-cleanup-cancel',
              disabled: archiveBusy !== null,
              style: buttonStyle,
              onClick: () => setArchiveCleanupConfirm(false),
            }, t('cancel')),
          ),
        )
      : null,
    archiveFeedback
      ? h('p', {
          'data-archive-feedback': archiveFeedback.kind,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            margin: 0,
            fontSize: 11,
            lineHeight: 1.4,
            color: TOKEN_TEXT_PRIMARY,
          },
        },
          h('span', {
            'aria-hidden': 'true',
            style: statusDotStyle(
              archiveFeedback.kind === 'error'
                ? TOKEN_STATE_ERROR
                : archiveFeedback.kind === 'warning'
                  ? TOKEN_STATE_WARNING
                  : TOKEN_STATE_SUCCESS,
            ),
          }),
          h('span', null, archiveFeedback.text))
      : null,
  );
}

function renderSoftCapStatus(t, ws) {
  if (ws?.largeWindowSoftCapApplied !== true) return null;
  return h('p', { style: mutedStyle, 'data-soft-cap-status': 'true' },
    formatTemplate(t('softCapActive'), {
      window: ws.workingWindow,
      threshold: ws.thresholdTokens,
      ratio: Math.round(ws.effectiveMinimumReductionRatio * 100),
    }));
}

function renderSoftCapControls({ t, form, inheritedPolicyConfig, updateField, saving }) {
  const inherited = inheritedPolicyConfig?.largeWindowSoftCapTokens;
  const defaultLabel = inherited == null ? t('softCapDefault') : formatTemplate(t('softCapInherited'), {
    value: inherited === 0 ? t('softCapOff') : inherited + ' tok',
  });
  return h('div', { style: row2Style },
    renderSelectControl({
      id: 'weave-large-window-soft-cap-mode',
      label: t('softCapLabel'),
      value: form.softCapMode,
      disabled: saving,
      options: [
        { value: 'default', label: defaultLabel },
        { value: 'off', label: t('softCapOff') },
        { value: 'custom', label: t('softCapCustom') },
      ],
      hint: t('softCapHint'),
      onChange: event => updateField('softCapMode', event.target.value),
    }),
    renderNumberControl({
      id: 'weave-large-window-soft-cap-custom',
      label: t('softCapCustom'),
      min: MIN_LARGE_WINDOW_SOFT_CAP_TOKENS,
      max: MAX_LARGE_WINDOW_SOFT_CAP_TOKENS,
      value: form.softCapCustom,
      disabled: saving || form.softCapMode !== 'custom',
      onChange: event => updateField('softCapCustom', event.target.value),
    }),
  );
}

function renderInheritedWindow(t, { inhMap, inhFallback, clampMin, explicitFallback }) {
  const inhEntries = Object.entries(inhMap);
  const inheritedLine = inhEntries.length > 0 || explicitFallback
    ? formatTemplate(t('windowGovernanceInheritedSummary'), {
        count: inhEntries.length,
        fallback: inhFallback,
        clampMin,
      })
    : formatTemplate(t('windowGovernanceInheritedNone'), {
        fallback: inhFallback,
        clampMin,
      });
  return h('div', {
    'data-window-inherited-panel': 'true',
    style: {
      border: `1px solid ${TOKEN_BORDER_1}`,
      borderRadius: 6,
      padding: '6px 8px',
      display: 'flex',
      flexDirection: 'column',
      gap: 4,
      fontSize: 12,
    },
  },
    h('span', { style: { fontWeight: 600, color: TOKEN_TEXT_SECONDARY } }, t('windowGovernanceInheritedTitle')),
    h('span', { style: { color: TOKEN_TEXT_PRIMARY, fontVariantNumeric: 'tabular-nums' } }, inheritedLine),
    inhEntries.length > 0
      ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' } },
          inhEntries.slice(0, 12).map(([k, v]) =>
            h('span', { key: k, style: pillStyle(TOKEN_TEXT_SECONDARY) }, `${k}=${v}`),
          ),
        )
      : null,
  );
}

function renderRouteNotice(t, ws, { inhFallback, clampMin }) {
  const routeText = ws?.provider && ws?.model ? `${ws.provider}/${ws.model}` : (ws?.provider || ws?.model || '—');
  let noticeKind = null;
  let noticeText = '';
  if (ws && (ws.source === 'fallback' || ws.clamped || ws.lookupFailure)) {
    noticeKind = 'warning';
    noticeText = formatTemplate(t('windowNoticeFallback'), {
      route: routeText,
      window: ws.window ?? ws.effectiveWindowFallback ?? inhFallback,
      clampedNote: ws.clamped ? formatTemplate(t('windowClampedSuffix'), { clampMin: ws.windowClampMin ?? clampMin }) : '',
      reason: ws.lookupFailure?.reason ?? 'missing-window',
    });
  } else if (ws && ws.source === 'locked' && ws.window) {
    noticeKind = 'info';
    noticeText = formatTemplate(t('windowNoticeLocked'), {
      route: routeText,
      window: ws.window,
      safetyWindow: ws.safetyWindow ?? ws.window,
    });
  } else if (ws?.window) {
    noticeKind = 'info';
    noticeText = formatTemplate(t('windowNoticeCurrent'), { route: routeText, window: ws.window });
  }
  return noticeText
    ? h('p', {
        'data-window-status-notice': noticeKind,
        style: noticeKind === 'warning'
          ? statusNoticeStyle(TOKEN_STATE_WARNING, { margin: 0, fontSize: 12, lineHeight: 1.4 })
          : { margin: 0, fontSize: 12, lineHeight: 1.4, color: TOKEN_TEXT_SECONDARY },
      }, noticeText)
    : null;
}

function renderBudgetAlert(t, budgetAlert) {
  let budgetAlertKind = null;
  let budgetAlertText = '';
  if (budgetAlert && budgetAlert.effectiveBudget <= 0) {
    budgetAlertKind = 'error';
    budgetAlertText = formatTemplate(t('windowBudgetExhaustedError'), {
      budget: budgetAlert.effectiveBudget,
      window: budgetAlert.window,
      reserved: budgetAlert.effectiveReserved,
    });
  } else if (budgetAlert && budgetAlert.effectiveBudget < 32768) {
    budgetAlertKind = 'warning';
    budgetAlertText = formatTemplate(t('windowBudgetNarrowWarning'), {
      budget: budgetAlert.effectiveBudget,
      window: budgetAlert.window,
      reserved: budgetAlert.effectiveReserved,
    });
  } else if (
    budgetAlert &&
    budgetAlert.wfEdited &&
    budgetAlert.targetKind === 'adapter' &&
    typeof budgetAlert.fallbackBudget === 'number' &&
    budgetAlert.fallbackBudget <= 0
  ) {
    budgetAlertKind = 'warning';
    budgetAlertText = formatTemplate(t('windowFallbackInactiveExhaustedWarning'), {
      activeBudget: budgetAlert.effectiveBudget,
      fallbackFloor: budgetAlert.fallbackFloor,
      reserved: budgetAlert.rawReserved,
      fallbackBudget: budgetAlert.fallbackBudget,
    });
  }
  return budgetAlertKind
    ? h('p', {
        'data-window-budget-alert': budgetAlertKind,
        style: statusNoticeStyle(
          budgetAlertKind === 'error' ? TOKEN_STATE_ERROR : TOKEN_STATE_WARNING,
          { margin: 0, fontSize: 12, lineHeight: 1.4, fontWeight: budgetAlertKind === 'error' ? 600 : 400 },
        ),
      }, budgetAlertText)
    : null;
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
  settingsSessionId,
}) {
  const defaults = resolveWindowDefaults(inheritedWindowConfig, windowStatus);
  const budgetAlert = evaluateWindowBudgetClient(form, touched, windowStatus, inheritedWindowConfig, windowBaseline);
  const effectiveWindow = windowStatus?.workingWindow ?? windowStatus?.safetyWindow ?? windowStatus?.window ?? null;
  const effectiveTrigger = windowStatus?.thresholdTokens ?? null;
  return h('div', {
    'data-window-governance-section': 'true',
    style: {
      border: `1px solid ${TOKEN_BORDER_1}`,
      borderRadius: 8,
      background: TOKEN_SURFACE_2,
      padding: '10px 12px',
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
    },
  },
    h('span', { style: { fontSize: 13, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('windowGovernanceHeading')),
    effectiveWindow
      ? h('p', { 'data-window-effective-summary': 'true', style: { ...mutedStyle, color: TOKEN_TEXT_PRIMARY, fontVariantNumeric: 'tabular-nums' } },
          formatTemplate(t('windowStatusEffectiveLine'), {
            window: effectiveWindow,
            source: windowStatus?.source ?? '—',
            trigger: effectiveTrigger ?? '—',
          }))
      : null,
    renderRouteNotice(t, windowStatus, defaults),
    renderSoftCapStatus(t, windowStatus),
    renderSoftCapControls({ t, form, inheritedPolicyConfig, updateField, saving }),
    renderCheckboxControl({
      id: 'weave-allow-window-map-above-adapter',
      heading: t('allowWindowMapAboveAdapter'),
      toggleLabel: t('allowWindowMapAboveAdapterToggle'),
      checked: form.allowWindowMapAboveAdapter,
      hint: t('allowWindowMapAboveAdapterHint'),
      hintId: 'weave-allow-window-map-above-adapter-hint',
      minHeight: 26,
      onChange: checked => updateField('allowWindowMapAboveAdapter', checked),
    }),
    renderInheritedWindow(t, defaults),
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
      h('span', { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_SECONDARY } }, t('windowGovernanceOverridesTitle')),
      h('div', { style: fieldStyle },
        h('label', { style: labelStyle, htmlFor: 'weave-window-fallback' }, t('windowFallbackLabel')),
        h('input', {
          id: 'weave-window-fallback',
          type: 'text',
          inputMode: 'numeric',
          placeholder: t('windowFallbackPlaceholder'),
          'aria-describedby': 'weave-window-fallback-hint',
          style: inputStyle,
          value: form.windowFallback,
          disabled: Boolean(saving),
          onChange: event => updateField('windowFallback', event.target.value),
        }),
        h('p', { id: 'weave-window-fallback-hint', style: mutedStyle }, t('windowFallbackHint')),
      ),
      h('div', { style: fieldStyle },
        h('label', { style: labelStyle, htmlFor: 'weave-window-provider-map' }, t('windowProviderMapLabel')),
        h('textarea', {
          id: 'weave-window-provider-map',
          rows: 3,
          placeholder: t('windowProviderMapPlaceholder'),
          'aria-describedby': 'weave-window-provider-map-hint',
          style: { ...inputStyle, minHeight: 62, resize: 'vertical', fontFamily: 'inherit' },
          value: form.windowProviderMap,
          disabled: Boolean(saving),
          onChange: event => updateField('windowProviderMap', event.target.value),
        }),
        h('p', { id: 'weave-window-provider-map-hint', style: mutedStyle }, t('windowProviderMapHint')),
      ),
      renderBudgetAlert(t, budgetAlert),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('button', {
          id: 'weave-window-clear-overrides',
          type: 'button',
          style: disabledStyle(buttonStyle, Boolean(saving)),
          disabled: Boolean(saving),
          onClick: () => onClearWindowOverrides && onClearWindowOverrides(),
        }, t('windowClearOverrides')),
        settingsSessionId && onResetWindowLock
          ? h('button', {
              id: 'weave-window-reset-lock',
              type: 'button',
              'data-action': 'reset-window',
              style: disabledStyle(buttonStyle, Boolean(saving)),
              disabled: Boolean(saving),
              onClick: () => onResetWindowLock(),
            }, t('windowResetLock'))
          : null,
      ),
    ),
  );
}

function renderExperiencePresetsSection({ t, form, presets, saving, onApplyPreset, inheritedPolicyConfig, windowStatus }) {
  if (!Array.isArray(presets) || presets.length === 0) return null;
  const activeId = detectActivePresetId(form, presets, inheritedPolicyConfig, windowStatus);
  const baseline = presets.find(p => p?.id === 'balanced') ?? presets[0];
  const activeLabel = activeId === 'custom' ? t('presetCustomLabel') : t(`preset_${activeId}_label`);
  const activePresetObj = presets.find(p => p?.id === activeId) ?? null;

  const differences = computePresetDifferences(form, baseline, inheritedPolicyConfig, windowStatus);
  const diffItems = differences
    .filter(({ key }) => key !== 'sessionMemoryEnabled' || !Object.hasOwn(baseline.values, 'sessionMemoryMode'))
    .map(({ key, value, override }) => ({ key, label: formatPresetDiffChip(t, key, value, override) }));

  return h('div', {
    'data-settings-presets': 'true',
    'data-preset-active': activeId,
    style: {
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      padding: '10px 12px',
      borderRadius: 6,
      borderWidth: 1,
      borderStyle: 'solid',
      borderColor: TOKEN_BORDER_1,
      background: TOKEN_SURFACE_2,
    },
  },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
      h('span', { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('presetsHeading')),
      h('span', {
        'data-preset-badge': activeId,
        style: pillStyle(TOKEN_TEXT_PRIMARY, { display: 'inline-flex', alignItems: 'center', gap: 5 }),
      },
        h('span', { 'aria-hidden': 'true', style: statusDotStyle(activeId === 'custom' ? TOKEN_STATE_WARNING : TOKEN_ACCENT) }),
        formatTemplate(t('presetActiveLabel'), { name: activeLabel })),
    ),
    h('p', { style: mutedStyle }, t('presetsHint')),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 6 } },
      presets.map(preset => {
        const isSelected = activeId === preset.id;
        return h('button', {
          key: preset.id,
          type: 'button',
          'data-preset-id': preset.id,
          'aria-pressed': String(isSelected),
          disabled: Boolean(saving),
          style: {
            ...(isSelected ? primaryStyle : buttonStyle),
            textAlign: 'left',
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
            padding: '7px 9px',
          },
          onClick: () => onApplyPreset(preset),
        },
          h('span', { style: { fontWeight: 600, fontSize: 12 } }, t(`preset_${preset.id}_label`)),
          h('span', { style: { fontSize: 11, lineHeight: 1.3, opacity: isSelected ? 0.95 : 0.82 } }, t(`preset_${preset.id}_desc`)),
        );
      }),
    ),
    h('div', { 'data-preset-diff': 'true', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      h('span', { style: { fontSize: 11, fontWeight: 600, color: TOKEN_TEXT_SECONDARY } }, t('presetDiffTitle')),
      diffItems.length === 0
        ? h('p', { style: mutedStyle }, t('presetDiffSameAsBalanced'))
        : h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' } },
            diffItems.map(item =>
              h('span', { key: item.key, 'data-preset-diff-key': item.key, style: pillStyle(TOKEN_TEXT_PRIMARY) }, item.label),
            ),
          ),
    ),
    activePresetObj?.hasBackgroundCost || form.sessionMemoryMode !== 'off'
      ? h('p', { style: statusNoticeStyle(TOKEN_STATE_WARNING, { margin: 0, fontSize: 11, lineHeight: 1.35 }) }, t('presetFastLongCostNote'))
      : null,
    h('p', { style: mutedStyle }, t('presetDiffNoModelAuditNote')),
  );
}

function renderRuntimeDetails(t, details, onCopy, copyState) {
  if (!details) return null;
  const { state, settings, activity, measured } = details;
  const formatValue = (value, type) => {
    if (value === 'configured') return t('runtimeConfigured');
    if (value === 'session') return t('runtimeSession');
    if (type === 'percent') return String(Math.round(value * 10000) / 100) + '%';
    if (type === 'seconds') return String(value / 1000);
    return String(value);
  };
  return h('div', { 'data-weave-details': state },
    state === 'invalid' ? h('p', { role: 'alert', style: statusNoticeStyle(TOKEN_STATE_WARNING, { margin: 0, fontSize: 12, lineHeight: 1.4 }) }, t('runtimeInvalid')) : null,
    h('details', { style: { marginTop: 4 } },
      h('summary', { style: collapsibleSummaryStyle }, t('runtimeDetails')),
      h('p', { style: mutedStyle }, t('runtimeBaseHint')),
      state === 'ready' ? h('dl', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 5 } },
        runtimeFields.map(([key, label, type]) => {
          const row = settings[key];
          if (!row) return null;
          return [
            h('dt', { key: key + '-label' }, t(label)),
            h('dd', { key, 'data-runtime-setting': key, style: { margin: 0, textAlign: 'right' } },
              row.source === 'mixed' ? t('runtimeMixed') :
                formatValue(row.value, type) + ' · ' + t('runtimeSource_' + row.source)),
          ];
        })) : h('p', { style: mutedStyle }, t('runtimeUnknown')),
      h('strong', null, t('runtimeActivity')),
      activity ? h('div', { 'data-weave-activity': 'true' },
        h('p', null, formatTemplate(t('runtimeCalls'), { ...activity, measured })),
        h('p', null, formatTemplate(t('runtimeCache'), {
          ...activity, readTokens: activity.readReports ? activity.readTokens : t('runtimeUnknown'),
          writeTokens: activity.writeReports ? activity.writeTokens : t('runtimeUnknown'),
        }))) : h('p', { style: mutedStyle }, t('runtimeUnknown')),
      h('p', { style: mutedStyle }, t('runtimeCountHint')),
      h('button', { type: 'button', 'data-action': 'copy-weave-report', style: compactButtonStyle, onClick: onCopy }, t('runtimeShare')),
      copyState ? h('span', { role: 'status', 'data-report-copy': copyState },
        t(copyState === 'copied' ? 'runtimeShared' : 'runtimeCopyFailed')) : null,
    ),
  );
}

function renderRuntimeInfo(t, info, copyState, onCopy) {
  if (!info) return null;
  const { pluginVersion, installedVersion, engineCount, engineVersions, unknownEngineCount } = info;
  const mismatch = new Set([pluginVersion, installedVersion, ...engineVersions].filter(Boolean)).size > 1;
  const labels = [...engineVersions];
  if (unknownEngineCount || !labels.length) labels.push(t('runtimeUnknown'));
  return h('section', { 'data-weave-runtime': 'host', style: { ...collapsibleGroupStyle, gap: 5, fontSize: 12 } },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 } },
      h('strong', null, t('runtimeTitle')),
      h('button', { type: 'button', style: compactButtonStyle, 'data-action': 'copy-weave-runtime', onClick: onCopy }, t('runtimeCopy'))),
    h('div', null, formatTemplate(t('runtimeVersions'), {
      loaded: pluginVersion ?? t('runtimeUnknown'), installed: installedVersion ?? t('runtimeUnknown'),
    })),
    h('div', null, engineCount
      ? formatTemplate(t('runtimeMounted'), { count: engineCount, versions: labels.join(', ') })
      : t('runtimeUnmounted')),
    mismatch ? h('div', { 'data-version-mismatch': 'true', role: 'alert', style: statusNoticeStyle(TOKEN_STATE_WARNING, { fontSize: 12, lineHeight: 1.4 }) }, t('runtimeMismatch')) : null,
    h('p', { style: mutedStyle }, t('runtimeHint')),
    copyState ? h('div', { 'data-runtime-copy': copyState, role: 'status', style: mutedStyle },
      t(copyState === 'copied' ? 'runtimeCopied' : 'runtimeCopyFailed')) : null,
  );
}

function renderSettingsGroup(group, label, ...controls) {
  return h('details', { id: `weave-${group}-group`, 'data-settings-group': group, style: collapsibleGroupStyle },
    h('summary', { style: collapsibleSummaryStyle }, label),
    h('div', { style: collapsibleBodyStyle }, ...controls),
  );
}

function renderPolicyControls({ t, form, saving, loadFailed, updateField, onClearPolicyOverride }, group) {
  return POLICY_SELECT_SPECS.filter(spec => spec.group === group).map(spec => {
    const isBool = spec.kind === 'boolean';
    const options = isBool
      ? [{ value: 'true', label: t(spec.onKey) }, { value: 'false', label: t(spec.offKey) }]
      : spec.values.map(val => ({ value: val, label: t(spec.optionKeys[val]) }));
    const actionButton = spec.clearButtonId
      ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h('button', {
            id: spec.clearButtonId,
            type: 'button',
            style: disabledStyle(buttonStyle, saving || loadFailed),
            disabled: saving || loadFailed,
            onClick: () => onClearPolicyOverride && onClearPolicyOverride(spec.key),
          }, t(spec.clearLabelKey)),
        )
      : null;
    return renderSelectControl({
      id: spec.id,
      label: t(spec.labelKey),
      value: isBool ? (form[spec.key] ? 'true' : 'false') : form[spec.key],
      options,
      describedBy: spec.useHintId ? `${spec.id}-hint` : undefined,
      hint: t(spec.hintKey),
      hintId: spec.useHintId ? `${spec.id}-hint` : undefined,
      actionButton,
      onChange: event => updateField(spec.key, isBool ? event.target.value !== 'false' : event.target.value),
    });
  });
}

function renderPreheatIdleGroup(props) {
  const { t, form, updateField } = props;
  return renderSettingsGroup('preheat-idle', t('preheatGroupSummary'),
    h('div', { style: row2Style },
      renderSelectControl({
        id: 'weave-session-memory-mode',
        label: t('sessionMemoryMode'),
        value: form.sessionMemoryMode,
        options: [
          { value: 'off', label: t('sessionMemoryModeOff') },
          { value: 'jit', label: t('sessionMemoryModeJit') },
          { value: 'continuous', label: t('sessionMemoryModeContinuous') },
        ],
        describedBy: 'weave-session-memory-hint',
        hint: t('sessionMemoryHint'),
        hintId: 'weave-session-memory-hint',
        onChange: event => updateField('sessionMemoryMode', event.target.value),
      }),
      renderNumberControl({
        id: 'weave-session-memory-max-calls',
        label: t('sessionMemoryMaxCalls'),
        min: 1,
        max: 100,
        step: 1,
        value: form.sessionMemoryMaxCalls,
        describedBy: 'weave-session-memory-max-calls-hint',
        hint: t('sessionMemoryMaxCallsHint'),
        hintId: 'weave-session-memory-max-calls-hint',
        wrapperOpacity: form.sessionMemoryMode === 'off' ? 0.65 : undefined,
        onChange: event => updateField('sessionMemoryMaxCalls', event.target.value),
      }),
    ),
    renderIdleCompactionSection({ t, form, updateField }),
    ...renderPolicyControls(props, 'preheat-idle'),
  );
}

function renderSummaryPolicyGroup(props, maxOptions) {
  const { t, form, updateField } = props;
  const reasoningOptions = REASONING_OPTIONS.map(value => ({
    value,
    label: t(`summaryReasoning${value[0].toUpperCase()}${value.slice(1)}`),
  }));
  const cjkWeightOptions = CJK_WEIGHT_PRESETS.map(([value, key]) => ({ value, label: t(key) }));
  if (!CJK_WEIGHT_PRESETS.some(([val]) => val === form.summaryCjkTokensPerChar)) {
    cjkWeightOptions.push({
      value: form.summaryCjkTokensPerChar,
      label: formatTemplate(t('summaryCjkWeightCustom'), { weight: form.summaryCjkTokensPerChar }),
    });
  }
  return renderSettingsGroup('advanced-summary-policy', t('advancedSummaryPolicySummary'),
    h('div', { style: row2Style },
      renderSelectControl({
        id: 'weave-summary-max-tokens',
        label: t('maxTokens'),
        value: form.maxTokens,
        options: maxOptions,
        onChange: event => updateField('maxTokens', event.target.value),
      }),
      renderNumberControl({
        id: 'weave-summary-retry-count',
        label: t('retryCount'),
        min: 0,
        max: 4,
        step: 1,
        value: form.retryCount,
        hint: t('retryHint').replace('{count}', String(form.retryCount)).replace('{total}', String(Number(form.retryCount) + 1)),
        onChange: event => updateField('retryCount', event.target.value),
      }),
    ),
    h('div', { style: row2Style },
      renderNumberControl({
        id: 'weave-summary-retry-delay',
        label: t('retryDelay'),
        min: 0,
        max: 30,
        step: 0.001,
        value: form.retryDelay,
        hint: t('retryDelayHint'),
        onChange: event => updateField('retryDelay', event.target.value),
      }),
      renderNumberControl({
        id: 'weave-summary-timeout',
        label: t('summaryTimeout'),
        min: 5,
        max: 3600,
        step: 0.001,
        value: form.summaryTimeout,
        hint: t('timeoutHint'),
        onChange: event => updateField('summaryTimeout', event.target.value),
      }),
    ),
    h('div', { style: row2Style },
      renderNumberControl({
        id: 'weave-summary-concurrency',
        label: t('summaryConcurrency'),
        min: 1,
        max: 6,
        step: 1,
        value: form.summaryConcurrency,
        hint: t('summaryConcurrencyHint'),
        onChange: event => updateField('summaryConcurrency', event.target.value),
      }),
      renderSelectControl({
        id: 'weave-summary-reasoning-effort',
        label: t('summaryReasoningEffort'),
        value: form.summaryReasoningEffort,
        options: reasoningOptions,
        hint: t('summaryReasoningHint'),
        onChange: event => updateField('summaryReasoningEffort', event.target.value),
      }),
    ),
    renderSelectControl({
      id: 'weave-summary-cjk-tokens-per-char',
      label: t('summaryCjkTokensPerChar'),
      value: form.summaryCjkTokensPerChar,
      options: cjkWeightOptions,
      hint: t('summaryCjkTokensPerCharHint'),
      onChange: event => updateField('summaryCjkTokensPerChar', event.target.value),
    }),
    ...renderPolicyControls(props),
    h('div', { style: fieldStyle },
      h('label', { style: labelStyle, htmlFor: 'weave-reinject-exclude-globs' }, t('postCompactReinjectExcludeGlobs')),
      h('textarea', {
        id: 'weave-reinject-exclude-globs',
        rows: 2,
        placeholder: t('postCompactReinjectExcludeGlobsPlaceholder'),
        'aria-describedby': 'weave-reinject-exclude-globs-hint',
        style: { ...inputStyle, minHeight: 54, resize: 'vertical', fontFamily: 'inherit' },
        value: form.postCompactReinjectExcludeGlobs,
        onChange: event => updateField('postCompactReinjectExcludeGlobs', event.target.value),
      }),
      h('p', { id: 'weave-reinject-exclude-globs-hint', style: mutedStyle }, t('postCompactReinjectExcludeGlobsHint')),
    ),
    h('div', { style: fieldStyle },
      h('label', { style: labelStyle, htmlFor: 'weave-reinject-workspace-overrides' }, t('postCompactReinjectWorkspaceOverrides')),
      h('textarea', {
        id: 'weave-reinject-workspace-overrides',
        rows: 2,
        placeholder: t('postCompactReinjectWorkspaceOverridesPlaceholder'),
        'aria-describedby': 'weave-reinject-workspace-overrides-hint',
        style: { ...inputStyle, minHeight: 54, resize: 'vertical', fontFamily: 'inherit' },
        value: form.postCompactReinjectWorkspaceOverrides,
        onChange: event => updateField('postCompactReinjectWorkspaceOverrides', event.target.value),
      }),
      h('p', { id: 'weave-reinject-workspace-overrides-hint', style: mutedStyle }, t('postCompactReinjectWorkspaceOverridesHint')),
    ),
    renderCheckboxControl({
      id: 'weave-context-collapse-enabled',
      heading: t('contextCollapseEnabled'),
      toggleLabel: t('contextCollapseEnabledToggle'),
      checked: form.contextCollapseEnabled,
      hint: t('contextCollapseHint'),
      hintId: 'weave-context-collapse-hint',
      minHeight: 26,
      onChange: next => updateField('contextCollapseEnabled', next),
    }),
    renderModelPoliciesEditor({
      h,
      t,
      rows: form.modelPoliciesRows,
      inheritedCount: Array.isArray(props.inheritedPolicyConfig?.modelPolicies)
        ? props.inheritedPolicyConfig.modelPolicies.length
        : 0,
      touched: Boolean(props.touched?.modelPoliciesRows),
      isOverride: Boolean(props.hasSavedModelPoliciesOverride || props.touched?.modelPoliciesRows),
      disabled: Boolean(props.saving || props.loadFailed),
      onChangeRows: props.onChangeModelPolicies,
      onResetInherited: props.onResetModelPolicies,
    }),
  );
}

function renderWindowGroup(props) {
  return renderSettingsGroup('window-governance', props.t('windowGroupSummary'),
    renderWindowGovernanceSection({ ...props, saving: props.saving || props.loadFailed }),
  );
}

function renderArchiveGroup(props) {
  return renderSettingsGroup('archive-storage', props.t('archiveStorageSummary'),
    renderArchiveStoragePanel(props),
  );
}

const overrideGroups = Object.create(null);
for (const spec of ADVANCED_OVERRIDE_SPECS) (overrideGroups[spec.group] ??= []).push(spec);

function renderAdvancedReference(t) {
  return h('details', { id: 'weave-advanced-overrides-reference' },
    h('summary', { style: collapsibleSummaryStyle }, t('advancedOverridesReference')),
    h('div', { style: { ...collapsibleBodyStyle, overflowWrap: 'anywhere' } },
      h('p', { style: mutedStyle }, t('advancedOverridesRetention')),
      ...Object.entries(overrideGroups).map(([group, specs]) =>
        h('div', { key: group },
          h('strong', { style: labelStyle }, t('advancedGroup_' + group)),
          h('dl', { style: { margin: 0, fontSize: 12 } },
            ...specs.map(spec => h('div', { key: spec.key, style: { ...row2Style, padding: '3px 0' } },
              h('dt', { style: { color: TOKEN_TEXT_PRIMARY } }, h('code', null, spec.key)),
              h('dd', { style: mutedStyle }, describeOverrideType(spec), ' · ',
                t('advancedOverridesDefault'), ' ', h('code', null, JSON.stringify(spec.defaultValue))),
            )),
          ),
        )),
    ),
  );
}

function renderAdvancedOverridesGroup({ t, form, saving, loadFailed, updateField, onClearAdvancedOverrides }) {
  const error = advancedOverridesError(form.advancedOverridesText, t);
  const disabled = saving || loadFailed;
  return renderSettingsGroup('advanced-overrides', t('advancedOverridesSummary'),
    h('p', { id: 'weave-advanced-overrides-hint', style: mutedStyle }, t('advancedOverridesHint')),
    h('textarea', {
      id: 'weave-advanced-overrides-json', value: form.advancedOverridesText,
      'aria-label': t('advancedOverridesSummary'),
      'aria-describedby': 'weave-advanced-overrides-hint' + (error ? ' weave-advanced-overrides-error' : ''),
      'aria-invalid': Boolean(error), rows: 7, spellCheck: false, disabled,
      style: { ...inputStyle, fontFamily: 'ui-monospace, Consolas, monospace', resize: 'vertical' },
      onChange: event => updateField('advancedOverridesText', event.target.value),
    }),
    error ? h('p', {
      id: 'weave-advanced-overrides-error', role: 'alert',
      style: statusNoticeStyle(TOKEN_STATE_ERROR, { ...mutedStyle, color: TOKEN_TEXT_PRIMARY, overflowWrap: 'anywhere' }),
    }, error) : null,
    h('div', null, h('button', {
      type: 'button', id: 'weave-advanced-overrides-clear', disabled,
      style: disabledStyle(compactButtonStyle, disabled), onClick: onClearAdvancedOverrides,
    }, t('advancedOverridesClear'))),
    renderAdvancedReference(t),
  );
}

function buildReductionHint(t, percent, form, inheritedPolicyConfig, ws) {
  const lines = [formatTemplate(t('reductionHint'), { pct: percent }), t('reductionDefaults')];
  if (form.minimumReductionRatio != null || inheritedPolicyConfig?.minimumReductionRatio != null) {
    lines.push(t('reductionOverride'));
  } else if (percent === DEFAULT_LARGE_WINDOW_REDUCTION_RATIO * 100 &&
      (ws?.largeWindowSoftCapApplied || (ws?.safetyWindow ?? ws?.window ?? 0) >= LARGE_WINDOW_THRESHOLD_TOKENS)) {
    lines.push(t('reductionAutomatic'));
  }
  return lines.join(' ');
}

function renderSettingsWarnings(t, engineActive, biliConflict) {
  return [
    engineActive === false
      ? h('div', {
          key: 'engine-inactive', role: 'alert',
          'data-settings-engine-inactive': 'true',
          style: statusNoticeStyle(TOKEN_STATE_WARNING, {
            borderRadius: 8,
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            fontSize: 12,
            lineHeight: 1.4,
          }),
        },
          h('div', { style: { fontWeight: 700, color: TOKEN_TEXT_PRIMARY } }, t('engineInactiveTitle')),
          h('div', { style: { color: TOKEN_TEXT_PRIMARY } }, t('engineInactiveBody')),
        )
      : null,
    biliConflict?.detected
      ? h('div', {
          key: 'bili-conflict', role: 'alert',
          'data-settings-bili-conflict': biliConflict.kind,
          style: statusNoticeStyle(biliConflict.activePlugin ? TOKEN_STATE_ERROR : TOKEN_STATE_WARNING, {
            borderRadius: 8,
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            fontSize: 12,
            lineHeight: 1.4,
          }),
        },
          h('div', { style: { fontWeight: 700, color: TOKEN_TEXT_PRIMARY } },
            t(biliConflictTitleKey(biliConflict.kind))),
          h('div', { style: { color: TOKEN_TEXT_PRIMARY } }, t('biliConflictStep1')),
          h('div', { style: { color: TOKEN_TEXT_PRIMARY } }, t('biliConflictStep2')),
          h('div', { style: { color: TOKEN_TEXT_PRIMARY, fontWeight: 600 } }, t('biliConflictStep3')),
        )
      : null,
  ];
}

/** Build the same page for both DSH settings slots. */
export function renderSettingsSectionBody(props) {
  const {
    t, loading, loadFailed, saving, form, presets, catalog, catalogError, status,
    biliConflict, engineActive, runtimeInfo, runtimeDetails, reportCopyState, onCopyReport,
    runtimeCopyState, onCopyRuntime, onProviderChange, onApplyPreset, updateField,
    windowStatus, inheritedPolicyConfig, onSubmit, onReload,
  } = props;
  if (loading) {
    return h('section', { style: { maxWidth: 640, padding: '12px 16px' } }, h('p', { style: mutedStyle }, t('loading')));
  }
  const { providerOptions, modelOptions, maxOptions } = buildCatalogSelectOptions(
    catalog,
    form.provider,
    form.model,
    form.maxTokens,
    t,
  );
  const percent = resolveReductionPercent(form, inheritedPolicyConfig, windowStatus);
  return h(
    'section',
    { style: { maxWidth: 640, width: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 16px' } },
    h('header', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
      h('h2', { style: { fontSize: 16, fontWeight: 600, margin: 0, color: TOKEN_TEXT_PRIMARY } }, t('title')),
      h('p', { style: mutedStyle }, t('intro')),
    ),
    renderRuntimeInfo(t, runtimeInfo, runtimeCopyState, onCopyRuntime),
    renderRuntimeDetails(t, runtimeDetails, onCopyReport, reportCopyState),
    renderExperiencePresetsSection({ t, form, presets, saving, onApplyPreset, inheritedPolicyConfig, windowStatus }),
    ...renderSettingsWarnings(t, engineActive, biliConflict),
    h('div', {
      'data-settings-summary-route': 'true',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        borderRadius: 6,
        border: `1px solid ${TOKEN_BORDER_1}`,
        background: TOKEN_SURFACE_2,
      },
    },
      h('span', { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('summaryModelSectionHeading')),
      h('div', { style: row2Style },
        renderSelectControl({
          id: 'weave-summary-provider',
          label: t('provider'),
          value: form.provider,
          options: providerOptions,
          onChange: onProviderChange,
        }),
        renderSelectControl({
          id: 'weave-summary-model',
          label: t('model'),
          value: form.model,
          options: modelOptions,
          emptyOption: form.provider === '' ? t('followSession') : t('noModels'),
          disabled: form.provider === '' || modelOptions.length === 0,
          onChange: event => updateField('model', event.target.value),
        }),
      ),
      form.provider === ''
        ? h('div', {
            id: 'weave-lightweight-model-tip',
            style: {
              padding: '8px 10px',
              borderRadius: '6px',
              background: TOKEN_SURFACE_2,
              border: `1px solid ${TOKEN_BORDER_1}`,
              color: TOKEN_TEXT_SECONDARY,
              fontSize: 12,
              lineHeight: 1.45,
            },
          }, t('lightweightSummaryModelTip'))
        : null,
    ),
    h('div', {
      'data-settings-global-triggers': 'true',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        borderRadius: 6,
        border: `1px solid ${TOKEN_BORDER_1}`,
      },
    },
      h('span', { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('triggerSectionHeading')),
      h('div', { style: row2Style },
        renderRangeControl({
          id: 'weave-summary-threshold',
          label: t('trigger'),
          min: 50,
          max: 95,
          value: form.thresholdRatio,
          hint: t('triggerHint').replace('{pct}', String(form.thresholdRatio)),
          onChange: value => updateField('thresholdRatio', value),
        }),
        renderRangeControl({
          id: 'weave-minimum-reduction',
          label: t('minimumReduction'),
          min: 5,
          max: 90,
          value: percent,
          hint: buildReductionHint(t, percent, form, inheritedPolicyConfig, windowStatus),
          onChange: value => updateField('minimumReductionRatio', value),
        }),
      ),
    ),
    renderSoftCapStatus(t, windowStatus),
    renderWindowGroup(props),
    renderPreheatIdleGroup(props),
    renderSummaryPolicyGroup(props, maxOptions),
    renderArchiveGroup(props),
    renderAdvancedOverridesGroup(props),
    catalogError === null
      ? null
      : h('p', { role: 'alert', style: statusNoticeStyle(TOKEN_STATE_ERROR, { margin: 0, fontSize: 11, lineHeight: 1.35 }) }, `${t('catalogError')}: ${catalogError}`),
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
      h('button', { type: 'button', style: primaryStyle, disabled: saving || loadFailed, onClick: () => onSubmit(false) },
        saving ? t('saving') : t('save')),
      h('button', { type: 'button', style: buttonStyle, disabled: saving || loadFailed, onClick: () => onSubmit(true) },
        t('clear')),
      catalogError === null && !loadFailed
        ? null
        : h('button', { type: 'button', style: buttonStyle, disabled: saving, onClick: onReload },
            t(loadFailed ? 'reloadSettings' : 'reloadModels')),
    ),
    status === null
      ? null
      : h('p', {
          role: 'status',
          style: { ...mutedStyle, display: 'flex', alignItems: 'center', gap: 6, color: TOKEN_TEXT_PRIMARY },
        },
          h('span', { 'aria-hidden': 'true', style: statusDotStyle(status.kind === 'error' ? TOKEN_STATE_ERROR : TOKEN_STATE_SUCCESS) }),
          h('span', null, status.text)),
    h('p', { style: mutedStyle }, t('applyHint')),
  );
}
