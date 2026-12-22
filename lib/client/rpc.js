// Same-origin RPC, display formatting and browser clipboard/storage access.
// No React state or polling. RPC failures propagate to the caller.
// Dismissals are bounded and scoped by session, even when storage is unavailable.

import { RPC_PATH } from './constants.js';
import { resolveUiLocale } from '../locale.js';

let clientLocale = 'zh';
export function setClientLocale(locale) {
  clientLocale = resolveUiLocale({ locale });
}
export function getClientLocale() {
  return clientLocale;
}

function buildRpcHeaders() {
  const headers = { 'content-type': 'application/json' };
  const raw =
    (typeof globalThis.__WEAVE_RPC_TOKEN__ === 'string' && globalThis.__WEAVE_RPC_TOKEN__.trim()) ||
    (typeof window !== 'undefined' && window !== null && typeof window.__WEAVE_RPC_TOKEN__ === 'string' && window.__WEAVE_RPC_TOKEN__.trim()) ||
    '';
  if (raw) headers['x-weave-rpc-token'] = raw;
  return headers;
}

export async function rpc(method, params, signal) {
  const activeLocale = typeof clientLocale === 'string' ? clientLocale : null;
  const mergedParams = params === undefined
    ? (activeLocale ? { locale: activeLocale } : undefined)
    : (activeLocale && params && typeof params === 'object' && !Array.isArray(params) && params.locale === undefined
        ? { ...params, locale: activeLocale }
        : params);
  const response = await fetch(RPC_PATH, {
    method: 'POST',
    headers: buildRpcHeaders(),
    credentials: 'same-origin',
    body: JSON.stringify(mergedParams === undefined ? { method } : { method, params: mergedParams }),
    ...(signal === undefined ? {} : { signal }),
  });
  if ((response.status === 401 || response.status === 403) && !buildRpcHeaders()['x-weave-rpc-token']) {
    throw new Error(
      activeLocale === 'zh'
        ? 'Weave 是在当前页面加载后启用的，请重新加载 DSH 窗口以初始化设置认证。'
        : 'Weave was enabled after this page loaded. Reload the DSH window to initialize settings authentication.',
    );
  }
  const text = await response.text();
  let payload = null;
  try {
    payload = text === '' ? null : JSON.parse(text);
  } catch {
    throw new Error(`host returned non-JSON (HTTP ${response.status})`);
  }
  if (payload === null || payload.ok !== true) {
    const error = new Error(payload?.error?.message ?? `HTTP ${response.status}`);
    error.code = payload?.error?.code;
    throw error;
  }
  return payload.value;
}

export function formatTemplate(template, vars) {
  let text = String(template ?? '');
  if (!vars || typeof vars !== 'object') return text;
  for (const [key, value] of Object.entries(vars)) {
    text = text.replaceAll(`{${key}}`, String(value ?? ''));
  }
  return text;
}

export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = n => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export function formatTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

function formatTokensHigherPrecision(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(3).replace(/\.?0+$/, '')}M`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

export function formatTokenDeltaText(tr, beforeTokens, currentTokens) {
  const beforeNum = Number(beforeTokens);
  const currentNum = Number(currentTokens);
  if (!beforeTokens || !currentTokens || !Number.isFinite(beforeNum) || !Number.isFinite(currentNum)) {
    return '';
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

const DISMISSED_BACKUP_STORAGE_KEY = 'dsh-compaction-weave:dismissed-backup-keys:v1';
const MAX_DISMISSED_BACKUP_ENTRIES = 128;
const DISMISSED_BILI_STORAGE_KEY = 'dsh-compaction-weave:dismissed-bili-sessions:v1';
const MAX_DISMISSED_BILI_ENTRIES = 128;
const DISMISSED_ARCHIVE_WARN_STORAGE_KEY = 'dsh-compaction-weave:dismissed-archive-warn-key:v1';

export function readDismissedArchiveWarnKey() {
  const store = getSafeLocalStorage();
  if (!store) return '';
  try {
    const raw = store.getItem(DISMISSED_ARCHIVE_WARN_STORAGE_KEY);
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

export function writeDismissedArchiveWarnKey(key) {
  if (typeof key !== 'string' || !key) return;
  const store = getSafeLocalStorage();
  if (!store) return;
  try {
    store.setItem(DISMISSED_ARCHIVE_WARN_STORAGE_KEY, key);
  } catch {
    // Ignore storage quota/security errors.
  }
}

function getSafeLocalStorage() {
  try {
    const store = globalThis?.localStorage ?? (typeof window !== 'undefined' ? window?.localStorage : null);
    if (!store || typeof store.getItem !== 'function' || typeof store.setItem !== 'function') return null;
    return store;
  } catch {
    return null;
  }
}

export function isDshGoIslandContext() {
  const hash = globalThis?.location?.hash ?? (typeof window !== 'undefined' ? window?.location?.hash : '');
  return /(?:^#|[#&])dsh-go-island=/.test(String(hash || ''));
}

function readDismissedBackupMap(store) {
  if (!store) return {};
  try {
    const raw = store.getItem(DISMISSED_BACKUP_STORAGE_KEY);
    if (typeof raw !== 'string' || !raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && k && typeof v === 'string' && v) {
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
    const bounded = entries.length > MAX_DISMISSED_BACKUP_ENTRIES
      ? Object.fromEntries(entries.slice(-MAX_DISMISSED_BACKUP_ENTRIES))
      : map;
    store.setItem(DISMISSED_BACKUP_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore QuotaExceededError / SecurityError in restricted environments.
  }
}

export function readDismissedBackupKey(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return '';
  const map = readDismissedBackupMap(getSafeLocalStorage());
  return typeof map[sessionId] === 'string' ? map[sessionId] : '';
}

export function writeDismissedBackupKey(sessionId, key) {
  if (typeof sessionId !== 'string' || !sessionId || typeof key !== 'string' || !key) return;
  const store = getSafeLocalStorage();
  if (!store) return;
  const map = readDismissedBackupMap(store);
  if (Object.hasOwn(map, sessionId)) delete map[sessionId];
  map[sessionId] = key;
  writeDismissedBackupMap(store, map);
}

export function clearDismissedBackupKey(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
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
    if (typeof raw !== 'string' || !raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && k && v === true) {
        out[k] = true;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function readDismissedBiliSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const map = readDismissedBiliMap(getSafeLocalStorage());
  return map[sessionId] === true;
}

export function writeDismissedBiliSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const store = getSafeLocalStorage();
  if (!store) return;
  try {
    const map = readDismissedBiliMap(store);
    if (Object.hasOwn(map, sessionId)) delete map[sessionId];
    map[sessionId] = true;
    const entries = Object.entries(map);
    const bounded = entries.length > MAX_DISMISSED_BILI_ENTRIES
      ? Object.fromEntries(entries.slice(-MAX_DISMISSED_BILI_ENTRIES))
      : map;
    store.setItem(DISMISSED_BILI_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore QuotaExceededError / SecurityError in restricted environments.
  }
}

export function formatBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} GiB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1).replace(/\.0$/, '')} KiB`;
  return `${Math.round(n)} B`;
}

export function formatLocalShortTime(value) {
  if (typeof value !== 'string' || !value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatStreamMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '0ms';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export async function copyTextToClipboard(text) {
  if (!text) return false;
  try {
    const clipboard = globalThis.navigator?.clipboard;
    if (clipboard && typeof clipboard.writeText === 'function') {
      await clipboard.writeText(text);
      return true;
    }
  } catch {
    // Clipboard access may be unavailable or denied; ignore cleanly.
  }
  return false;
}
