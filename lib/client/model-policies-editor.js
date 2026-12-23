// Lightweight hot-saved modelPolicies editor for Settings advanced section.
// Reuses canonical validation bounds from ../config.js; zero React imports, hooks, or I/O.

import {
  TOKEN_BORDER_1, TOKEN_SURFACE_2, TOKEN_TEXT_PRIMARY, TOKEN_TEXT_SECONDARY,
  TOKEN_STATE_WARNING, statusDotStyle, fieldStyle, labelStyle, inputStyle, mutedStyle,
  buttonStyle, compactButtonStyle, disabledStyle, row2Style,
} from './constants.js';
import { normalizeModelPolicies } from '../config.js';
import { formatTemplate } from './rpc.js';

function clonePlainObject(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return {};
  try {
    return JSON.parse(JSON.stringify(item));
  } catch {
    return { ...item };
  }
}

export function emptyModelPolicyRow() {
  return {
    provider: '',
    model: '',
    thresholdRatio: '',
    retainRatio: '',
    retainTokens: '',
    headroomTokens: '',
    summarizationProvider: '',
    summarizationModel: '',
    _raw: null,
    _summaryEdited: false,
  };
}

export function decodeModelPoliciesRows(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(item => item && typeof item === 'object' && !Array.isArray(item))
    .map(item => ({
      provider: typeof item.provider === 'string' ? item.provider : '',
      model: typeof item.model === 'string' ? item.model : '',
      thresholdRatio: item.thresholdRatio === undefined ? '' : String(item.thresholdRatio),
      retainRatio: item.retainRatio === undefined ? '' : String(item.retainRatio),
      retainTokens: item.retainTokens === undefined ? '' : String(item.retainTokens),
      headroomTokens: item.headroomTokens === undefined ? '' : String(item.headroomTokens),
      summarizationProvider: typeof item.summarizationProvider === 'string' ? item.summarizationProvider : '',
      summarizationModel: typeof item.summarizationModel === 'string' ? item.summarizationModel : '',
      _raw: clonePlainObject(item),
      _summaryEdited: false,
    }));
}

function parseOptionalNumber(raw, { integer = false } = {}) {
  const text = String(raw ?? '').trim();
  if (text === '') return { ok: true, empty: true, value: undefined };
  const n = Number(text);
  if (!Number.isFinite(n)) return { ok: false, empty: false, value: undefined };
  if (integer && !Number.isInteger(n)) return { ok: false, empty: false, value: undefined };
  return { ok: true, empty: false, value: n };
}

/**
 * Convert editable row drafts to a validated `modelPolicies` array (or error string).
 * Blank rows with neither provider nor model are ignored when validating an empty edit.
 */
export function parseAndValidateModelPolicyRows(rows, t) {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: true, value: [] };
  const candidates = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i] ?? {};
    const provider = String(row.provider ?? '').trim();
    const model = String(row.model ?? '').trim();
    if (!provider || !model) {
      return {
        ok: false,
        error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: t('modelPolicyMissingRoute') }),
      };
    }
    const item = row._raw && typeof row._raw === 'object' && !Array.isArray(row._raw)
      ? clonePlainObject(row._raw)
      : {};
    item.provider = provider;
    item.model = model;
    const thresh = parseOptionalNumber(row.thresholdRatio);
    if (!thresh.ok) {
      return { ok: false, error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: 'thresholdRatio' }) };
    }
    if (!thresh.empty) item.thresholdRatio = thresh.value;
    else delete item.thresholdRatio;
    const retRatio = parseOptionalNumber(row.retainRatio);
    if (!retRatio.ok) {
      return { ok: false, error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: 'retainRatio' }) };
    }
    if (!retRatio.empty) item.retainRatio = retRatio.value;
    else delete item.retainRatio;
    const retTok = parseOptionalNumber(row.retainTokens, { integer: true });
    if (!retTok.ok) {
      return { ok: false, error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: 'retainTokens' }) };
    }
    if (!retTok.empty) item.retainTokens = retTok.value;
    else delete item.retainTokens;
    const headroom = parseOptionalNumber(row.headroomTokens, { integer: true });
    if (!headroom.ok) {
      return { ok: false, error: formatTemplate(t('modelPolicyRowError'), { index: i + 1, reason: 'headroomTokens' }) };
    }
    if (!headroom.empty) item.headroomTokens = headroom.value;
    else delete item.headroomTokens;
    const sumProv = String(row.summarizationProvider ?? '').trim();
    const sumModel = String(row.summarizationModel ?? '').trim();
    const hadEmptyPair = Boolean(
      row._raw &&
      Object.hasOwn(row._raw, 'summarizationProvider') &&
      Object.hasOwn(row._raw, 'summarizationModel') &&
      row._raw.summarizationProvider === '' &&
      row._raw.summarizationModel === '',
    );
    if (sumProv || sumModel) {
      item.summarizationProvider = sumProv;
      item.summarizationModel = sumModel;
    } else if (!row._summaryEdited && hadEmptyPair) {
      item.summarizationProvider = '';
      item.summarizationModel = '';
    } else {
      delete item.summarizationProvider;
      delete item.summarizationModel;
    }
    candidates.push(item);
  }
  try {
    const normalized = normalizeModelPolicies(candidates).map(p => ({ ...p }));
    return { ok: true, value: normalized };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

function renderPolicyTextField({ h, id, label, value, placeholder, disabled, type = 'text', step, onChange }) {
  return h('div', { key: id, style: fieldStyle },
    h('label', { style: labelStyle, htmlFor: id }, label),
    h('input', {
      id,
      type,
      ...(step !== undefined ? { step } : {}),
      placeholder,
      disabled,
      style: inputStyle,
      value: value ?? '',
      onChange: event => onChange(event.target.value),
    }),
  );
}

/** Render the hot-saved `modelPolicies` table editor inside Settings advanced section. */
export function renderModelPoliciesEditor({ h, t, rows, inheritedCount, touched, isOverride, disabled, onChangeRows, onResetInherited }) {
  const list = Array.isArray(rows) ? rows : [];
  const showOverride = Boolean(isOverride ?? touched);
  const updateRow = (idx, field, val) => {
    const next = list.map((row, i) => (
      i === idx
        ? {
            ...row,
            [field]: val,
            ...(field === 'summarizationProvider' || field === 'summarizationModel' ? { _summaryEdited: true } : {}),
          }
        : row
    ));
    onChangeRows(next);
  };
  const removeRow = idx => {
    onChangeRows(list.filter((_, i) => i !== idx));
  };
  const addRow = () => {
    onChangeRows([...list, emptyModelPolicyRow()]);
  };

  return h('div', {
    'data-model-policies-editor': 'true',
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
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
      h('span', { style: { fontSize: 12, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, t('modelPoliciesTitle')),
      showOverride
        ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: TOKEN_TEXT_PRIMARY } },
            h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_STATE_WARNING) }),
            t('modelPoliciesSourceOverride'))
        : h('span', { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY } },
            formatTemplate(t('modelPoliciesSourceInherited'), { count: inheritedCount ?? 0 })),
    ),
    h('p', { style: mutedStyle }, t('modelPoliciesHint')),
    list.length === 0
      ? h('p', { style: mutedStyle }, t('modelPoliciesEmpty'))
      : list.map((row, idx) =>
          h('div', {
            key: `mp-${idx}`,
            'data-model-policy-row': String(idx),
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              padding: '8px',
              borderRadius: 6,
              border: `1px solid ${TOKEN_BORDER_1}`,
            },
          },
            h('div', { style: row2Style },
              renderPolicyTextField({
                h,
                id: `weave-mp-${idx}-provider`,
                label: 'provider',
                value: row.provider,
                placeholder: 'e.g. deepseek',
                disabled,
                onChange: v => updateRow(idx, 'provider', v),
              }),
              renderPolicyTextField({
                h,
                id: `weave-mp-${idx}-model`,
                label: 'model',
                value: row.model,
                placeholder: 'e.g. deepseek-chat',
                disabled,
                onChange: v => updateRow(idx, 'model', v),
              }),
            ),
            h('div', { style: row2Style },
              renderPolicyTextField({
                h,
                id: `weave-mp-${idx}-threshold`,
                label: 'thresholdRatio',
                value: row.thresholdRatio,
                placeholder: '0.5–0.95',
                type: 'number',
                step: '0.01',
                disabled,
                onChange: v => updateRow(idx, 'thresholdRatio', v),
              }),
              renderPolicyTextField({
                h,
                id: `weave-mp-${idx}-headroom`,
                label: 'headroomTokens',
                value: row.headroomTokens,
                placeholder: '33000',
                type: 'number',
                step: '1',
                disabled,
                onChange: v => updateRow(idx, 'headroomTokens', v),
              }),
            ),
            h('div', { style: row2Style },
              renderPolicyTextField({
                h,
                id: `weave-mp-${idx}-retain-ratio`,
                label: 'retainRatio',
                value: row.retainRatio,
                placeholder: '0.16',
                type: 'number',
                step: '0.01',
                disabled,
                onChange: v => updateRow(idx, 'retainRatio', v),
              }),
              renderPolicyTextField({
                h,
                id: `weave-mp-${idx}-retain-tokens`,
                label: 'retainTokens',
                value: row.retainTokens,
                placeholder: 'exclusive w/ ratio',
                type: 'number',
                step: '1',
                disabled,
                onChange: v => updateRow(idx, 'retainTokens', v),
              }),
            ),
            h('div', { style: row2Style },
              renderPolicyTextField({
                h,
                id: `weave-mp-${idx}-sum-provider`,
                label: 'summarizationProvider',
                value: row.summarizationProvider,
                placeholder: 'optional',
                disabled,
                onChange: v => updateRow(idx, 'summarizationProvider', v),
              }),
              renderPolicyTextField({
                h,
                id: `weave-mp-${idx}-sum-model`,
                label: 'summarizationModel',
                value: row.summarizationModel,
                placeholder: 'optional',
                disabled,
                onChange: v => updateRow(idx, 'summarizationModel', v),
              }),
            ),
            h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
              h('button', {
                type: 'button',
                'data-action': `remove-model-policy-${idx}`,
                disabled,
                style: disabledStyle(compactButtonStyle, disabled),
                onClick: () => removeRow(idx),
              }, t('modelPoliciesRemove')),
            ),
          )),
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
      h('button', {
        id: 'weave-model-policies-add',
        type: 'button',
        'data-action': 'add-model-policy',
        disabled,
        style: disabledStyle(buttonStyle, disabled),
        onClick: addRow,
      }, t('modelPoliciesAdd')),
      showOverride && onResetInherited
        ? h('button', {
            id: 'weave-model-policies-reset',
            type: 'button',
            'data-action': 'reset-model-policies',
            disabled,
            style: disabledStyle(buttonStyle, disabled),
            onClick: onResetInherited,
          }, t('modelPoliciesResetInherited'))
        : null,
    ),
  );
}
