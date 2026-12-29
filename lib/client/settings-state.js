// Decode settings, validate edits and build partial RPC updates.
// No React or persistence. Untouched inherited values must stay inherited.
// Use the same lock projection as the host when previewing the message budget.

import {
  MB, SERVER_SYNC_DEFAULTS, IDLE_PRESETS, INITIAL_SETTINGS_FORM,
  FIELD_PARAM_SPECS,
} from './constants.js';
import {
  SUMMARY_REASONING_EFFORTS, SESSION_MEMORY_MODES, AUDIT_COVERAGE_SCOPES, MAX_WINDOW_PROVIDER_MAP_KEY_CHARS,
  MIN_WINDOW_FALLBACK, MAX_WINDOW_FALLBACK, MIN_WINDOW_PROVIDER_MAP_TOKENS, MAX_WINDOW_PROVIDER_MAP_TOKENS,
  MAX_WINDOW_PROVIDER_MAP_ENTRIES,
  PRESSURE_BREAKER_ACTIONS, MIN_LARGE_WINDOW_SOFT_CAP_TOKENS,
  MAX_LARGE_WINDOW_SOFT_CAP_TOKENS, MAX_IDLE_COMPACTION_MINUTES,
  getAdvancedOverrideSpec,
} from '../settings-schema.js';
import { formatTemplate } from './rpc.js';
import { evaluateWindowBudgetGuard } from '../window.js';
import {
  DEFAULT_CONFIG, isValidProviderMapKey, resolveEffectiveMinimumReductionRatio, validateAdvancedOverrides,
} from '../config.js';
import { decodeModelPoliciesRows, parseAndValidateModelPolicyRows } from './model-policies-editor.js';

export function extractWindowBaseline(cfg) {
  const rawWf = cfg?.windowFallback;
  const wf = Number.isInteger(rawWf) && parseWindowFallbackInput(rawWf).ok ? String(rawWf) : '';
  const rawWpm = cfg?.windowProviderMap;
  const wpm = rawWpm && typeof rawWpm === 'object' && !Array.isArray(rawWpm) ? { ...rawWpm } : {};
  return { windowFallback: wf, windowProviderMap: wpm };
}

function decodeMbSetting(rawBytes, defaultMb) {
  if (Number.isInteger(rawBytes) && rawBytes >= 0) {
    const mb = rawBytes === 0 ? 0 : Math.max(1, Math.round(rawBytes / MB));
    return { value: String(mb), touched: rawBytes === 0 || rawBytes % MB === 0 };
  }
  return { value: String(defaultMb), touched: false };
}

/** Decode the hot fields returned after a save, preserving unrounded ratios. */
export function decodeServerSubset(config, inheritedPolicyConfig = null) {
  const values = {};
  const touched = {};
  for (const [key, fallback] of SERVER_SYNC_DEFAULTS) {
    const hasVal = typeof config?.[key] === 'boolean';
    values[key] = hasVal ? config[key] : (inheritedPolicyConfig?.[key] ?? fallback);
    touched[key] = hasVal;
  }
  const inheritedCachePreservePrefix =
    typeof inheritedPolicyConfig?.cachePreservePrefix === 'boolean'
      ? inheritedPolicyConfig.cachePreservePrefix
      : true;
  const hasCachePreservePrefix = typeof config?.cachePreservePrefix === 'boolean';
  values.cachePreservePrefix = hasCachePreservePrefix
    ? config.cachePreservePrefix
    : inheritedCachePreservePrefix;
  touched.cachePreservePrefix = hasCachePreservePrefix;
  const hasRawMode = SESSION_MEMORY_MODES.includes(config?.sessionMemoryMode);
  const hasLegacySm = typeof config?.sessionMemoryEnabled === 'boolean';
  values.sessionMemoryMode = hasRawMode
    ? config.sessionMemoryMode
    : (hasLegacySm ? (config.sessionMemoryEnabled ? 'continuous' : 'off') : (inheritedPolicyConfig?.sessionMemoryMode ?? 'jit'));
  touched.sessionMemoryMode = hasRawMode || hasLegacySm;
  const rawCalls = config?.sessionMemoryMaxCallsPerSession;
  const hasCalls = Number.isInteger(rawCalls) && rawCalls >= 1 && rawCalls <= 100;
  values.sessionMemoryMaxCalls = String(hasCalls ? rawCalls : (inheritedPolicyConfig?.sessionMemoryMaxCallsPerSession ?? 8));
  touched.sessionMemoryMaxCalls = hasCalls;

  const warnDecoded = decodeMbSetting(config?.archiveWarnBytes, 512);
  values.archiveWarnMb = config?.archiveWarnBytes == null
    ? decodeMbSetting(inheritedPolicyConfig?.archiveWarnBytes, 512).value : warnDecoded.value;
  touched.archiveWarnMb = warnDecoded.touched;

  const imgMbDecoded = decodeMbSetting(config?.maxVisibleAttachmentBytes, 16);
  values.maxVisibleAttachmentMb = config?.maxVisibleAttachmentBytes == null
    ? decodeMbSetting(inheritedPolicyConfig?.maxVisibleAttachmentBytes, 16).value : imgMbDecoded.value;
  touched.maxVisibleAttachmentMb = imgMbDecoded.touched;

  const rawImgCount = config?.maxVisibleImages;
  const hasImgCount = Number.isInteger(rawImgCount) && rawImgCount >= 0 && rawImgCount <= 500;
  values.maxVisibleImagesCount = String(hasImgCount ? rawImgCount : (inheritedPolicyConfig?.maxVisibleImages ?? 24));
  touched.maxVisibleImagesCount = hasImgCount;

  const rawCjkWeight = config?.summaryCjkTokensPerChar;
  const hasCjkWeight =
    typeof rawCjkWeight === 'number' &&
    Number.isFinite(rawCjkWeight) &&
    rawCjkWeight >= 0.5 &&
    rawCjkWeight <= 1.5;
  values.summaryCjkTokensPerChar = String(hasCjkWeight ? Math.round(rawCjkWeight * 100) / 100 : (inheritedPolicyConfig?.summaryCjkTokensPerChar ?? 0.75));
  touched.summaryCjkTokensPerChar = hasCjkWeight;

  const hasCoverageScope = AUDIT_COVERAGE_SCOPES.includes(config?.auditCoverageScope);
  values.auditCoverageScope = hasCoverageScope ? config.auditCoverageScope : (inheritedPolicyConfig?.auditCoverageScope ?? 'recent');
  touched.auditCoverageScope = hasCoverageScope;

  const hasExcludeGlobs = Array.isArray(config?.postCompactReinjectExcludeGlobs);
  values.postCompactReinjectExcludeGlobs = hasExcludeGlobs
    ? config.postCompactReinjectExcludeGlobs.join('\n')
    : '';
  // A literal comma is valid in an RPC path. Only parse the display text
  // after a user edit, otherwise the server keeps its original array.
  touched.postCompactReinjectExcludeGlobs = false;

  const rawOverrides = config?.postCompactReinjectWorkspaceOverrides;
  const hasWorkspaceOverrides = Boolean(rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides));
  values.postCompactReinjectWorkspaceOverrides = hasWorkspaceOverrides
    ? Object.entries(rawOverrides).map(([k, v]) => `${k}=${v}`).join('\n')
    : '';
  touched.postCompactReinjectWorkspaceOverrides = hasWorkspaceOverrides;

  const cap = config?.largeWindowSoftCapTokens;
  values.softCapMode = cap == null ? 'default' : cap === 0 ? 'off' : 'custom';
  values.softCapCustom = cap > 0 ? String(cap) : '';
  touched.softCapMode = false;
  touched.softCapCustom = false;

  values.loadedMinimumReductionRatio = config?.minimumReductionRatio ?? null;
  values.minimumReductionRatio = values.loadedMinimumReductionRatio == null
    ? null
    : Math.round(values.loadedMinimumReductionRatio * 100);
  touched.minimumReductionRatio = false;

  const baseline = extractWindowBaseline(config);
  values.windowFallback = baseline.windowFallback;
  touched.windowFallback = Boolean(baseline.windowFallback);

  const entries = Object.entries(baseline.windowProviderMap);
  values.windowProviderMap = entries.map(([key, value]) => key + '=' + value).join('\n');
  touched.windowProviderMap = Boolean(config?.windowProviderMap && typeof config.windowProviderMap === 'object' && !Array.isArray(config.windowProviderMap));

  const hasAboveAdapter = typeof config?.allowWindowMapAboveAdapter === 'boolean';
  values.allowWindowMapAboveAdapter = hasAboveAdapter
    ? config.allowWindowMapAboveAdapter
    : (inheritedPolicyConfig?.allowWindowMapAboveAdapter ?? false);
  touched.allowWindowMapAboveAdapter = hasAboveAdapter;

  const hasModelPolicies = Array.isArray(config?.modelPolicies);
  values.modelPoliciesRows = hasModelPolicies
    ? decodeModelPoliciesRows(config.modelPolicies)
    : decodeModelPoliciesRows(inheritedPolicyConfig?.modelPolicies);
  // Keep saved policies untouched until the user edits, adds, removes, or resets rows.
  touched.modelPoliciesRows = false;
  const advanced = config?.advancedOverrides;
  values.advancedOverridesText = advanced && Object.keys(advanced).length ? JSON.stringify(advanced, null, 2) : '';
  touched.advancedOverrides = false;

  return { values, touched, baseline, hasSavedModelPoliciesOverride: hasModelPolicies };
}

function parseWindowFallbackInput(rawText) {
  const text = String(rawText ?? '').trim();
  if (text === '') return { ok: true, empty: true, value: null };
  if (!/^\d+$/.test(text)) return { ok: false, empty: false, value: null };
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < MIN_WINDOW_FALLBACK || n > MAX_WINDOW_FALLBACK) return { ok: false, empty: false, value: null };
  return { ok: true, empty: false, value: n };
}

function tryParseSettingsObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function parseWindowProviderMapInput(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return { ok: true, empty: true, value: null };
  const out = {};
  const addEntry = (rawKey, rawVal) => {
    if (!isValidProviderMapKey(rawKey) || rawKey.length > MAX_WINDOW_PROVIDER_MAP_KEY_CHARS) return false;
    const val = typeof rawVal === 'number'
      ? rawVal
      : (typeof rawVal === 'string' && /^\d+$/.test(rawVal.trim()) ? Number(rawVal.trim()) : NaN);
    if (!Number.isSafeInteger(val) || val < MIN_WINDOW_PROVIDER_MAP_TOKENS || val > MAX_WINDOW_PROVIDER_MAP_TOKENS) return false;
    out[rawKey] = val;
    return true;
  };
  if (text.startsWith('{')) {
    const parsed = tryParseSettingsObject(text);
    if (!parsed) return { ok: false, empty: false, value: null };
    const entries = Object.entries(parsed);
    if (entries.length > MAX_WINDOW_PROVIDER_MAP_ENTRIES) return { ok: false, empty: false, value: null };
    for (const [k, v] of entries) {
      if (!addEntry(k, v)) return { ok: false, empty: false, value: null };
    }
    return Object.keys(out).length === 0 ? { ok: true, empty: true, value: null } : { ok: true, empty: false, value: out };
  }
  const lines = text.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
  if (lines.length > MAX_WINDOW_PROVIDER_MAP_ENTRIES) return { ok: false, empty: false, value: null };
  for (const line of lines) {
    const eq = line.lastIndexOf('=');
    if (eq <= 0) return { ok: false, empty: false, value: null };
    const rawKey = line.slice(0, eq);
    const rawVal = line.slice(eq + 1);
    if (!addEntry(rawKey, rawVal)) return { ok: false, empty: false, value: null };
  }
  return Object.keys(out).length === 0 ? { ok: true, empty: true, value: null } : { ok: true, empty: false, value: out };
}

function parseReinjectExcludeGlobsInput(rawText) {
  const text = String(rawText ?? '');
  if (!text.trim()) return [];
  const seen = new Set();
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
  const text = String(rawText ?? '').trim();
  if (!text) return { ok: true, value: {} };
  const normalizeEntry = (rawKey, rawVal) => {
    if (typeof rawKey !== 'string' || typeof rawVal !== 'boolean' || rawKey.includes('\0')) return null;
    let k = rawKey.trim().replace(/[\\/]+/g, '/');
    if (k.length > 1 && !/^[A-Za-z]:\/$/.test(k)) k = k.replace(/\/+$/, '');
    if (!k || k.length > 512) return null;
    return [k, rawVal];
  };
  const out = {};
  if (text.startsWith('{')) {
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
  const lines = text.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
  if (lines.length > 64) return { ok: false, value: null };
  for (const line of lines) {
    const eq = line.lastIndexOf('=');
    if (eq <= 0) return { ok: false, value: null };
    const rawKey = line.slice(0, eq);
    const rawBool = line.slice(eq + 1).trim().toLowerCase();
    if (rawBool !== 'true' && rawBool !== 'false') return { ok: false, value: null };
    const norm = normalizeEntry(rawKey, rawBool === 'true');
    if (!norm) return { ok: false, value: null };
    out[norm[0]] = norm[1];
  }
  if (Object.keys(out).length > 64) return { ok: false, value: null };
  return { ok: true, value: out };
}

/** Decode a full get response. Only explicit settings become overrides on save. */
export function decodeFullLoadedConfig(prevForm, config, inheritedPolicyConfig = null, prevTouched = {}) {
  const sub = decodeServerSubset(config, inheritedPolicyConfig);
  if (prevTouched.advancedOverrides) {
    sub.values.advancedOverridesText = prevForm.advancedOverridesText;
    sub.touched.advancedOverrides = true;
  }
  const idle = String(config?.idleCompactionMinutes ?? inheritedPolicyConfig?.idleCompactionMinutes ?? 0);
  const isPresetIdle = IDLE_PRESETS.includes(idle);
  const hasBreaker = PRESSURE_BREAKER_ACTIONS.includes(config?.pressureBreakerAction);
  const hasReinject = typeof config?.postCompactReinjectEnabled === 'boolean';
  const hasConcurrency = Number.isInteger(config?.summaryConcurrency) && config.summaryConcurrency >= 1 && config.summaryConcurrency <= 6;
  const hasReasoning = SUMMARY_REASONING_EFFORTS.includes(config?.summaryReasoningEffort);

  const nextForm = {
    ...(config ? prevForm : INITIAL_SETTINGS_FORM),
    ...sub.values,
    idlePreset: isPresetIdle ? idle : 'custom',
    idleCustomMinutes: isPresetIdle ? '' : idle,
    pressureBreakerAction: hasBreaker ? config.pressureBreakerAction : (inheritedPolicyConfig?.pressureBreakerAction ?? 'confirm'),
    postCompactReinjectEnabled: hasReinject ? config.postCompactReinjectEnabled : (inheritedPolicyConfig?.postCompactReinjectEnabled ?? true),
    summaryConcurrency: String(hasConcurrency ? config.summaryConcurrency : (inheritedPolicyConfig?.summaryConcurrency ?? 2)),
    summaryReasoningEffort: hasReasoning ? config.summaryReasoningEffort : (inheritedPolicyConfig?.summaryReasoningEffort ?? 'auto'),
  };
  nextForm.retryCount = String(config?.summaryRetryCount ?? inheritedPolicyConfig?.summaryRetryCount ?? 2);
  nextForm.retryDelay = String((config?.summaryRetryDelayMs ?? inheritedPolicyConfig?.summaryRetryDelayMs ?? 1000) / 1000);
  nextForm.summaryTimeout = String((config?.summaryTimeoutMs ?? inheritedPolicyConfig?.summaryTimeoutMs ?? 180000) / 1000);
  nextForm.provider = config?.provider ?? '';
  nextForm.model = config?.model ?? '';
  nextForm.maxTokens = config?.maxTokens === null || config?.maxTokens === undefined ? '' : String(config.maxTokens);
  nextForm.loadedThresholdRatio = typeof config?.thresholdRatio === 'number' ? config.thresholdRatio : null;
  nextForm.thresholdRatio = Math.round((nextForm.loadedThresholdRatio ?? inheritedPolicyConfig?.thresholdRatio ?? 0.8) * 100);
  const nextTouched = {
    ...sub.touched,
    pressureBreakerAction: hasBreaker,
    postCompactReinjectEnabled: hasReinject,
    summaryConcurrency: hasConcurrency,
    summaryReasoningEffort: hasReasoning,
  };
  return { form: nextForm, touched: nextTouched, baseline: sub.baseline, hasSavedModelPoliciesOverride: sub.hasSavedModelPoliciesOverride };
}

function isValidIntFieldText(rawText, min, max, requireDigitsOnly) {
  const text = String(rawText ?? '').trim();
  if (text === '') return false;
  if (requireDigitsOnly && !/^\d+$/.test(text)) return false;
  const n = Number(text);
  return Number.isInteger(n) && n >= min && n <= max;
}

function stableMapSignatureClient(mapObj) {
  if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return '';
  return Object.keys(mapObj)
    .sort()
    .map(k => `${k}=${mapObj[k]}`)
    .join('\n');
}

export function resolveWindowDefaults(inheritedWindowConfig, ws) {
  const inh = inheritedWindowConfig && typeof inheritedWindowConfig === 'object' ? inheritedWindowConfig : {};
  const inhMap = inh.windowProviderMap && typeof inh.windowProviderMap === 'object' && !Array.isArray(inh.windowProviderMap)
    ? inh.windowProviderMap
    : {};
  const inhFallback = Number.isInteger(inh.windowFallback)
    ? inh.windowFallback
    : (Number.isInteger(inh.defaultWindowFallback) ? inh.defaultWindowFallback : DEFAULT_CONFIG.windowFallback);
  const clampMin = Number.isInteger(inh.windowClampMin)
    ? inh.windowClampMin
    : (Number.isInteger(ws?.windowClampMin) ? ws.windowClampMin : DEFAULT_CONFIG.windowClampMin);
  return { inhMap, inhFallback, clampMin, explicitFallback: Number.isInteger(inh.windowFallback) };
}

/** Return a preview or null if the host did not report a usable reserve. */
export function evaluateWindowBudgetClient(form, touched, windowStatus, inheritedWindowConfig, windowBaseline = null) {
  const ws = windowStatus && typeof windowStatus === 'object' ? windowStatus : null;
  const rawReserved = ws?.reservedCompletionTokens;
  if (typeof rawReserved !== 'number' || !Number.isFinite(rawReserved) || rawReserved < 0) {
    return null;
  }
  const wf = parseWindowFallbackInput(form?.windowFallback);
  const wpm = parseWindowProviderMapInput(form?.windowProviderMap);
  if (!wf.ok || !wpm.ok) return null;
  const { inhMap, inhFallback, clampMin } = resolveWindowDefaults(inheritedWindowConfig, ws);
  const baseClamp = ws.windowClampMin ?? clampMin;
  const draft = touched?.advancedOverrides ? parseAdvancedOverridesText(form.advancedOverridesText) : null;
  const candidateClamp = draft?.ok ? draft.value.windowClampMin ?? clampMin : baseClamp;

  const baseMapOverride =
    windowBaseline?.windowProviderMap && typeof windowBaseline.windowProviderMap === 'object'
      ? windowBaseline.windowProviderMap
      : {};
  const hasBaseWf = typeof windowBaseline?.windowFallback === 'string' && /^\d+$/.test(windowBaseline.windowFallback);
  const baseFallback = hasBaseWf ? Number(windowBaseline.windowFallback) : inhFallback;
  const baseMap = { ...inhMap, ...baseMapOverride };

  const candidateMapOverride = touched?.windowProviderMap
    ? (wpm.empty ? {} : (wpm.value ?? {}))
    : baseMapOverride;
  const candidateMap = { ...inhMap, ...candidateMapOverride };
  const explicitFallback = Boolean(touched?.windowFallback && !wf.empty && Number.isInteger(wf.value));
  const candidateFallback = touched?.windowFallback
    ? (wf.empty ? inhFallback : wf.value)
    : baseFallback;

  const wfTextNow = wf.empty ? '' : String(wf.value);
  const wfEdited = windowBaseline
    ? (Boolean(touched?.windowFallback) && wfTextNow !== String(windowBaseline.windowFallback ?? ''))
    : explicitFallback;
  const wpmEdited = windowBaseline
    ? (Boolean(touched?.windowProviderMap) && stableMapSignatureClient(candidateMapOverride) !== stableMapSignatureClient(baseMapOverride))
    : Boolean(touched?.windowProviderMap && !wpm.empty && wpm.value);
  const editedWindowFields = wfEdited || wpmEdited || candidateClamp !== baseClamp;

  // The public lock omits route fields. Only the server saw the original record.
  const previous = ws.lockedEntry;
  const lockedEntry = previous?.trusted === null && ws.trusted === false
    ? { ...previous, trusted: false }
    : previous;
  const baseArgs = {
    provider: ws.provider,
    model: ws.model,
    liveAdapterWindow: ws.liveAdapterWindow,
    adapterWindow: ws.adapterWindow,
    rawReserved,
    clampMin: baseClamp,
    lockedEntry,
    allowWindowMapAboveAdapter: Boolean(form?.allowWindowMapAboveAdapter),
  };
  const beforeGuard = windowBaseline
    ? evaluateWindowBudgetGuard({ ...baseArgs, effectiveFallback: baseFallback, effectiveMap: baseMap })
    : null;
  const afterGuard = evaluateWindowBudgetGuard({
    ...baseArgs, clampMin: candidateClamp, effectiveFallback: candidateFallback, effectiveMap: candidateMap,
  });
  if (!afterGuard) return null;

  const routeChanged = ['matchedKey', 'matchedValue', 'window', 'effectiveReserved', 'effectiveBudget']
    .some(key => beforeGuard?.[key] !== afterGuard[key]);
  const affectsActiveRoute = (afterGuard.targetKind === 'fallback' && candidateFallback !== baseFallback) || routeChanged;
  return {
    ...afterGuard,
    wfEdited,
    wpmEdited,
    editedWindowFields,
    affectsActiveRoute,
    shouldBlock: Boolean(editedWindowFields && affectsActiveRoute && afterGuard.effectiveBudget <= 0),
  };
}

function parseSoftCapInput(form) {
  if (form.softCapMode === 'default') return null;
  if (form.softCapMode === 'off') return 0;
  if (form.softCapMode !== 'custom' || !isValidIntFieldText(
    form.softCapCustom, MIN_LARGE_WINDOW_SOFT_CAP_TOKENS, MAX_LARGE_WINDOW_SOFT_CAP_TOKENS, true,
  )) return NaN;
  return Number(form.softCapCustom);
}

// A null draft follows the policy. A slider edit always replaces it with a number.
export function resolveReductionPercent(form, inheritedPolicyConfig, windowStatus) {
  if (form.minimumReductionRatio != null) return form.minimumReductionRatio;
  const inherited = inheritedPolicyConfig?.minimumReductionRatio;
  if (inherited != null) return Math.round(inherited * 100);
  const safetyWindow = windowStatus?.safetyWindow ?? windowStatus?.window ?? 0;
  const ratio = resolveEffectiveMinimumReductionRatio(null, { safetyWindow });
  return Math.round(ratio * 100);
}

function parseAdvancedOverridesText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: true, value: {} };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'ADVANCED_JSON_SYNTAX' };
  }
  return validateAdvancedOverrides(parsed);
}

export function describeOverrideType(spec) {
  let type = spec.type;
  if (spec.values) type += ' ' + spec.values.map(value => JSON.stringify(value)).join(' | ');
  else if (spec.max !== undefined) type += ` [${spec.min}, ${spec.max}]`;
  else if (spec.min !== undefined) type += ` ≥ ${spec.min}`;
  return spec.nullable ? type + ' | null' : type;
}

export function advancedOverridesError(text, t) {
  const verdict = parseAdvancedOverridesText(text);
  if (verdict.ok) return null;
  const spec = getAdvancedOverrideSpec(verdict.key);
  const prefix = verdict.key === undefined ? '' : `${verdict.key} · `;
  return prefix + t(verdict.code) + (spec ? ' ' + describeOverrideType(spec) : '');
}

/** Return a localized validation error, or null for a valid draft. */
export function validateSettingsForm(form, clear, t, touched, windowStatus = null, inheritedWindowConfig = null, windowBaseline = null) {
  if (touched.advancedOverrides || form.advancedOverridesText) {
    const error = advancedOverridesError(form.advancedOverridesText, t);
    if (error) return error;
  }
  const idleText = String(form.idlePreset === 'custom' ? form.idleCustomMinutes : form.idlePreset).trim();
  if (
    !isValidIntFieldText(idleText, form.idlePreset === 'custom' ? 1 : 0, MAX_IDLE_COMPACTION_MINUTES, true) ||
    (form.idlePreset !== 'custom' && !IDLE_PRESETS.includes(form.idlePreset))
  ) return t('idleRange');
  if (!isValidIntFieldText(form.retryCount, 0, 4, true)) return t('retryCountRange');
  const retryDelayText = String(form.retryDelay).trim();
  const delay = /^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(retryDelayText)
    ? Math.round(Number(retryDelayText) * 1000)
    : NaN;
  if (!Number.isInteger(delay) || delay < 0 || delay > 30000) return t('retryDelayRange');
  const timeoutText = String(form.summaryTimeout).trim();
  const timeout = /^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(timeoutText)
    ? Math.round(Number(timeoutText) * 1000)
    : NaN;
  if (timeoutText === '' || !Number.isInteger(timeout) || timeout < 5000 || timeout > 3600000) return t('summaryTimeoutRange');
  if (!isValidIntFieldText(form.summaryConcurrency, 1, 6, true)) return t('concurrencyRange');
  if (!isValidIntFieldText(form.sessionMemoryMaxCalls, 1, 100, true)) return t('sessionMemoryMaxCallsRange');
  if (!isValidIntFieldText(form.archiveWarnMb, 0, 102400, true)) return t('archiveWarnMbRange');
  if (!isValidIntFieldText(form.maxVisibleAttachmentMb, 0, 1024, true)) return t('maxVisibleAttachmentMbRange');
  if (!isValidIntFieldText(form.maxVisibleImagesCount, 0, 500, true)) return t('maxVisibleImagesRange');
  if (!SUMMARY_REASONING_EFFORTS.includes(form.summaryReasoningEffort)) return t('reasoningEffortRange');
  const cjkWeightText = String(form.summaryCjkTokensPerChar ?? '').trim();
  const cjkWeightNum = Number(cjkWeightText);
  if (cjkWeightText === '' || !Number.isFinite(cjkWeightNum) || cjkWeightNum < 0.5 || cjkWeightNum > 1.5) {
    return t('summaryCjkTokensPerCharRange');
  }
  if (!AUDIT_COVERAGE_SCOPES.includes(form.auditCoverageScope)) return t('auditCoverageScopeRange');
  const excludeGlobs = touched.postCompactReinjectExcludeGlobs ? parseReinjectExcludeGlobsInput(form.postCompactReinjectExcludeGlobs) : [];
  if (excludeGlobs.length > 64 || excludeGlobs.some((g) => g.length > 256 || g.includes('\0'))) {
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
        reserved: budgetGuard.effectiveReserved,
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
  if (!clear && (p === '') !== (m === '')) return t('pair');
  // Engine rows may use a wider range. Validate only the values we will send.
  if ((touched.thresholdRatio || form.loadedThresholdRatio != null) &&
      (!Number.isInteger(form.thresholdRatio) || form.thresholdRatio < 50 || form.thresholdRatio > 95)) return t('triggerRange');
  if (form.minimumReductionRatio !== null && (touched.minimumReductionRatio || form.loadedMinimumReductionRatio != null) &&
      (!Number.isInteger(form.minimumReductionRatio) || form.minimumReductionRatio < 5 || form.minimumReductionRatio > 90)) return t('reductionRange');
  const v = form.maxTokens.trim();
  if (!clear && v !== '' && !isValidIntFieldText(v, 1, 1_000_000, true)) return t('badMax');
  return null;
}

// Re-injection transforms depend on the form parsers. Keep the leaf descriptors free of imports back to this module.
const TOUCHED_SUBMIT_SPECS = Object.freeze([
  ...FIELD_PARAM_SPECS,
  ['postCompactReinjectExcludeGlobs', 'postCompactReinjectExcludeGlobs', parseReinjectExcludeGlobsInput],
  ['postCompactReinjectWorkspaceOverrides', 'postCompactReinjectWorkspaceOverrides',
    value => parseReinjectWorkspaceOverridesInput(value).value ?? {}],
]);

/** Build a partial set request. Only the edited slider may round a loaded fractional percentage. */
export function buildSettingsRpcParams(form, touched, clear) {
  const params = {
    provider: clear ? '' : form.provider.trim(),
    model: clear ? '' : form.model.trim(),
    maxTokens: clear || form.maxTokens.trim() === '' ? null : Number(form.maxTokens),
  };
  const clearKeys = [];
  if (touched.advancedOverrides) {
    const overrides = parseAdvancedOverridesText(form.advancedOverridesText);
    if (overrides.ok && Object.keys(overrides.value).length) params.advancedOverrides = overrides.value;
    else if (overrides.ok) clearKeys.push('advancedOverrides');
  }
  if (touched.thresholdRatio || form.loadedThresholdRatio != null) {
    params.thresholdRatio = touched.thresholdRatio ? form.thresholdRatio / 100 : form.loadedThresholdRatio;
  }
  if (touched.minimumReductionRatio && form.minimumReductionRatio === null) {
    clearKeys.push('minimumReductionRatio');
  } else if (touched.minimumReductionRatio || form.loadedMinimumReductionRatio != null) {
    params.minimumReductionRatio = touched.minimumReductionRatio
      ? form.minimumReductionRatio / 100 : form.loadedMinimumReductionRatio;
  }
  if (touched.softCapMode || touched.softCapCustom) {
    const cap = parseSoftCapInput(form);
    if (cap === null) clearKeys.push('largeWindowSoftCapTokens');
    else if (Number.isInteger(cap)) params.largeWindowSoftCapTokens = cap;
  }
  if (touched.retryCount) params.summaryRetryCount = Number(form.retryCount);
  if (touched.retryDelay) params.summaryRetryDelayMs = Math.round(Number(String(form.retryDelay).trim()) * 1000);
  if (touched.summaryTimeout) params.summaryTimeoutMs = Math.round(Number(String(form.summaryTimeout).trim()) * 1000);
  if (touched.idlePreset || touched.idleCustomMinutes) {
    params.idleCompactionMinutes = Number(form.idlePreset === 'custom' ? form.idleCustomMinutes : form.idlePreset);
  }
  for (const [formKey, paramKey, transform] of TOUCHED_SUBMIT_SPECS) {
    if (touched[formKey]) params[paramKey] = transform(form[formKey]);
  }
  if (touched.sessionMemoryMode) {
    params.sessionMemoryEnabled = form.sessionMemoryMode !== 'off';
  }
  if (touched.windowFallback) {
    const wf = parseWindowFallbackInput(form.windowFallback);
    if (wf.ok && !wf.empty) params.windowFallback = wf.value;
    else if (wf.ok && wf.empty) clearKeys.push('windowFallback');
  }
  if (touched.windowProviderMap) {
    const wpm = parseWindowProviderMapInput(form.windowProviderMap);
    if (wpm.ok && !wpm.empty) params.windowProviderMap = wpm.value;
    else if (wpm.ok && wpm.empty) clearKeys.push('windowProviderMap');
  }
  if (touched.modelPoliciesRows) {
    const mp = parseAndValidateModelPolicyRows(form.modelPoliciesRows, () => '');
    if (mp.ok) params.modelPolicies = mp.value;
  }
  if (clearKeys.length > 0) params.clear = clearKeys;
  return params;
}

export function buildCatalogSelectOptions(catalog, provider, model, maxTokens, t) {
  const providerOptions = [{ value: '', label: t('followSession') }];
  for (const entry of catalog) {
    const id = String(entry?.provider ?? '');
    if (id === '') continue;
    providerOptions.push({ value: id, label: entry.name && entry.name !== id ? `${entry.name} (${id})` : id });
  }
  if (provider && !providerOptions.some(option => option.value === provider)) {
    providerOptions.push({ value: provider, label: `${provider} (${t('notInCatalog')})` });
  }
  const selectedProvider = catalog.find(entry => entry?.provider === provider);
  const modelOptions = [];
  for (const entry of selectedProvider?.models ?? []) {
    const id = String(entry?.id ?? '');
    if (id === '') continue;
    modelOptions.push({ value: id, label: entry.name && entry.name !== id ? `${entry.name} (${id})` : id });
  }
  if (model && !modelOptions.some(option => option.value === model)) {
    modelOptions.push({ value: model, label: `${model} (${t('notInCatalog')})` });
  }
  const maxTokenValues = ['8192', '16384', '32768', '65536', '131072'];
  const maxOptions = [{ value: '', label: t('defaultMax') }, ...maxTokenValues.map(value => ({ value, label: value }))];
  if (maxTokens && !maxOptions.some(option => option.value === maxTokens)) {
    maxOptions.push({ value: maxTokens, label: maxTokens });
  }
  return { providerOptions, modelOptions, maxOptions };
}

export function readPresetFormValue(form, key, automaticRatio = DEFAULT_CONFIG.minimumReductionRatio) {
  if (key === 'thresholdRatio') return form.thresholdRatio / 100;
  if (key === 'minimumReductionRatio') return form.minimumReductionRatio == null ? automaticRatio : form.minimumReductionRatio / 100;
  if (key === 'summaryConcurrency') {
    const text = String(form.summaryConcurrency ?? '').trim();
    return /^\d+$/.test(text) ? Number(text) : NaN;
  }
  if (key === 'idleCompactionMinutes') {
    const text = String(form.idlePreset === 'custom' ? form.idleCustomMinutes : form.idlePreset).trim();
    return /^\d+$/.test(text) ? Number(text) : NaN;
  }
  if (key === 'sessionMemoryMaxCallsPerSession') {
    const text = String(form.sessionMemoryMaxCalls ?? '').trim();
    return /^\d+$/.test(text) ? Number(text) : NaN;
  }
  if (key === 'sessionMemoryEnabled') {
    return form.sessionMemoryMode !== 'off';
  }
  return form[key];
}

export function presetValuesEqual(a, b) {
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-6;
  }
  return a === b;
}

/** Compare a draft to a preset using the same automatic reduction as the slider. */
export function computePresetDifferences(form, preset, inheritedPolicyConfig, windowStatus) {
  if (!preset?.values || typeof preset.values !== 'object') return [];
  const automaticRatio = resolveReductionPercent({ minimumReductionRatio: null }, inheritedPolicyConfig, windowStatus) / 100;
  const differences = [];
  for (const [key, declared] of Object.entries(preset.values)) {
    const isBalancedRatio = preset.id === 'balanced' && key === 'minimumReductionRatio';
    const target = isBalancedRatio ? automaticRatio : declared;
    const value = readPresetFormValue(form, key, automaticRatio);
    const matches = presetValuesEqual(value, target);
    // On a large window, locking today's automatic percentage still changes the policy.
    const override = matches && isBalancedRatio && form.minimumReductionRatio !== null && !presetValuesEqual(target, declared);
    if (!matches || override) differences.push({ key, value, override });
  }
  return differences;
}

export function detectActivePresetId(form, presets, inheritedPolicyConfig = null, windowStatus = null) {
  if (!Array.isArray(presets) || presets.length === 0) return 'custom';
  for (const preset of presets) {
    if (!preset || !preset.values || typeof preset.values !== 'object') continue;
    if (Object.keys(preset.values).length === 0) continue;
    if (computePresetDifferences(form, preset, inheritedPolicyConfig, windowStatus).length === 0) return preset.id;
  }
  return 'custom';
}

export function formatPresetDiffChip(t, key, value, override = false) {
  let display = value;
  if (key === 'thresholdRatio' || key === 'minimumReductionRatio') {
    display = Number.isFinite(value) ? Math.round(value * 100) : '?';
  } else if (typeof value === 'boolean') {
    display = t(value ? 'presetValOn' : 'presetValOff');
  } else if (Number.isNaN(value)) {
    display = '?';
  }
  return formatTemplate(t(override ? 'presetField_minimumReductionRatioOverride' : `presetField_${key}`), { val: display });
}

export function buildPresetPatch(preset) {
  const v = preset.values;
  const formPatch = {};
  const touchedPatch = {};
  if (typeof v.thresholdRatio === 'number') {
    formPatch.thresholdRatio = Math.round(v.thresholdRatio * 100);
    touchedPatch.thresholdRatio = true;
  }
  if (typeof v.minimumReductionRatio === 'number') {
    formPatch.minimumReductionRatio = preset.id === 'balanced' ? null : Math.round(v.minimumReductionRatio * 100);
    touchedPatch.minimumReductionRatio = true;
  }
  if (Number.isInteger(v.summaryConcurrency)) {
    formPatch.summaryConcurrency = String(v.summaryConcurrency);
    touchedPatch.summaryConcurrency = true;
  }
  if (typeof v.summaryReasoningEffort === 'string') {
    formPatch.summaryReasoningEffort = v.summaryReasoningEffort;
    touchedPatch.summaryReasoningEffort = true;
  }
  if (Number.isInteger(v.idleCompactionMinutes)) {
    const idleStr = String(v.idleCompactionMinutes);
    if (IDLE_PRESETS.includes(idleStr)) {
      formPatch.idlePreset = idleStr;
      formPatch.idleCustomMinutes = '';
    } else {
      formPatch.idlePreset = 'custom';
      formPatch.idleCustomMinutes = idleStr;
    }
    touchedPatch.idlePreset = true;
    touchedPatch.idleCustomMinutes = true;
  }
  for (const boolKey of [
    'observationMaskingEnabled',
    'persistedOutputEnabled',
    'microcompactEnabled',
    'postCompactReinjectEnabled',
    'snipEnabled',
    'contextCollapseEnabled',
  ]) {
    if (typeof v[boolKey] === 'boolean') {
      formPatch[boolKey] = v[boolKey];
      touchedPatch[boolKey] = true;
    }
  }
  if (SESSION_MEMORY_MODES.includes(v.sessionMemoryMode)) {
    formPatch.sessionMemoryMode = v.sessionMemoryMode;
    touchedPatch.sessionMemoryMode = true;
  } else if (typeof v.sessionMemoryEnabled === 'boolean') {
    formPatch.sessionMemoryMode = v.sessionMemoryEnabled ? 'continuous' : 'off';
    touchedPatch.sessionMemoryMode = true;
  }
  if (Number.isInteger(v.sessionMemoryMaxCallsPerSession)) {
    formPatch.sessionMemoryMaxCalls = String(v.sessionMemoryMaxCallsPerSession);
    touchedPatch.sessionMemoryMaxCalls = true;
  }
  return { formPatch, touchedPatch };
}
