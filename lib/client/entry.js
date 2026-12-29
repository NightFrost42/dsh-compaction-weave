// Bind the DSH locale and three slots. Settings hooks own request lifetimes.
// Rendering and validation live in separate modules and never register slots.
// Ignore stale loads and keep unsaved fields intact on targeted resets.

import { React, h } from './progress-sections.js';
import { rpc, formatTemplate, formatBytes, copyTextToClipboard, setClientLocale } from './rpc.js';
import {
  normalizeArchiveStorage, nonNegativeInt, normalizeRuntimeDetails, releaseNumber,
  normalizeRuntimeInfo, normalizeBiliConflict,
} from './status.js';
import { INITIAL_SETTINGS_FORM, NS, PAGE_ID } from './constants.js';
import {
  buildPresetPatch, decodeFullLoadedConfig, validateSettingsForm,
  buildSettingsRpcParams, decodeServerSubset, evaluateWindowBudgetClient,
} from './settings-state.js';
import { decodeModelPoliciesRows } from './model-policies-editor.js';
import { dictionaries } from './locales.js';
import { renderSettingsSectionBody } from './settings-sections.js';
import { createCompactionProgressCard } from './progress-card.js';

function useArchiveStorage(t, loadState) {
  const [archiveStorage, setArchiveStorage] = React.useState(null);
  const [archiveBusy, setArchiveBusy] = React.useState(null);
  const [archiveFeedback, setArchiveFeedback] = React.useState(null);
  const [archiveCleanupConfirm, setArchiveCleanupConfirm] = React.useState(false);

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
        kind: 'error',
        text: formatTemplate(t(failedKey), { error: error?.message ?? String(error) }),
      });
    } finally {
      if (!loadState.mounted) return;
      setArchiveBusy(null);
    }
  }

  const handleCompressLegacy = () =>
    runArchiveAction('compress', 'archive-compress-legacy', undefined, 'archiveCompressFailed', res => {
      const hasFailures = Number(res?.failedCount) > 0;
      const text = formatTemplate(t('archiveCompressDone'), {
        count: nonNegativeInt(res?.compressedCount),
        saved: formatBytes(res?.bytesSaved ?? 0),
        failed: nonNegativeInt(res?.failedCount),
      });
      setArchiveFeedback({
        kind: hasFailures ? 'warning' : 'success',
        text: hasFailures ? `${t('statusWarningPrefix')}${text}` : text,
      });
    });

  const handleCleanupOrphans = () =>
    runArchiveAction('cleanup', 'archive-cleanup-orphans', { confirmDelete: true }, 'archiveCleanupFailed', res => {
      setArchiveCleanupConfirm(false);
      setArchiveFeedback(
        res?.supported === false
          ? { kind: 'warning', text: `${t('statusWarningPrefix')}${t('archiveCleanupUnavailable')}` }
          : {
              kind: 'success',
              text: formatTemplate(t('archiveCleanupDone'), {
                count: nonNegativeInt(res?.deletedSessions),
                bytes: formatBytes(res?.freedBytes ?? 0),
              }),
            },
      );
    });

  function applyStorage(raw) {
    setArchiveStorage(normalizeArchiveStorage(raw));
    setArchiveCleanupConfirm(false);
  }

  function applyWarningLimit(nextWarnBytes) {
    setArchiveStorage(prev => (
      prev ? { ...prev, warnBytes: nextWarnBytes, warnExceeded: nextWarnBytes > 0 && prev.totalBytes >= nextWarnBytes } : prev
    ));
  }

  return {
    applyStorage, applyWarningLimit,
    controls: {
      archiveStorage, archiveBusy, archiveFeedback, archiveCleanupConfirm, setArchiveCleanupConfirm,
      onCompressLegacy: () => void handleCompressLegacy(),
      onCleanupOrphans: () => void handleCleanupOrphans(),
    },
  };
}

function useRuntimeReport(loadState) {
  const [runtimeInfo, setRuntimeInfo] = React.useState(null);
  const [runtimeCopyState, setRuntimeCopyState] = React.useState(null);

  const [runtimeDetails, setRuntimeDetails] = React.useState(null);
  const [reportCopyState, setReportCopyState] = React.useState(null);

  function updateReport(result) {
    setReportCopyState(null);
    setRuntimeDetails(normalizeRuntimeDetails(result?.runtimeDetails));
  }

  async function onCopyReport() {
    if (!runtimeDetails) return;
    const seq = loadState.seq;
    const host = runtimeInfo ? {
      ...runtimeInfo, pluginVersion: releaseNumber(runtimeInfo.pluginVersion),
      installedVersion: releaseNumber(runtimeInfo.installedVersion),
      engineVersions: runtimeInfo.engineVersions.map(releaseNumber),
    } : null;
    const ok = await copyTextToClipboard(JSON.stringify({ host, ...runtimeDetails }, null, 2));
    if (loadState.mounted && loadState.seq === seq) setReportCopyState(ok ? 'copied' : 'failed');
  }

  async function onCopyRuntime() {
    if (!runtimeInfo) return;
    const seq = loadState.seq;
    const ok = await copyTextToClipboard(JSON.stringify(runtimeInfo, null, 2));
    if (loadState.mounted && loadState.seq === seq) setRuntimeCopyState(ok ? 'copied' : 'failed');
  }

  function applyRuntimeInfo(raw) {
    setRuntimeInfo(normalizeRuntimeInfo(raw));
    setRuntimeCopyState(null);
  }

  return {
    applyRuntimeInfo, updateReport,
    controls: { runtimeInfo, runtimeDetails, reportCopyState, onCopyReport, runtimeCopyState, onCopyRuntime },
  };
}

// A later reload supersedes both requests, including a slow provider catalog.
function useSettingsLoader({ t, loadState, settingsSessionId, report, setStatus, setEngineActive, applyLoadedSettings }) {
  const [loading, setLoading] = React.useState(true);
  const [loadFailed, setLoadFailed] = React.useState(false);
  const [catalog, setCatalog] = React.useState([]);
  const [catalogError, setCatalogError] = React.useState(null);

  function reload() {
    const reqSeq = (loadState.seq += 1);
    try { loadState.controller?.abort?.(); } catch {}
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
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
      rpc('get', settingsSessionId ? { sessionId: settingsSessionId } : undefined, sig),
      rpc('models', undefined, sig),
    ])
      .then(([configResult, catalogResult]) => {
        if (!loadState.mounted || reqSeq !== loadState.seq) return;
        if (configResult.status === 'fulfilled') {
          applyLoadedSettings(configResult.value ?? {});
        } else {
          setLoadFailed(true);
          setStatus({ kind: 'error', text: (t('loadError') ?? 'Failed to load settings: ') + (configResult.reason?.message ?? configResult.reason) });
        }
        if (catalogResult.status === 'fulfilled') {
          const providers = catalogResult.value?.providers;
          setCatalog(Array.isArray(providers) ? providers : []);
        } else {
          setCatalog([]);
          setCatalogError(catalogResult.reason?.message ?? String(catalogResult.reason));
        }
      })
      .finally(() => {
        if (loadState.mounted && reqSeq === loadState.seq) {
          setLoading(false);
        }
      });
    return () => {
      loadState.mounted = false;
      try { loadState.controller?.abort?.(); } catch {}
    };
  }

  React.useEffect(() => {
    loadState.mounted = true;
    return reload();
  }, []);

  return { loading, loadFailed, catalog, catalogError, reload };
}

function useSettingsSection(t, props) {
  const settingsSessionId =
    typeof props?.sessionId === 'string' && props.sessionId.trim() ? props.sessionId.trim() : '';
  const [loadState] = React.useState({ mounted: true, seq: 0, controller: null });
  const [form, setForm] = React.useState(INITIAL_SETTINGS_FORM);
  const [presets, setPresets] = React.useState([]);
  const [touched, setTouched] = React.useState({});
  const [saving, setSaving] = React.useState(false);
  const [status, setStatus] = React.useState(null);
  const [biliConflict, setBiliConflict] = React.useState(null);
  const [engineActive, setEngineActive] = React.useState(true);
  const [windowStatus, setWindowStatus] = React.useState(null);
  const [inheritedWindowConfig, setInheritedWindowConfig] = React.useState(null);
  const [windowBaseline, setWindowBaseline] = React.useState({ windowFallback: '', windowProviderMap: {} });
  const [inheritedPolicyConfig, setInheritedPolicyConfig] = React.useState(null);
  const [hasSavedModelPoliciesOverride, setHasSavedModelPoliciesOverride] = React.useState(false);
  const archive = useArchiveStorage(t, loadState);
  const report = useRuntimeReport(loadState);

  const updateField = (key, value) => {
    setForm(prev => ({ ...prev, [key]: value }));
    const touchedKey = key === 'advancedOverridesText' ? 'advancedOverrides' : key;
    setTouched(prev => ({ ...prev, [touchedKey]: true }));
  };

  function applyExperiencePreset(preset) {
    if (!preset?.values || typeof preset.values !== 'object') return;
    const { formPatch, touchedPatch } = buildPresetPatch(preset);
    setForm(prev => ({ ...prev, ...formPatch }));
    setTouched(prev => ({ ...prev, ...touchedPatch }));
    setStatus(null);
  }

  function applySettingsSnapshot(result) {
    report.updateReport(result);
    if (Object.hasOwn(result, 'windowStatus')) setWindowStatus(result.windowStatus ?? null);
    if (Object.hasOwn(result, 'inheritedWindowConfig')) setInheritedWindowConfig(result.inheritedWindowConfig ?? null);
    if (!Object.hasOwn(result, 'inheritedPolicyConfig')) return inheritedPolicyConfig;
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
    t, loadState, settingsSessionId, report, setStatus, setEngineActive, applyLoadedSettings,
  });

  function onProviderChange(event) {
    const next = event.target.value;
    const entry = catalog.find(item => item?.provider === next);
    setForm(prev => ({ ...prev, provider: next, model: entry?.models?.[0]?.id ?? '' }));
  }

  async function saveSettings(params, onSaved) {
    setSaving(true);
    setStatus(null);
    try {
      if (settingsSessionId) params.sessionId = settingsSessionId;
      const result = await rpc('set', params) ?? {};
      if (!loadState.mounted) return;
      const inherited = applySettingsSnapshot(result);
      const message = onSaved(result, inherited);
      setStatus({ kind: 'ok', text: t(message) });
    } catch (error) {
      if (!loadState.mounted) return;
      setStatus({ kind: 'error', text: (t('error') ?? 'Save failed: ') + (error?.message ?? error) });
    } finally {
      if (loadState.mounted) setSaving(false);
    }
  }

  function submit(clear) {
    const problem = validateSettingsForm(form, clear, t, touched, windowStatus, inheritedWindowConfig, windowBaseline);
    if (problem) {
      const errorPrefix = t('statusErrorPrefix');
      setStatus({ kind: 'error', text: problem.startsWith(errorPrefix) ? problem : `${errorPrefix}${problem}` });
      return;
    }
    const params = buildSettingsRpcParams(form, touched, clear);
    return saveSettings(params, (result, inherited) => {
      if (touched.archiveWarnMb) archive.applyWarningLimit(params.archiveWarnBytes);
      if (Object.hasOwn(result, 'config')) {
        const sub = decodeServerSubset(result.config, inherited);
        setWindowBaseline(sub.baseline);
        setHasSavedModelPoliciesOverride(Boolean(sub.hasSavedModelPoliciesOverride));
        setForm(prev => ({ ...prev, ...sub.values, maxTokens: String(result.config?.maxTokens ?? '') }));
        setTouched(prev => ({ ...prev, ...sub.touched }));
      }
      if (clear) setForm(prev => ({ ...prev, provider: '', model: '', maxTokens: '' }));
      return clear ? 'cleared' : 'saved';
    });
  }

  function clearAdvancedOverrides() {
    return saveSettings({ clear: ['advancedOverrides'] }, () => {
      setForm(prev => ({ ...prev, advancedOverridesText: '' }));
      setTouched(prev => ({ ...prev, advancedOverrides: false }));
      return 'saved';
    });
  }

  function clearPolicyOverride(key) {
    if (key !== 'cachePreservePrefix') return;
    return saveSettings({ clear: [key] }, (result, inherited) => {
      const sub = decodeServerSubset(result.config, inherited);
      setForm(prev => ({ ...prev, [key]: sub.values[key] }));
      setTouched(prev => ({ ...prev, [key]: false }));
      return 'cachePreservePrefixCleared';
    });
  }

  function clearWindowOverrides() {
    const clearedForm = { ...form, windowFallback: '', windowProviderMap: '' };
    const clearedTouched = { ...touched, windowFallback: true, windowProviderMap: true, advancedOverrides: false };
    const clearGuard = evaluateWindowBudgetClient(
      clearedForm,
      clearedTouched,
      windowStatus,
      inheritedWindowConfig,
      windowBaseline,
    );
    if (clearGuard && clearGuard.shouldBlock) {
      setStatus({
        kind: 'error',
        text: formatTemplate(t('windowBudgetExhaustedError'), {
          budget: clearGuard.effectiveBudget,
          window: clearGuard.window,
          reserved: clearGuard.effectiveReserved,
        }),
      });
      return;
    }
    return saveSettings({ clear: ['windowProviderMap', 'windowFallback'] }, () => {
      setWindowBaseline({ windowFallback: '', windowProviderMap: {} });
      setForm(prev => ({ ...prev, windowFallback: '', windowProviderMap: '' }));
      setTouched(prev => ({ ...prev, windowFallback: false, windowProviderMap: false }));
      return 'windowOverridesCleared';
    });
  }

  function resetWindowLock() {
    if (!settingsSessionId) return;
    setSaving(true);
    setStatus(null);
    return rpc('reset-window', { sessionId: settingsSessionId })
      .then(result => {
        if (!loadState.mounted) return;
        if (result && Object.hasOwn(result, 'windowStatus')) setWindowStatus(result.windowStatus ?? null);
        setStatus({ kind: 'ok', text: t(result?.cleared ? 'windowResetLockDone' : 'windowResetLockEmpty') });
      })
      .catch(error => {
        if (!loadState.mounted) return;
        setStatus({ kind: 'error', text: formatTemplate(t('windowResetLockFailed'), { error: error?.message ?? String(error) }) });
      })
      .finally(() => {
        if (loadState.mounted) setSaving(false);
      });
  }

  function resetModelPolicies() {
    return saveSettings({ clear: ['modelPolicies'] }, (result, inherited) => {
      setHasSavedModelPoliciesOverride(false);
      setForm(prev => ({ ...prev, modelPoliciesRows: decodeModelPoliciesRows(inherited?.modelPolicies) }));
      setTouched(prev => ({ ...prev, modelPoliciesRows: false }));
      return 'saved';
    });
  }

  return {
    t, loading, loadFailed, saving, form, touched, presets, catalog, catalogError,
    status, biliConflict, engineActive, ...report.controls, ...archive.controls,
    windowStatus, inheritedWindowConfig, inheritedPolicyConfig, windowBaseline, settingsSessionId,
    hasSavedModelPoliciesOverride,
    onClearWindowOverrides: () => void clearWindowOverrides(),
    onResetWindowLock: () => void resetWindowLock(),
    onChangeModelPolicies: rows => updateField('modelPoliciesRows', rows),
    onResetModelPolicies: () => void resetModelPolicies(),
    onClearPolicyOverride: key => void clearPolicyOverride(key),
    onClearAdvancedOverrides: () => void clearAdvancedOverrides(),
    onProviderChange, onApplyPreset: applyExperiencePreset, updateField,
    onSubmit: clear => void submit(clear),
    onReload: () => void reload(),
  };
}

/** Register each DSH slot independently so an unavailable slot cannot blank the others. */
export function apply(ctx) {
  const fallback = key => dictionaries.zh[key] ?? key;
  let t = fallback;
  try {
    if (typeof ctx.locale?.register === 'function') {
      ctx.effect?.(() => ctx.locale.register(NS, dictionaries), 'compaction-weave: settings locale');
    }
    if (typeof ctx.locale?.bind === 'function') t = ctx.locale.bind(NS);
    setClientLocale(t('nav') === 'Compaction' ? 'en' : 'zh');
  } catch (error) {
    console.warn('[dsh-compaction-weave] settings locale unavailable:', error?.message ?? error);
  }

  function Section(props) {
    setClientLocale(t('nav') === 'Compaction' ? 'en' : 'zh');
    return renderSettingsSectionBody(useSettingsSection(t, props));
  }

  // Fallback for compositions whose main Settings shell is unavailable or
  // does not project late settings.section registrations: the same form is
  // also reachable from Plugins -> dsh-compaction-weave.
  function PluginSection(props) {
    const subject = props?.subject;
    const pkg = subject?.pkg;
    const name = typeof pkg === 'string' ? pkg : pkg?.name;
    if (subject?.kind !== 'bundle' || name !== 'dsh-compaction-weave') return null;
    return typeof props?.sessionId === 'string' && props.sessionId
      ? h(Section, { sessionId: props.sessionId })
      : h(Section);
  }

  try {
    ctx.slots.inject('settings.section', () =>
      ctx.slots.register(
        { name: 'settings.section', id: PAGE_ID, order: 5, label: () => t('nav'), locale: NS },
        Section,
      ),
    );
  } catch (error) {
    console.warn('[dsh-compaction-weave] settings.section unavailable:', error?.message ?? error);
  }

  const CompactionProgressCard = createCompactionProgressCard(key => {
    setClientLocale(t('nav') === 'Compaction' ? 'en' : 'zh');
    return t(key);
  });
  try {
    ctx.slots.inject('conversation.input.dock', () =>
      ctx.slots.register(
        { name: 'conversation.input.dock', id: 'compaction-weave-progress', order: 3, locale: NS },
        CompactionProgressCard,
      ),
    );
  } catch (error) {
    console.warn('[dsh-compaction-weave] composer progress card unavailable:', error?.message ?? error);
  }

  try {
    ctx.slots.inject('plugins.detail.section', () =>
      ctx.slots.register(
        { name: 'plugins.detail.section', id: PAGE_ID, order: 10, label: () => t('nav'), locale: NS },
        PluginSection,
      ),
    );
  } catch (error) {
    console.warn('[dsh-compaction-weave] plugins.detail.section unavailable:', error?.message ?? error);
  }
}

export const inject = ['slots', 'locale'];
export default { apply, inject };
