// Pure Cordis configuration tree inspection and copy-on-write rewrites.
// No host services, storage or mount state. Disabled ancestors stay opaque.
// Each preset determines its own engine and /compact eligibility.

import { isBiliPluginName } from './bili-conflict.js';

const OFFICIAL_ENGINE_PACKAGES = new Set(['@deepseek-ai/dsh-compaction-basic']);
const OFFICIAL_TOOL_PRUNER_PACKAGES = new Set([
  '@deepseek-ai/dsh-tool-result-pruner',
  '@deepseek-ai/dsh-compaction-tool-result-pruner',
]);

/** Delegate to the official command, decorating only its timeout error text. */
const COMMAND_COMPACT_PACKAGE = '@deepseek-ai/dsh-command-compact';

const ENGINE_SPECIFIER = 'dsh-compaction-weave/engine';
const COMMAND_SPECIFIER = 'dsh-compaction-weave/command-compact';
const WEAVE_PLUGIN_NAME_RE = /^(?:@[^/]+\/)?dsh-compaction-weave(?:$|\/)|^compaction-weave$/i;
const GROUP_ROW_PACKAGES = new Set([
  'cordis:group',
  '@deepseek-ai/cordis-plugin-group',
  '@cordisjs/group',
]);

function isGroupRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.group === true) return true;
  return typeof row.name === 'string' && GROUP_ROW_PACKAGES.has(row.name.trim());
}

/**
 * 从 `internal/config` 的解析结果里取出插件行数组。
 *
 * 已知形态是 `{ plugins: [...] }`（bili 的 gate 就是这么读的）。但不同 DSH 版本
 * 可能直接传数组，或者包在 `config.plugins` 里，所以这里三种都认；认不出返回 null，
 * 调用方原样返回、不做任何改写 —— 宁可不动，也不要改错结构。
 *
 * @param {unknown} resolved
 * @returns {any[] | null}
 */
export function pluginRowsOf(resolved) {
  if (Array.isArray(resolved)) return looksLikePluginRows(resolved) ? resolved : null;
  if (!resolved || typeof resolved !== 'object') return null;
  if (Array.isArray(resolved.plugins)) return resolved.plugins;
  if (Array.isArray(resolved.config?.plugins)) return resolved.config.plugins;
  return null;
}

/**
 * 把改写后的行数组放回原来的容器形状。
 * @param {unknown} resolved
 * @param {any[]} rows
 * @returns {object | any[]} 保留原容器形状的浅副本，不改写原树。
 */
export function withPluginRows(resolved, rows) {
  if (Array.isArray(resolved)) return rows;
  if (Array.isArray(resolved.plugins)) return { ...resolved, plugins: rows };
  return { ...resolved, config: { ...resolved.config, plugins: rows } };
}

/**
 * 判断一个 `config` 值是不是「插件行数组」。
 *
 * 官方 group 行会写 `group: true`，但 preset 里包住 group 的那一层不一定声明
 * `group`（`preset-standard` 的 config 就是裸数组）。所以不能只看 `group`
 * 标志，否则会漏掉 preset 内部的嵌套行 —— 那正是我们要改的地方。
 *
 * @param {unknown} value
 */
function looksLikePluginRows(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  let rowLike = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    if (typeof item.name === 'string' || typeof item.id === 'string') rowLike += 1;
  }
  return rowLike > 0;
}

/**
 * 找出一行里嵌套的插件行，并告诉调用方它们挂在哪里。
 *
 * 两种真实形态都要认：
 *   1. `cordis:group` 行 → `config` 直接是行数组
 *        - id: compaction
 *          name: cordis:group
 *          config: [ {id: compaction-basic, ...} ]
 *   2. `@deepseek-ai/dsh-agent-preset` 行 → `config.plugins` 是行数组
 *        - id: preset-cordis
 *          name: '@deepseek-ai/dsh-agent-preset'
 *          config: { id: cordis, order: 4, plugins: [ ... ] }
 *
 * 只认第一种的话，一旦宿主把整棵树（含 preset 声明）交给钩子，preset 内部
 * 就永远改不到 —— 那正是压缩完全没被接管的那种"看起来装上了"的故障。
 *
 * @param {any} row
 * @returns {{ key: 'config'|'plugins', rows: any[] } | null}
 */
export function childRowsOf(row) {
  if (!row || typeof row !== 'object') return null;
  // A disabled official leaf can still be replaced. Its disabled ancestors cannot be traversed.
  if (row.disabled === true || row.enabled === false) return null;
  if (looksLikePluginRows(row.config)) return { key: 'config', rows: row.config };
  if (row.config && typeof row.config === 'object' && looksLikePluginRows(row.config.plugins)) {
    return { key: 'plugins', rows: row.config.plugins };
  }
  return null;
}

/** 把改写后的子行放回它原来挂的位置。 */
function withChildRows(row, key, rows) {
  if (key === 'config') return { ...row, config: rows };
  return { ...row, config: { ...row.config, plugins: rows } };
}

/**
 * 递归判断配置树（含嵌套 childRowsOf）是否包含可由本插件接管的压缩引擎。
 * 若第三方预设自带独立压缩引擎，不含官方引擎时不应改写 `/compact` 命令。
 * @param {readonly any[]} rows
 * @returns {boolean}
 */
export function hasReplaceableEngine(rows) {
  if (!Array.isArray(rows)) return false;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (
      typeof row.name === 'string' &&
      (OFFICIAL_ENGINE_PACKAGES.has(row.name) || row.name === ENGINE_SPECIFIER)
    ) {
      return true;
    }
    const child = childRowsOf(row);
    if (child !== null && hasReplaceableEngine(child.rows)) return true;
  }
  return false;
}

/**
 * 递归检测配置树中是否存在未禁用、非官方且非 billion-context 的独立压缩引擎行。
 *
 * @param {readonly any[]} rows
 * @param {boolean} [inCompactionGroup=false]
 * @param {Set<any>} [seen]
 * @returns {boolean}
 */
export function hasNonOfficialCompactionEngine(rows, inCompactionGroup = false, seen = new Set()) {
  if (!Array.isArray(rows)) return false;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || seen.has(row)) continue;
    seen.add(row);
    if (row.disabled === true || row.enabled === false) continue;

    const rowName = typeof row.name === 'string' ? row.name.trim() : '';
    const rowId = typeof row.id === 'string' ? row.id.trim() : '';
    const child = childRowsOf(row);

    const isPresetRow = rowName === '@deepseek-ai/dsh-agent-preset';
    const isGroup = !isPresetRow && isGroupRow(row);
    if (isGroup || isPresetRow) {
      if (child === null) continue;
      const nextInGroup = inCompactionGroup || (isGroup && rowId === 'compaction');
      if (hasNonOfficialCompactionEngine(child.rows, nextInGroup, seen)) return true;
      continue;
    }

    const isKnownNonCustom =
      !rowName ||
      OFFICIAL_ENGINE_PACKAGES.has(rowName) ||
      rowName === ENGINE_SPECIFIER ||
      rowName === COMMAND_COMPACT_PACKAGE ||
      rowName === COMMAND_SPECIFIER ||
      OFFICIAL_TOOL_PRUNER_PACKAGES.has(rowName) ||
      WEAVE_PLUGIN_NAME_RE.test(rowName) ||
      isBiliPluginName(rowName);

    if (!isKnownNonCustom && (inCompactionGroup || rowId === 'compaction-basic' ||
        rowId === 'compaction' || /compaction/i.test(rowName))) return true;

    if (child !== null && hasNonOfficialCompactionEngine(child.rows, inCompactionGroup, seen)) {
      return true;
    }
  }
  return false;
}

/**
 * 只读统计可接管的官方引擎及关联 `/compact` 行。输入非数组时返回 0。
 * @param {readonly any[]} rows
 */
export function countEngineRows(rows, replaceable = hasReplaceableEngine(rows)) {
  if (!Array.isArray(rows)) return 0;
  let total = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const child = childRowsOf(row);
    const childReplaceable =
      child !== null && row.name === '@deepseek-ai/dsh-agent-preset'
        ? hasReplaceableEngine(child.rows)
        : replaceable;
    if (
      typeof row.name === 'string' &&
      (OFFICIAL_ENGINE_PACKAGES.has(row.name) || (replaceable && row.name === COMMAND_COMPACT_PACKAGE))
    ) {
      total += 1;
    }
    if (child !== null) total += countEngineRows(child.rows, childReplaceable);
  }
  return total;
}

function buildEngineRow(row, engineConfig, counts) {
  const config = {
    ...(row.config && typeof row.config === 'object' ? row.config : {}),
    ...engineConfig,
  };
  if (config.auto === false && engineConfig?.auto === undefined) counts.inheritedAutoFalse++;
  return { ...row, name: ENGINE_SPECIFIER, config };
}

/** Copy matching official rows, preserving isolate placement. Returns null on a no-op. */
export function renameOfficialRows(rows, engineConfig) {
  const counts = { rewritten: 0, strippedDisabled: 0, inheritedAutoFalse: 0 };

  const plugins = rewriteRows(rows, hasReplaceableEngine(rows), row => {
    const replacement = buildEngineRow(row, engineConfig, counts);
    if (replacement.disabled === true) {
      delete replacement.disabled;
      counts.strippedDisabled++;
    }
    counts.rewritten++;
    return [replacement];
  });
  return plugins === rows ? null : { plugins, ...counts };
}

/** Disable the official row and inject one sibling per group. Never mutates the input. */
export function injectBesideOfficial(rows, engineConfig) {
  const counts = { rewritten: 0, strippedDisabled: 0, inheritedAutoFalse: 0 };
  const plugins = rewriteRows(rows, hasReplaceableEngine(rows), (row, list, out) => {
    const weaveId = `${typeof row.id === 'string' ? row.id : 'compaction'}-weave`;
    const isSibling = item => item?.id === weaveId || item?.name === ENGINE_SPECIFIER;
    if (list.some(isSibling) || out.some(isSibling)) {
      if (row.disabled === true) return [row];
      counts.rewritten++;
      return [{ ...row, disabled: true }];
    }
    counts.rewritten++;
    const sibling = buildEngineRow(row, engineConfig, counts);
    delete sibling.disabled;
    return [{ ...row, disabled: true }, { ...sibling, id: weaveId }];
  });
  return plugins === rows ? null : { plugins, ...counts };
}

function rewriteRows(rows, replaceable, replaceEngine) {
  const out = [];
  for (const row of rows) {
    if (row?.name === COMMAND_COMPACT_PACKAGE && replaceable) {
      out.push({ ...row, name: COMMAND_SPECIFIER });
      continue;
    }
    if (OFFICIAL_ENGINE_PACKAGES.has(row?.name)) {
      out.push(...replaceEngine(row, rows, out));
      continue;
    }
    const child = childRowsOf(row);
    if (!child) {
      out.push(row);
      continue;
    }
    const eligible = row.name === '@deepseek-ai/dsh-agent-preset' ? hasReplaceableEngine(child.rows) : replaceable;
    const nested = rewriteRows(child.rows, eligible, replaceEngine);
    out.push(nested === child.rows ? row : withChildRows(row, child.key, nested));
  }
  return out.length === rows.length && out.every((row, i) => row === rows[i]) ? rows : out;
}

/** Yield inherited rows for journal recovery, including unloaded presets. No service access. */
export function* collectEngineConfigs(rows) {
  for (const row of rows) {
    if (row?.name === ENGINE_SPECIFIER) yield row.config ?? {};
    const nested = Array.isArray(row?.config) ? row.config : row?.config?.plugins;
    if (Array.isArray(nested)) yield* collectEngineConfigs(nested);
  }
}

/**
 * cordis 把监听器的 `this` 指向发事件的 context；bili 用同样的方式拿 entry 名。
 * 拿不到时给一个可读的占位，不影响改写。
 */
export function readEntryName(listenerThis, raw = undefined, resolved = undefined) {
  const getters = [
    () => listenerThis?.entry?.options?.name,
    () => listenerThis?.scope?.entry?.options?.name,
    () => listenerThis?.scope?.runtime?.name,
    () => listenerThis?.runtime?.name,
    () => listenerThis?.name,
    () => raw?.name,
    () => resolved?.name,
  ];
  for (const readCandidate of getters) {
    try {
      const candidate = readCandidate();
      if (typeof candidate !== 'string') continue;
      const cleaned = candidate.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
      if (cleaned.length > 0) return cleaned.slice(0, 120);
    } catch {
      // 忽略单个候选路径的访问异常，继续探测下一候选
    }
  }
  return 'unknown-entry';
}
