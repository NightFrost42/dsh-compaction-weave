import {buildWindowBudgetStatus, diagnosticText, failureExplanation, sanitizeCompactionTelemetry} from './failure-diagnostics.js';
// Keep host validation, cancellation and success. Decorate failures using only
// this invocation's diagnostic receipt, with durable timeout/budget fallback.
// Also provide Weave subcommands: /compact --all [--] [focus], /compact migrate, /compact backups, /compact restore [backupId],
// /compact resume, /compact cancel, /compact discard, /compact reset, and one-shot /compact <focus>.
import { summaryTimeoutText, timeoutForCommand } from './summary-timeout.js';
import { withCommandHeartbeat } from './command-heartbeat.js';
import {continuationBudgetText,budgetForCommand} from './continuation-budget.js';
import { detectBiliSession } from './foreign-fold.js';
import { assertPendingSource, assertPendingStructure } from './continuation-pending.js';
import { resolveMessageLocale } from './locale.js';

function bi(locale, zh, en) {
  if (locale === 'en') return en;
  if (locale === 'zh') return zh;
  return `${zh} ${en}`;
}
import { safePluginVersion } from './version.js';
export const name = 'compaction-weave-command-compact';
export const inject = ['commands','compaction','loader'];

export const MAX_FOCUS_INSTRUCTION_CHARS = 500;

// Only a successful empty listing establishes that no backups exist.
async function tryReadSessionBackups(compaction, sessionId) {
  try {
    const backups = typeof compaction?.listSessionBackupsFor === 'function'
      ? await compaction.listSessionBackupsFor(sessionId)
      : await compaction?.backupStore?.list?.(sessionId);
    return Array.isArray(backups) ? backups : null;
  } catch {
    return null;
  }
}

function formatBackupBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '? B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatBackupTimestamp(createdAt) {
  if (createdAt == null || (typeof createdAt === 'string' && !createdAt.trim())) return 'unknown';
  const date = typeof createdAt === 'number' && Number.isFinite(createdAt)
    ? new Date(createdAt)
    : new Date(String(createdAt));
  if (Number.isNaN(date.getTime())) {
    return typeof createdAt === 'string' ? createdAt : 'unknown';
  }
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function sanitizeFocusInstruction(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_FOCUS_INSTRUCTION_CHARS)
    .trim();
}

function extractCompactArgs(invocation) {
  if (!invocation || typeof invocation !== 'object') return '';
  if (typeof invocation.rawArgs === 'string' && invocation.rawArgs.trim().length > 0) {
    return invocation.rawArgs.trim();
  }
  if (typeof invocation.args === 'string' && invocation.args.trim().length > 0) {
    return invocation.args.trim();
  }
  if (Array.isArray(invocation.args) && invocation.args.length > 0) {
    return invocation.args.map(a => String(a ?? '').trim()).filter(Boolean).join(' ').trim();
  }
  if (typeof invocation.rawInput === 'string' && invocation.rawInput.trim().length > 0) {
    const trimmed = invocation.rawInput.trim();
    const match = /^\/compact(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (match) return (match[1] ?? '').trim();
    if (!trimmed.startsWith('/')) return trimmed;
  }
  return '';
}

const KNOWN_ZERO_ARG_SUBCOMMANDS = [
  'migrate', 'backups', 'resume', 'cancel', 'discard', 'reset', 'skip-once', 'reset-window', 'status', 'help',
];
const KNOWN_SUBCOMMANDS = [...KNOWN_ZERO_ARG_SUBCOMMANDS, 'restore'];

function isEditDistanceOne(a, b) {
  if (a === b) return false;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    let diff = -1;
    for (let i = 0; i < la; i += 1) {
      if (a[i] === b[i]) continue;
      if (diff === -1) {
        diff = i;
      } else if (i === diff + 1 && a[diff] === b[i] && a[i] === b[diff]) {
        for (let j = i + 1; j < la; j += 1) if (a[j] !== b[j]) return false;
        return true;
      } else {
        return false;
      }
    }
    return diff !== -1;
  }
  const [short, long] = la < lb ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i += 1;
      j += 1;
      continue;
    }
    if (skipped) return false;
    skipped = true;
    j += 1;
  }
  return true;
}

function findTypoSubcommand(token) {
  if (!token || token.length < 3 || token.startsWith('-')) return null;
  let match = null;
  for (const candidate of KNOWN_SUBCOMMANDS) {
    if (isEditDistanceOne(token, candidate)) {
      if (match !== null) return null; // ambiguous
      match = candidate;
    }
  }
  return match;
}

export function parseCompactSubcommand(input) {
  const argText = typeof input === 'string' ? input.trim() : extractCompactArgs(input);
  if (!argText) return { kind: 'default' };
  const parts = argText.split(/\s+/).filter(Boolean);
  if (parts[0] === '--') {
    const focusInstruction = sanitizeFocusInstruction(argText.slice(2));
    return focusInstruction ? { kind: 'focus', focusInstruction } : { kind: 'focus-empty' };
  }
  const sub = parts[0]?.toLowerCase();
  if (sub === '--all') {
    const rest = argText.slice(parts[0].length).trim();
    if (!rest) return { kind: 'full-fold' };
    if (rest === '--' || rest.startsWith('-- ')) {
      const focusInstruction = sanitizeFocusInstruction(rest.slice(2));
      return focusInstruction ? { kind: 'full-fold', focusInstruction } : { kind: 'focus-empty' };
    }
    const focusInstruction = sanitizeFocusInstruction(rest);
    return focusInstruction ? { kind: 'full-fold', focusInstruction } : { kind: 'full-fold' };
  }
  if (sub === 'migrate' && parts.length === 1) return { kind: 'migrate' };
  if (sub === 'backups' && parts.length === 1) return { kind: 'backups' };
  if (sub === 'restore' && parts.length <= 2) return { kind: 'restore', backupId: parts[1] ?? undefined };
  if (sub === 'resume' && parts.length === 1) return { kind: 'resume' };
  if (sub === 'cancel' && parts.length === 1) return { kind: 'cancel' };
  if (sub === 'discard' && parts.length === 1) return { kind: 'discard' };
  if (sub === 'reset' && parts.length === 1) return { kind: 'reset' };
  if (sub === 'skip-once' && parts.length === 1) return { kind: 'skip-once' };
  if (sub === 'reset-window' && parts.length === 1) return { kind: 'reset-window' };
  if (sub === 'status' && parts.length === 1) return { kind: 'status' };
  if ((sub === 'help' || sub === '?' || sub === '-h' || sub === '--help') && parts.length === 1) return { kind: 'help' };
  if (sub === 'restore' && parts.length > 2) {
    return { kind: 'usage-error', subcommand: 'restore', rawArgs: argText };
  }
  if (KNOWN_ZERO_ARG_SUBCOMMANDS.includes(sub) && parts.length > 1) {
    return { kind: 'usage-error', subcommand: sub, rawArgs: argText };
  }
  if (parts.length === 1) {
    const suggestion = findTypoSubcommand(sub);
    if (suggestion) return { kind: 'subcommand-typo', typed: parts[0], suggestion, rawArgs: argText };
  }
  const focusInstruction = sanitizeFocusInstruction(argText);
  return focusInstruction ? { kind: 'focus', focusInstruction } : { kind: 'default' };
}

function formatMissingFilesReceipt(res, locale = 'bilingual') {
  const count = Number.isInteger(res?.skippedMissingFilesCount) && res.skippedMissingFilesCount > 0
    ? res.skippedMissingFilesCount
    : (Array.isArray(res?.missingFileAttachments) ? res.missingFileAttachments.length : 0);
  if (count <= 0) return '';
  return bi(locale,
    `已跳过 ${count} 个宿主存储中已缺失的历史文件附件（已在检查点提醒 AI 原文件丢失）`,
    `Skipped ${count} historical file attachment(s) missing from host storage (noted in checkpoint).`);
}

function formatTelemetryReceipt(rawTelemetry, locale = 'bilingual') {
  const telemetry = sanitizeCompactionTelemetry(rawTelemetry);
  if (!telemetry) return '';
  const zhParts = [];
  const enParts = [];
  if (telemetry.stagePath) {
    zhParts.push(`路径：${telemetry.stagePath}`);
    enParts.push(`path: ${telemetry.stagePath}`);
  }
  if (telemetry.summaryInputMode) {
    zhParts.push(`输入：${telemetry.summaryInputMode}`);
    enParts.push(`input: ${telemetry.summaryInputMode}`);
  }
  if (Number.isSafeInteger(telemetry.auditRejectCount) && telemetry.auditRejectCount > 0) {
    zhParts.push(`审计重试：${telemetry.auditRejectCount} 次`);
    enParts.push(`audit retries: ${telemetry.auditRejectCount}`);
  }
  if (telemetry.windowSource === 'fallback') {
    const winText = Number.isSafeInteger(telemetry.fallbackWindow) && telemetry.fallbackWindow > 0
      ? ` ${telemetry.fallbackWindow}`
      : '';
    zhParts.push(`窗口来源：回退上限${winText}（可在设置「窗口与容量控制」或 cordis.patch.yml 的 windowProviderMap 中指定）`);
    enParts.push(`window source: fallback${winText} (override via windowProviderMap in Settings → Window & capacity control or cordis.patch.yml)`);
  }
  if (!zhParts.length && !enParts.length) return '';
  if (locale === 'en') return enParts.join(', ');
  if (locale === 'zh') return zhParts.join('，');
  return `${zhParts.join('，')} (${enParts.join(', ')})`;
}

function resolveCommandLocale(invocation, compaction) {
  return resolveMessageLocale({
    locale: invocation?.locale ?? invocation?.agent?.locale,
    language: compaction?.config?.language,
  });
}

function appendMissingNoticeToErrorText(text, locale, ...sources) {
  if (typeof text !== 'string') return text;
  let missingNotice = '';
  for (const src of sources) {
    const candidate = formatMissingFilesReceipt(src, locale);
    if (candidate) {
      missingNotice = candidate;
      break;
    }
  }
  if (!missingNotice || text.includes(missingNotice)) return text;
  return `${text}\n${missingNotice}`;
}

function decorateCompactError(error, invocation, compaction) {
  const locale = resolveCommandLocale(invocation, compaction);
  const session = invocation?.agent?.session;
  const commandId = invocation?.commandId;
  const telemetry = compaction?.telemetryForCommand?.(session, commandId) ?? null;
  const diagnostic = compaction?.failureForCommand?.(session, commandId);
  if (diagnostic) {
    const errObj = error?.code || error?.failureCode ? error : { code: diagnostic.code, ...(diagnostic.status ? { status: diagnostic.status } : {}) };
    const head = locale === 'bilingual' && typeof diagnostic.explanation === 'string' && diagnostic.explanation
      ? diagnostic.explanation
      : failureExplanation(errObj, null, null, { locale });
    return { kind: 'error', text: appendMissingNoticeToErrorText(head + diagnosticText(diagnostic, { locale }), locale, error, diagnostic, telemetry) };
  }
  const budget = budgetForCommand(session, commandId);
  if (budget) {
    return { kind: 'error', text: appendMissingNoticeToErrorText(continuationBudgetText(budget, { locale }), locale, error, telemetry) };
  }
  const timeout = timeoutForCommand(session, commandId);
  if (timeout) {
    return { kind: 'error', text: appendMissingNoticeToErrorText(summaryTimeoutText(timeout, { locale }), locale, error, telemetry) };
  }
  const directBudget = continuationBudgetText(error, { locale });
  if (directBudget) {
    return { kind: 'error', text: appendMissingNoticeToErrorText(directBudget + diagnosticText(error, { locale }), locale, error, telemetry) };
  }
  const directTimeout = summaryTimeoutText(error, { locale });
  if (directTimeout) {
    return { kind: 'error', text: appendMissingNoticeToErrorText(directTimeout + diagnosticText(error, { locale }), locale, error, telemetry) };
  }
  return { kind: 'error', text: appendMissingNoticeToErrorText(failureExplanation(error, null, null, { locale }) + diagnosticText(error, { locale }), locale, error, telemetry) };
}

async function runBackupsSubcommand(compaction, session, locale, signal) {
  const backups = await tryReadSessionBackups(compaction, session.id);
  const unavailable = { kind: 'error', text: bi(locale, '无法确认备份状态。', 'Unable to confirm backup status.') };
  if (!backups) return unavailable;
  let summary, pending;
  try {
    summary = typeof compaction?.summarizeBackupsFor === 'function'
      ? await compaction.summarizeBackupsFor(session.id)
      : await compaction?.backupStore?.summarize?.(session.id);
    pending = await compaction?.backupStore?.readPendingRestore?.(session.id);
  } catch {
    return unavailable;
  }
  const lines = [];
  let targetKind = 'unknown';
  if (pending || backups.some(b => b.present && !b.snapshotOnly)) {
    try {
      targetKind = await compaction?.sessionRestoreKindFor?.(session.id, signal) ?? 'unknown';
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    if (targetKind === 'sqlite') {
      lines.push(bi(locale,
        '当前会话为 SQLite，旧 JSONL 备份不可直接还原。',
        'This session uses SQLite; legacy JSONL backups cannot be restored in place.'));
    } else if (targetKind !== 'jsonl') {
      lines.push(bi(locale,
        '无法确认当前会话的存储位置，暂时无法判断备份能否直接还原。',
        'Unable to confirm session storage location; cannot verify whether backup restore is available.'));
    }
  }
  if (pending) {
    lines.push(targetKind === 'jsonl'
      ? bi(locale,
          `待执行还原：${pending.backupId}（关闭并重新打开当前会话或重载 DSH 后自动生效）。`,
          `Pending restore: ${pending.backupId} (close and reopen the session or reload DSH to apply).`)
      : bi(locale,
          `待还原记录：${pending.backupId}（未确认可执行）。`,
          `Pending restore record: ${pending.backupId} (not confirmed executable).`));
  }
  if (!backups.length) {
    lines.push(bi(locale,
      '当前会话暂无已保存的 Weave 完整会话备份。',
      'No full Weave session backups saved for this session.'));
  } else {
    lines.push(bi(locale,
      `当前会话共有 ${backups.length} 份 Weave 备份（最新在前）：`,
      `${backups.length} Weave backup(s) for this session (newest first):`));
    for (const b of backups.slice(0, 10)) {
      const sizeStr = formatBackupBytes(b.bytes);
      const timeStr = formatBackupTimestamp(b.createdAt);
      const nodeStr = typeof b.surfaceNodeCount === 'number'
        ? (locale === 'en' ? ` | ${b.surfaceNodeCount} nodes` : locale === 'zh' ? ` | ${b.surfaceNodeCount} 节点` : ` | ${b.surfaceNodeCount} 节点/nodes`)
        : '';
      const baselineTag = b.isBaseline || (summary?.originalBackupId && b.backupId === summary.originalBackupId)
        ? (locale === 'en' ? ' [baseline]' : locale === 'zh' ? ' [原始基线]' : ' [原始基线/baseline]')
        : '';
      const statusStr = !b.present
        ? bi(locale, '缺失', 'missing')
        : b.snapshotOnly
          ? bi(locale, 'SQLite 快照，不支持原地还原', 'SQLite snapshot (no in-place restore)')
          : targetKind === 'sqlite'
            ? bi(locale, 'JSONL 备份已保存', 'JSONL backup saved')
            : targetKind === 'jsonl'
              ? bi(locale, '可用', 'ready')
              : bi(locale, '可用（仅确认备份文件存在）', 'file present (unverified)');
      lines.push(`- ${b.backupId}${baselineTag} | ${timeStr} | ${b.encoding ?? 'none'} | ${sizeStr}${nodeStr} | ${b.reason ?? 'manual'} | ${statusStr}\n  ${b.backupPath ?? b.backupDir ?? ''}`);
    }
    const restorable = targetKind === 'jsonl' && backups.find(b => b.present && !b.snapshotOnly);
    if (restorable && summary?.originalBackupId && backups.some(b => b.backupId === summary.originalBackupId && b.present && !b.snapshotOnly)) {
      lines.push(bi(locale,
        `可执行 /compact restore 默认还原原始基线备份（${summary.originalBackupId}），或执行 /compact restore <backupId> 指定版本。`,
        `Run /compact restore to restore the baseline backup (${summary.originalBackupId}), or /compact restore <backupId>.`));
    } else if (restorable) {
      lines.push(bi(locale,
        `可执行 /compact restore ${restorable.backupId} 还原最新可用备份。`,
        `Run /compact restore ${restorable.backupId} to restore the latest available backup.`));
    }
  }
  return { kind: 'success', text: lines.join('\n') };
}

async function runWeaveSubcommand(sub, invocation, compaction) {
  const locale = resolveCommandLocale(invocation, compaction);
  if (sub.kind === 'help') {
    const zhLines = [
      'Weave /compact 命令列表（help/status/skip-once/reset-window/backups/discard/reset/cancel 均零模型调用）：',
      '- /compact — 手动压缩较早历史（保留近期尾部）',
      '- /compact --all [--] [focus] — 同时折叠近期尾部保留区',
      '- /compact -- <focus> — 按聚焦指令执行压缩',
      '- /compact status（或 /weave-status）— 查看工作窗口、触发线、摘要路由与熔断状态',
      '- /compact help | ? | -h | --help — 显示本帮助列表',
      '- /compact resume | discard | cancel — 继续、放弃或暂停断点续传',
      '- /compact skip-once — 在本条消息整个回合内跳过软压力自动压缩',
      '- /compact reset — 清除连续失败与熔断锁定状态',
      '- /compact reset-window — 清除当前会话窗口锁并在下次请求重新探测',
      '- /compact backups | restore [backupId] — 查看或还原备份（覆盖前会自动保存安全副本）',
      '- /compact migrate — 将 billion-context 历史兼容转换为 Weave 格式',
    ];
    const enLines = [
      'Weave /compact commands (zero model cost for status/help/skip-once/reset-window/backups/discard/reset/cancel):',
      '- /compact — compact older history (keeps recent tail)',
      '- /compact --all [--] [focus] — fold tail retention as well',
      '- /compact -- <focus> — compact with a focus instruction',
      '- /compact status (or /weave-status) — inspect window, trigger, route & breaker state',
      '- /compact help | ? | -h | --help — show this command list',
      '- /compact resume | discard | cancel — continue, discard, or pause a checkpoint',
      '- /compact skip-once — skip soft auto-pressure compaction for the next turn',
      '- /compact reset — clear consecutive failure breaker state',
      '- /compact reset-window — clear session window lock and re-probe on next step',
      '- /compact backups | restore [backupId] — list or restore backups (overwrites session after safety copy)',
      '- /compact migrate — convert billion-context history to Weave format',
    ];
    return {
      kind: 'success',
      text: locale === 'en' ? enLines.join('\n') : locale === 'zh' ? zhLines.join('\n') : `${zhLines.join('\n')}\n\n${enLines.join('\n')}`,
    };
  }
  if (sub.kind === 'status') {
    return inspectCurrentSession({ ...invocation, rawInput: '', rawArgs: '', args: [] }, compaction);
  }
  if (sub.kind === 'subcommand-typo') {
    const raw = sub.rawArgs ?? sub.typed;
    return {
      kind: 'error',
      text: bi(locale,
        `未识别子命令「${sub.typed}」，你是不是想运行 /compact ${sub.suggestion}？若要将其作为聚焦指令执行，请复制运行：/compact -- ${raw}`,
        `Unknown subcommand "${sub.typed}". Did you mean /compact ${sub.suggestion}? To run it as a focus instruction, copy: /compact -- ${raw}`),
    };
  }
  if (sub.kind === 'usage-error') {
    const suffix = sub.subcommand === 'restore' ? ' [backupId]' : '';
    const raw = sub.rawArgs ?? sub.subcommand;
    return {
      kind: 'error',
      text: bi(locale,
        `用法：/compact ${sub.subcommand}${suffix}。若要将其作为聚焦指令执行，请复制运行：/compact -- ${raw}`,
        `Usage: /compact ${sub.subcommand}${suffix}. To run it as a focus instruction, copy: /compact -- ${raw}`),
    };
  }
  if (sub.kind === 'focus-empty') {
    return {
      kind: 'error',
      text: bi(locale,
        '请在 /compact -- 后输入需要重点保留的聚焦指令（例如：/compact -- 保留 API 协议细节）。',
        'Enter a focus instruction after /compact -- (for example: /compact -- preserve API schema details).'),
    };
  }
  const session = invocation?.agent?.session;
  if (sub.kind === 'focus') {
    if (!session) {
      return {
        kind: 'error',
        text: bi(locale,
          '当前没有可用的活动会话，无法执行聚焦压缩。',
          'No active session available for focused compaction.'),
      };
    }
    try {
      const res = await compaction.compactNow(
        invocation.agent,
        invocation.signal,
        invocation.commandId,
        false,
        { focusInstruction: sub.focusInstruction },
      );
      if (!res) {
        return {
          kind: 'success',
          text: bi(locale,
            `当前会话暂无可压缩的历史范围（未执行聚焦指令：${sub.focusInstruction}）。`,
            `Nothing compactable in this session (focus not applied: ${sub.focusInstruction}).`),
        };
      }
      const chunks = Number.isInteger(res.chunks) && res.chunks > 0
        ? res.chunks
        : (Array.isArray(res.compactionIds) && res.compactionIds.length > 0 ? res.compactionIds.length : 1);
      const coveredTokens = typeof res.shadowedTokenCount === 'number' && Number.isFinite(res.shadowedTokenCount)
        ? res.shadowedTokenCount
        : null;
      const checkpointTokens = typeof res.checkpointTokens === 'number' && Number.isFinite(res.checkpointTokens)
        ? res.checkpointTokens
        : null;
      const zhStats = [`共提交 ${chunks} 段检查点`];
      const enStats = [`${chunks} checkpoint(s) committed`];
      if (coveredTokens !== null) {
        if (checkpointTokens !== null && coveredTokens >= checkpointTokens) {
          zhStats.push(`覆盖约 ${coveredTokens} tok（净缩减约 ${coveredTokens - checkpointTokens} tok）`);
          enStats.push(`covered ~${coveredTokens} tok (net saved ~${coveredTokens - checkpointTokens} tok)`);
        } else {
          zhStats.push(`覆盖源历史约 ${coveredTokens} tok`);
          enStats.push(`covered ~${coveredTokens} source tok`);
        }
      }
      if (Array.isArray(res.shadowedSeqs)) {
        zhStats.push(`覆盖 ${res.shadowedSeqs.length} 个消息节点`);
        enStats.push(`${res.shadowedSeqs.length} node(s)`);
      }
      if (res.provider && res.model) {
        zhStats.push(`摘要模型：${res.provider}/${res.model}`);
        enStats.push(`summary model: ${res.provider}/${res.model}`);
      }
      const zhTelemetry = formatTelemetryReceipt(res, 'zh');
      const enTelemetry = formatTelemetryReceipt(res, 'en');
      if (zhTelemetry) zhStats.push(zhTelemetry);
      if (enTelemetry) enStats.push(enTelemetry);
      const zhMissing = formatMissingFilesReceipt(res, 'zh');
      const enMissing = formatMissingFilesReceipt(res, 'en');
      if (zhMissing) zhStats.push(zhMissing);
      if (enMissing) enStats.push(enMissing);
      return {
        kind: 'success',
        text: bi(locale,
          `已完成聚焦压缩（聚焦指令：${sub.focusInstruction}）：${zhStats.join('，')}。`,
          `Focused compaction complete (focus: ${sub.focusInstruction}): ${enStats.join(', ')}.`),
        ...(typeof res.summarySeq === 'number' ? { sourceEventSeq: res.summarySeq } : {}),
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      return decorateCompactError(error, invocation, compaction);
    }
  }
  if (!session?.id) {
    return {
      kind: 'error',
      text: bi(locale,
        '当前没有可用的活动会话，无法执行该操作。',
        'No active session available for this command.'),
    };
  }
  if (sub.kind === 'backups') return runBackupsSubcommand(compaction, session, locale, invocation.signal);
  if (sub.kind === 'migrate') {
    if (typeof compaction?.migrateBiliSession !== 'function') {
      return {
        kind: 'error',
        text: bi(locale, 'Weave 兼容转换引擎不可用。', 'Weave migration engine is unavailable.'),
      };
    }
    const detection = detectBiliSession(session);
    if (!detection.detected) {
      return {
        kind: 'success',
        text: bi(locale,
          '当前会话未检测到未转换的 billion-context 格式，无需兼容转换。',
          'No unconverted billion-context history detected in this session.'),
      };
    }
    try {
      const res = await compaction.migrateBiliSession(session, {
        agent: invocation.agent,
        signal: invocation.signal,
        sourceCommandId: invocation.commandId,
        asyncRollingWave: true,
      });
      const zhMissing = formatMissingFilesReceipt(res, 'zh');
      const enMissing = formatMissingFilesReceipt(res, 'en');
      const restoreHintId = res.originalBackupId ?? res.backupId;
      if (res?.accepted === true && res?.completed === false) {
        const zhLines = [
          `已完成全量备份校验并启动 billion-context → Weave 后台兼容转换（当前 ${res.beforeTokens} tok）。`,
          `完整备份已校验：${res.backupId}${res.originalBackupId && res.originalBackupId !== res.backupId ? `（原始基线：${res.originalBackupId}）` : ''}`,
          `备份路径：${res.backupPath}`,
          '滚动压缩转换已在后台持续推进，可在对话输入框上方进度卡片查看实时状态。',
          res.snapshotOnly ? 'SQLite 快照仅供导出，不支持原地还原。' : `如需撤销转换，可执行：/compact restore ${restoreHintId}`,
          ...(zhMissing ? [zhMissing] : []),
        ];
        const enLines = [
          `Full backup verified and background billion-context → Weave conversion started (${res.beforeTokens} tok).`,
          `Verified backup: ${res.backupId}${res.originalBackupId && res.originalBackupId !== res.backupId ? ` (baseline: ${res.originalBackupId})` : ''}`,
          `Backup path: ${res.backupPath}`,
          'Rolling conversion continues in the background; check the composer progress card for live status.',
          res.snapshotOnly ? 'SQLite snapshot is export-only (no in-place restore).' : `To undo, run: /compact restore ${restoreHintId}`,
          ...(enMissing ? [enMissing] : []),
        ];
        return {
          kind: 'success',
          text: locale === 'en' ? enLines.join('\n') : locale === 'zh' ? zhLines.join('\n') : `${zhLines.join('\n')}\n${enLines.join('\n')}`,
        };
      }
      const tokenSummary = typeof res.afterTokens === 'number'
        ? `${res.beforeTokens} → ${res.afterTokens} tok`
        : `${res.beforeTokens} tok`;
      const zhLines = [
        `已完成 billion-context → Weave 兼容转换（${tokenSummary}）。`,
        `完整备份已校验：${res.backupId}${res.originalBackupId && res.originalBackupId !== res.backupId ? `（原始基线：${res.originalBackupId}）` : ''}`,
        `备份路径：${res.backupPath}`,
        res.snapshotOnly ? 'SQLite 快照仅供导出，不支持原地还原。' : `如需撤销转换，可执行：/compact restore ${restoreHintId}`,
        ...(zhMissing ? [zhMissing] : []),
      ];
      const enLines = [
        `Converted billion-context → Weave (${tokenSummary}).`,
        `Verified backup: ${res.backupId}${res.originalBackupId && res.originalBackupId !== res.backupId ? ` (baseline: ${res.originalBackupId})` : ''}`,
        `Backup path: ${res.backupPath}`,
        res.snapshotOnly ? 'SQLite snapshot is export-only (no in-place restore).' : `To undo, run: /compact restore ${restoreHintId}`,
        ...(enMissing ? [enMissing] : []),
      ];
      return {
        kind: 'success',
        text: locale === 'en' ? enLines.join('\n') : locale === 'zh' ? zhLines.join('\n') : `${zhLines.join('\n')}\n${enLines.join('\n')}`,
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      return { kind: 'error', text: appendMissingNoticeToErrorText(failureExplanation(error, null, null, { locale }) + diagnosticText(error, { locale }), locale, error) };
    }
  }
  if (sub.kind === 'restore') {
    if (typeof compaction?.restoreSessionBackupFor !== 'function') {
      return { kind: 'error', text: bi(locale, 'Weave 备份还原引擎不可用。', 'Weave backup restore engine is unavailable.') };
    }
    try {
      const res = await compaction.restoreSessionBackupFor(session.id, {
        backupId: sub.backupId,
        signal: invocation.signal,
      });
      if (res.requiresReopen || res.status === 'armed') {
        const zhLines = [
          `备份还原已就绪（备份编号：${res.backupId}）。还原将覆盖当前会话内容（执行前会先保存安全副本）。`,
          `备份路径：${res.backupPath}`,
          '当前会话已锁定写入；请关闭并重新打开当前会话（或重载 DSH）以加载还原后的历史。',
        ];
        const enLines = [
          `Backup restore armed (${res.backupId}). Restoring overwrites the current session (a safety copy is saved first).`,
          `Backup path: ${res.backupPath}`,
          'Writes are locked; close and reopen the session (or reload DSH) to load the restored history.',
        ];
        return {
          kind: 'success',
          text: locale === 'en' ? enLines.join('\n') : locale === 'zh' ? zhLines.join('\n') : `${zhLines.join('\n')}\n${enLines.join('\n')}`,
        };
      }
      const zhLines = [
        `已从备份 ${res.backupId} 覆盖还原当前会话（执行前已保存安全副本）。`,
        `备份路径：${res.backupPath}`,
        `目标日志：${res.targetPath}`,
      ];
      const enLines = [
        `Session overwritten from backup ${res.backupId} (a safety copy was saved first).`,
        `Backup path: ${res.backupPath}`,
        `Target log: ${res.targetPath}`,
        'Close and reopen the session (or reload DSH) if it was open in another view.',
      ];
      return {
        kind: 'success',
        text: locale === 'en' ? enLines.join('\n') : locale === 'zh' ? zhLines.join('\n') : `${zhLines.join('\n')}\n${enLines.join('\n')}`,
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      return { kind: 'error', text: appendMissingNoticeToErrorText(failureExplanation(error, null, null, { locale }) + diagnosticText(error, { locale }), locale, error) };
    }
  }
  if (sub.kind === 'resume') {
    if (typeof compaction?.resumeCompactionFor !== 'function') {
      return {
        kind: 'error',
        text: bi(locale, 'Weave 断点续传引擎不可用。', 'Weave resume engine is unavailable.'),
      };
    }
    try {
      const res = await compaction.resumeCompactionFor(session, {
        agent: invocation.agent,
        signal: invocation.signal,
        sourceCommandId: invocation.commandId,
        manualRetry: true,
        asyncRollingWave: false,
      });
      if (!res) {
        const state = compaction.sessionState?.read?.(session.id);
        if (state?.resumableCompaction) {
          return {
            kind: 'error',
            text: bi(locale,
              '本次续压未完成，压缩断点仍保留。请先查看压缩状态，确认可以继续后再执行 /compact resume。',
              'Resume did not finish. The checkpoint remains. Check compaction status before running /compact resume again.'),
          };
        }
        if (state?.continuationPending) {
          const key = compaction._keyOf?.(session) ?? session.id;
          if (compaction._recoveryBlocked?.has?.(key) || compaction._recoveryBlocked?.has?.(session.id) || state?.lastFailureCode === 'RECOVERY_REQUIRED') {
            return { kind: 'error', text: failureExplanation({ code: 'RECOVERY_REQUIRED' }, null, null, { locale }) };
          }
          try {
            assertPendingStructure(state.continuationPending);
            assertPendingSource(session, state.continuationPending);
          } catch (pendingError) {
            return { kind: 'error', text: failureExplanation(pendingError, null, null, { locale }) };
          }
          if (typeof compaction.compactNow === 'function') {
            const contRes = await compaction.compactNow(invocation.agent, invocation.signal, invocation.commandId, false);
            if (!contRes) {
              return {
                kind: 'success',
                text: bi(locale,
                  '已核验分页断点，当前无需进一步压缩。',
                  'Pending continuation checked; no further compaction needed.'),
              };
            }
            const contIds = contRes.compactionIds ?? (contRes.compactionId ? [contRes.compactionId] : []);
            const missingCont = formatMissingFilesReceipt(contRes, locale);
            return {
              kind: 'success',
              text: bi(locale,
                `已续传并完成分页断点（共提交 ${contIds.length || 1} 段检查点）。`,
                `Resumed pending continuation (${contIds.length || 1} checkpoint(s) committed).`) + (missingCont ? `\n${missingCont}` : ''),
            };
          }
          return {
            kind: 'error',
            text: bi(locale,
              '当前仍有分页断点，且续传引擎当前不可用。',
              'A page checkpoint remains, and automatic continuation resume is unavailable.'),
          };
        }
        return {
          kind: 'success',
          text: bi(locale,
            '当前会话没有待继续的压缩或转换任务。',
            'No pending compaction or migration job to resume in this session.'),
        };
      }
      if (res.alreadyRunning) {
        return {
          kind: 'success',
          text: bi(locale,
            '当前会话已有压缩或转换任务正在进行中。',
            'A compaction or migration job is already running in this session.'),
        };
      }
      const ids = res.compactionIds ?? (res.compactionId ? [res.compactionId] : []);
      const missingNotice = formatMissingFilesReceipt(res, locale);
      const missingSuffix = missingNotice ? `\n${missingNotice}` : '';
      if (res.completed === false && res.remainingSeqsCount > 0) {
        return {
          kind: 'success',
          text: bi(locale,
            `本次续压已提交 ${ids.length} 段检查点，剩余 ${res.remainingSeqsCount} 条消息待处理。可执行 /compact resume 继续。`,
            `Resume committed ${ids.length} checkpoint(s); ${res.remainingSeqsCount} message(s) remain. Run /compact resume to continue.`) + missingSuffix,
        };
      }
      return {
        kind: 'success',
        text: bi(locale,
          `已继续并完成剩余压缩任务（共提交 ${ids.length || 1} 段检查点）。`,
          `Resumed and completed remaining compaction (${ids.length || 1} checkpoint(s) committed).`) + missingSuffix,
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      return { kind: 'error', text: appendMissingNoticeToErrorText(failureExplanation(error, null, null, { locale }) + diagnosticText(error, { locale }), locale, error) };
    }
  }
  if (sub.kind === 'cancel') {
    if (typeof compaction?.cancelActiveCompactionFor !== 'function') {
      return { kind: 'error', text: bi(locale, 'Weave 压缩取消接口不可用。', 'Weave cancel API is unavailable.') };
    }
    const res = compaction.cancelActiveCompactionFor(session.id);
    if (res?.cancelled) {
      return {
        kind: 'success',
        text: bi(locale,
          '已请求暂停当前压缩或转换任务。请等待任务停止，若压缩状态显示有可用断点，可执行 /compact resume。',
          'Pause requested. Check for a resumable checkpoint once the task stops and run /compact resume if available.'),
      };
    }
    if (compaction.progressTracker?.hasActiveRun?.(session.id) || compaction._busy?.has?.(session)) {
      return {
        kind: 'success',
        text: bi(locale,
          '当前任务仍在处理，暂时无法再次请求暂停。请等待状态更新。',
          'The task is still active. Wait for the status to update.'),
      };
    }
    return {
      kind: 'success',
      text: bi(locale,
        '当前会话没有正在进行的压缩或转换任务。',
        'No active compaction or migration task in this session.'),
    };
  }
  if (sub.kind === 'skip-once') {
    if (typeof compaction?.armSkipCompactionOnce !== 'function') {
      return { kind: 'error', text: bi(locale, 'Weave 单次跳过接口不可用。', 'One-shot skip is unavailable.') };
    }
    try {
      await compaction.armSkipCompactionOnce(session, { signal: invocation.signal });
      return {
        kind: 'success',
        text: bi(locale,
          '已挂起单次跳过，本条消息处理完前不触发软压力压缩，请重新发送消息',
          'One-shot skip armed for the next turn (soft pressure skipped). Please resend your message.'),
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      if (error?.code === 'RESUMABLE_COMPACTION_PENDING') {
        return {
          kind: 'error',
          text: bi(locale,
            '当前存在待续传的压缩断点，暂不能挂起单次跳过。请先执行 /compact resume 继续或 /compact discard 放弃断点。',
            'Cannot arm one-shot skip while a continuation checkpoint is pending. Run /compact resume to continue or /compact discard to clear it first.'),
        };
      }
      return { kind: 'error', text: failureExplanation(error, null, null, { locale }) + diagnosticText(error, { locale }) };
    }
  }
  if (sub.kind === 'reset-window') {
    if (typeof compaction?.clearSessionWindowLock !== 'function') {
      return { kind: 'error', text: bi(locale, 'Weave 会话窗口重置接口不可用。', 'Session window reset is unavailable.') };
    }
    try {
      const res = compaction.clearSessionWindowLock(session);
      return {
        kind: 'success',
        text: res?.cleared
          ? bi(locale,
              '已清除当前会话窗口锁，下次请求将重新探测路由窗口（检查点与备份均已保留）。',
              'Cleared session window lock. The next request will re-probe the route window (checkpoints and backups preserved).')
          : bi(locale,
              '当前会话未保存窗口锁，下次请求将直接探测路由窗口。',
              'No persisted session window lock found; the next request will probe the route window.'),
      };
    } catch (error) {
      return { kind: 'error', text: failureExplanation(error, null, null, { locale }) };
    }
  }
  if (sub.kind === 'discard') {
    if (typeof compaction?.discardResumableFor !== 'function') {
      return {
        kind: 'error',
        text: bi(locale, 'Weave 断点清理接口不可用。', 'Weave checkpoint discard API is unavailable.'),
      };
    }
    if (compaction?.progressTracker?.hasActiveRun?.(session.id) || compaction?._busy?.has?.(session)) {
      return {
        kind: 'error',
        text: bi(locale,
          '当前会话有压缩任务正在运行，请先执行 /compact cancel 暂停后再放弃。',
          'A compaction task is running; pause it with /compact cancel before discarding.'),
      };
    }
    const res = compaction.discardResumableFor(session.id);
    if (res?.discarded || res?.clearedContinuation) {
      const backups = await tryReadSessionBackups(compaction, session.id);
      if (!backups) return {
        kind: 'success',
        text: bi(locale, '已放弃当前会话未完成的压缩断点进度。无法确认备份状态。',
          'Discarded pending compaction checkpoint progress. Unable to confirm backup status.'),
      };
      const backupCount = backups.length;
      return {
        kind: 'success',
        text: backupCount > 0
          ? bi(locale,
              `已放弃当前会话未完成的压缩断点进度（已有 ${backupCount} 份完整会话备份仍完整保留）。`,
              `Discarded pending compaction checkpoint progress (${backupCount} full backup(s) remain intact).`)
          : bi(locale,
              '已放弃当前会话未完成的压缩断点进度（当前会话暂无已保存的完整会话备份）。',
              'Discarded pending compaction checkpoint progress (no full session backup exists for this session).'),
      };
    }
    return {
      kind: 'success',
      text: bi(locale,
        '当前会话没有可放弃的未完成压缩进度。',
        'No pending compaction progress to discard in this session.'),
    };
  }
  if (sub.kind === 'reset') {
    if (typeof compaction?.resetBreakerFor !== 'function') {
      return {
        kind: 'error',
        text: bi(locale, 'Weave 熔断重置接口不可用。', 'Weave breaker reset API is unavailable.'),
      };
    }
    if (compaction?.progressTracker?.hasActiveRun?.(session.id) || compaction?._busy?.has?.(session)) {
      return {
        kind: 'error',
        text: bi(locale,
          '当前会话有压缩或迁移任务正在运行，请先等待完成或执行 /compact cancel 暂停后再重置熔断状态。',
          'A compaction or migration task is running; wait for completion or run /compact cancel before resetting the breaker.'),
      };
    }
    try {
      const res = await compaction.resetBreakerFor(session);
      if (res?.rebuilt) {
        return {
          kind: 'success',
          text: bi(locale,
            '检测到原状态文件损坏（STATE_INVALID），确认无未决恢复事务后已原子重建干净状态并重置熔断。',
            'State file was invalid (STATE_INVALID). Verified no pending recovery and rebuilt a clean state with breaker reset.'),
        };
      }
      if (res?.reset) {
        const prev = Number.isSafeInteger(res.previousFailures) ? res.previousFailures : 0;
        const stoppedNoteZh = res.wasStopped ? '、已解除熔断锁定' : '';
        const stoppedNoteEn = res.wasStopped ? ', breaker unlocked' : '';
        return {
          kind: 'success',
          text: bi(locale,
            `已重置当前会话压缩熔断状态（失败计数已由 ${prev} 清零${stoppedNoteZh}；窗口观测值与未完成断点均已保留）。`,
            `Reset session breaker state (cleared ${prev} failure(s)${stoppedNoteEn}; window observations and pending checkpoints preserved).`),
        };
      }
      return {
        kind: 'success',
        text: bi(locale,
          '当前会话未处于熔断或连续失败状态，无需重置。',
          'Session breaker is not tripped or failing; no reset needed.'),
      };
    } catch (error) {
      if (error?.code === 'busy') {
        return {
          kind: 'error',
          text: bi(locale,
            '当前会话有压缩或迁移任务正在运行，请先等待完成或暂停后再执行 /compact reset。',
            'A compaction or migration task is running; wait or pause it before running /compact reset.'),
        };
      }
      if (error?.code === 'RECOVERY_REQUIRED') {
        return {
          kind: 'error',
          text: bi(locale,
            '检测到当前会话存在未完成的压缩恢复事务（RECOVERY_REQUIRED），已拒绝重置以避免破坏恢复链；请先重载 DSH 或完成恢复后再试。',
            'Refused to reset while compaction recovery is pending (RECOVERY_REQUIRED). Reload DSH or finish recovery first.'),
        };
      }
      if (error?.code === 'STATE_LOCKED') {
        return {
          kind: 'error',
          text: bi(locale,
            '状态文件正在被其他写入持有锁（STATE_LOCKED），请稍后重试。',
            'State file is locked by another writer (STATE_LOCKED). Retry shortly.'),
        };
      }
      return { kind: 'error', text: failureExplanation(error, null, null, { locale }) + diagnosticText(error, { locale }) };
    }
  }
  if (sub.kind === 'full-fold') {
    if (!session) {
      return {
        kind: 'error',
        text: bi(locale,
          '当前没有可用的活动会话，无法执行全量压缩。',
          'No active session available for full compaction.'),
      };
    }
    try {
      const res = await compaction.compactNow(
        invocation.agent,
        invocation.signal,
        invocation.commandId,
        false,
        {
          fullFold: true,
          ...(sub.focusInstruction ? { focusInstruction: sub.focusInstruction } : {}),
        },
      );
      if (!res) {
        return {
          kind: 'success',
          text: sub.focusInstruction
            ? bi(locale,
                `当前会话暂无可压缩的历史范围（未执行全量聚焦指令：${sub.focusInstruction}）。`,
                `Nothing compactable in this session (full-fold focus not applied: ${sub.focusInstruction}).`)
            : bi(locale,
                '当前会话暂无可压缩的历史范围。',
                'Nothing compactable in this session.'),
        };
      }
      const chunks = Number.isInteger(res.chunks) && res.chunks > 0
        ? res.chunks
        : (Array.isArray(res.compactionIds) && res.compactionIds.length > 0 ? res.compactionIds.length : 1);
      const coveredTokens = typeof res.shadowedTokenCount === 'number' && Number.isFinite(res.shadowedTokenCount)
        ? res.shadowedTokenCount
        : null;
      const checkpointTokens = typeof res.checkpointTokens === 'number' && Number.isFinite(res.checkpointTokens)
        ? res.checkpointTokens
        : null;
      const zhStats = [`共提交 ${chunks} 段检查点`];
      const enStats = [`${chunks} checkpoint(s) committed`];
      if (coveredTokens !== null) {
        if (checkpointTokens !== null && coveredTokens >= checkpointTokens) {
          zhStats.push(`覆盖约 ${coveredTokens} tok（净缩减约 ${coveredTokens - checkpointTokens} tok）`);
          enStats.push(`covered ~${coveredTokens} tok (net saved ~${coveredTokens - checkpointTokens} tok)`);
        } else {
          zhStats.push(`覆盖源历史约 ${coveredTokens} tok`);
          enStats.push(`covered ~${coveredTokens} source tok`);
        }
      }
      if (Array.isArray(res.shadowedSeqs)) {
        zhStats.push(`覆盖 ${res.shadowedSeqs.length} 个消息节点`);
        enStats.push(`${res.shadowedSeqs.length} node(s)`);
      }
      const retainedTailCount = Array.isArray(res.retainedOriginalSeqs) ? res.retainedOriginalSeqs.length : 0;
      if (retainedTailCount > 0) {
        zhStats.push(`保留未缩减尾部 ${retainedTailCount} 条消息`);
        enStats.push(`retained ${retainedTailCount} unshrinkable tail message(s)`);
      }
      if (res.provider && res.model) {
        zhStats.push(`摘要模型：${res.provider}/${res.model}`);
        enStats.push(`summary model: ${res.provider}/${res.model}`);
      }
      const zhTelemetry = formatTelemetryReceipt(res, 'zh');
      const enTelemetry = formatTelemetryReceipt(res, 'en');
      if (zhTelemetry) zhStats.push(zhTelemetry);
      if (enTelemetry) enStats.push(enTelemetry);
      const zhMissing = formatMissingFilesReceipt(res, 'zh');
      const enMissing = formatMissingFilesReceipt(res, 'en');
      if (zhMissing) zhStats.push(zhMissing);
      if (enMissing) enStats.push(enMissing);
      const zhJoin = zhStats.join('，');
      const enJoin = enStats.join(', ');
      return {
        kind: 'success',
        text: res.resumedSavedRange || res.continuation?.resumedPages > 0
          ? bi(locale,
              `本次按原断点范围续压，${zhJoin}。如需折叠新增消息，请在续压完成后再执行 /compact --all。`,
              `Resumed saved range (${enJoin}). Run /compact --all again afterwards to fold newer messages.`)
          : retainedTailCount > 0
            ? sub.focusInstruction
              ? bi(locale,
                  `已提交 ${chunks} 段聚焦压缩，尾部 ${retainedTailCount} 条消息无法继续缩减已原样保留（聚焦指令：${sub.focusInstruction}）：${zhJoin}。`,
                  `Committed ${chunks} focused checkpoint(s); ${retainedTailCount} tail message(s) could not be shrunk further (focus: ${sub.focusInstruction}): ${enJoin}.`)
              : bi(locale,
                  `已提交 ${chunks} 段压缩，尾部 ${retainedTailCount} 条消息无法继续缩减已原样保留：${zhJoin}。`,
                  `Committed ${chunks} checkpoint(s); ${retainedTailCount} tail message(s) could not be shrunk further: ${enJoin}.`)
            : sub.focusInstruction
              ? bi(locale,
                  `已完成全量聚焦压缩（聚焦指令：${sub.focusInstruction}）：${zhJoin}。`,
                  `Full focused compaction complete (focus: ${sub.focusInstruction}): ${enJoin}.`)
              : bi(locale,
                  `已完成全量手动压缩（已折叠尾部保留区）：${zhJoin}。`,
                  `Full manual compaction complete (tail retention folded): ${enJoin}.`),
        ...(typeof res.summarySeq === 'number' ? { sourceEventSeq: res.summarySeq } : {}),
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      return decorateCompactError(error, invocation, compaction);
    }
  }
  return null;
}

// Only the explicit resume command grants another bounded attempt. A plain
// host command can otherwise enter maintenance and renew the grant implicitly.
function requiresExplicitResume(compaction, invocation, sub) {
  const id = invocation?.agent?.session?.id;
  if (!id || !['default', 'focus', 'full-fold', 'migrate'].includes(sub.kind)) return false;
  try {
    const job = compaction?.sessionState?.read?.(id)?.resumableCompaction;
    return job?.status === 'paused_budget' || job?.trigger === 'migration';
  } catch {
    return false;
  }
}

export function decorateCompactCommand(definition, compaction) {
  if (definition?.name !== 'compact' || typeof definition.handler !== 'function') return definition;
  return {...definition, input: {
    ...(definition.input ?? {}),
    hint: '/compact [--all|migrate|backups|restore [backupId]|resume|cancel|discard|reset|skip-once|reset-window|status|help] 或 /compact [--all] -- <focus>',
  }, async handler(invocation) {
    const sub = parseCompactSubcommand(invocation);
    const locale = resolveCommandLocale(invocation, compaction);
    if (requiresExplicitResume(compaction, invocation, sub)) {
      return {
        kind: 'error',
        text: bi(locale,
          '已保留压缩断点。请执行 /compact resume 有界续跑，或执行 /compact discard 放弃断点。',
          'A compaction checkpoint is retained. Run /compact resume to continue or /compact discard to discard it.'),
      };
    }
    if (
      sub.kind !== 'default' &&
      !((sub.kind === 'focus' || sub.kind === 'full-fold') && typeof compaction?.compactNow !== 'function')
    ) {
      const heartbeatInvocation = invocation?.rawInput ? { ...invocation, rawInput: '' } : invocation;
      try {
        return await withCommandHeartbeat(heartbeatInvocation, () => runWeaveSubcommand(sub, invocation, compaction));
      } catch (error) {
        if (invocation?.signal?.aborted) throw error;
        return decorateCompactError(error, invocation, compaction);
      }
    }
    let result;
    const heartbeatInvocation = invocation?.rawInput &&
      (/^\s*\/compact\s*$/i.test(invocation.rawInput) || sub.kind === 'focus' || sub.kind === 'full-fold')
      ? { ...invocation, rawInput: '' }
      : invocation;
    try { result = await withCommandHeartbeat(heartbeatInvocation, () => definition.handler(invocation)); }
    catch(error) {
      const diagnostic=compaction?.failureForCommand?.(invocation.agent?.session,invocation.commandId);
      if(invocation.signal?.aborted || !diagnostic)throw error;
      const telemetry=compaction?.telemetryForCommand?.(invocation.agent?.session,invocation.commandId);
      const errObj = error?.code || error?.failureCode ? error : { code: diagnostic.code, ...(diagnostic.status ? { status: diagnostic.status } : {}) };
      const head = locale === 'bilingual' && typeof diagnostic.explanation === 'string' && diagnostic.explanation
        ? diagnostic.explanation
        : failureExplanation(errObj, null, null, { locale });
      return {kind:'error',text:appendMissingNoticeToErrorText(head+diagnosticText(diagnostic, { locale }), locale, error, diagnostic, telemetry)};
    }
    if (result?.kind === 'success' && !invocation.signal?.aborted) {
      const telemetry = compaction?.telemetryForCommand?.(invocation.agent?.session, invocation.commandId);
      const telemetrySummary = formatTelemetryReceipt(telemetry, locale);
      const missingNotice = formatMissingFilesReceipt(telemetry, locale);
      const extraLines = [telemetrySummary, missingNotice].filter(
        (line) => line && (typeof result.text !== 'string' || !result.text.includes(line)),
      );
      if (extraLines.length > 0 && typeof result.text === 'string') {
        return { ...result, text: `${result.text}\n${extraLines.join('\n')}` };
      }
      return result;
    }
    if (result?.kind !== 'error' || invocation.signal?.aborted) return result;
    const telemetry = compaction?.telemetryForCommand?.(invocation.agent?.session, invocation.commandId);
    const diagnostic=compaction?.failureForCommand?.(invocation.agent?.session,invocation.commandId);
    if(diagnostic){
      const head = locale === 'bilingual' && typeof diagnostic.explanation === 'string' && diagnostic.explanation
        ? diagnostic.explanation
        : failureExplanation({ code: diagnostic.code, ...(diagnostic.status ? { status: diagnostic.status } : {}) }, null, null, { locale });
      return {...result,text:appendMissingNoticeToErrorText(head+diagnosticText(diagnostic, { locale }), locale, result, diagnostic, telemetry)};
    }
    const budget=budgetForCommand(invocation.agent?.session,invocation.commandId);
    if(budget)return {...result,text:appendMissingNoticeToErrorText(continuationBudgetText(budget, { locale }), locale, result, telemetry)};
    const timeout = timeoutForCommand(invocation.agent?.session, invocation.commandId);
    if (timeout) return {...result,text:appendMissingNoticeToErrorText(summaryTimeoutText(timeout, { locale }), locale, result, telemetry)};
    if (typeof result.text !== 'string') return result;
    const withMissing = appendMissingNoticeToErrorText(result.text, locale, result, telemetry);
    return withMissing === result.text ? result : { ...result, text: withMissing };
  }};
}
// A separate command keeps every existing /compact <focus> invocation intact.
// It never accepts a user-supplied session id or starts maintenance.
function inspectCurrentSession(invocation, engine) {
  const locale = resolveCommandLocale(invocation, engine);
  if (invocation.rawInput?.trim() || invocation.rawArgs?.trim() || invocation.args?.length) {
    return { kind: 'error', text: bi(locale, '用法：/weave-status', 'Usage: /weave-status') };
  }
  const agent = invocation.agent;
  let report;
  try {
    const id = agent?.session?.id;
    if (id) report = engine._runtime?.inspectSession?.(id, agent, engine);
  } catch { /* Optional host services can disappear during a reload. */ }
  if (report?.binding !== 'weave') {
    return {
      kind: 'success',
      text: bi(locale,
        '当前会话的压缩引擎尚未确认，请检查 Weave 设置。',
        'Session compaction binding is unknown. Check Weave settings.'),
    };
  }
  const version = safePluginVersion(report.engineVersion) ?? 'unknown';
  const auto = typeof report.auto === 'boolean' ? report.auto : 'unknown';
  const zhLines = [`当前会话已绑定 Weave ${version} · auto=${auto}`];
  const enLines = [`Session bound to Weave ${version} · auto=${auto}`];
  const budget = buildWindowBudgetStatus(report);
  const effectiveWin = budget.workingWindow ?? report.workingWindow ?? null;
  const winSource = report.windowSource ?? null;
  const thresholdTok = budget.thresholdTokens ?? report.thresholdTokens ?? null;
  const thresholdPct = typeof report.thresholdRatio === 'number' && Number.isFinite(report.thresholdRatio)
    ? `${Math.round(report.thresholdRatio * 100)}%`
    : null;
  const zhWinParts = [];
  const enWinParts = [];
  if (Number.isFinite(effectiveWin) && effectiveWin > 0) {
    const winFmt = effectiveWin.toLocaleString('en-US');
    const srcTag = winSource ? ` (${winSource}${budget.largeWindowSoftCapApplied ? ', soft-cap' : ''})` : (budget.largeWindowSoftCapApplied ? ' (soft-cap)' : '');
    zhWinParts.push(`工作窗口 ${winFmt}${srcTag}`);
    enWinParts.push(`Working window ${winFmt}${srcTag}`);
  } else if (winSource) {
    zhWinParts.push(`窗口来源：${winSource}`);
    enWinParts.push(`Window source: ${winSource}`);
  }
  if (Number.isFinite(thresholdTok) && thresholdTok > 0) {
    const trigFmt = thresholdTok.toLocaleString('en-US');
    const pctTag = thresholdPct ? ` (${thresholdPct})` : '';
    zhWinParts.push(`触发线 ${trigFmt}${pctTag}`);
    enWinParts.push(`Trigger ${trigFmt}${pctTag}`);
  } else if (thresholdPct) {
    zhWinParts.push(`触发比例 ${thresholdPct}`);
    enWinParts.push(`Trigger ratio ${thresholdPct}`);
  }
  if (budget.largeWindowSoftCapApplied) {
    const reduction = budget.effectiveMinimumReductionRatio.toLocaleString('en-US', { style: 'percent', maximumFractionDigits: 4 });
    zhWinParts.push(`自动最小缩减 ${reduction} · 可通过 windowProviderMap 或 largeWindowSoftCapTokens: 0 覆盖`);
    enWinParts.push(`Min auto reduction ${reduction} · Override windowProviderMap or largeWindowSoftCapTokens: 0`);
  }
  if (zhWinParts.length > 0) zhLines.push(zhWinParts.join(' · '));
  if (enWinParts.length > 0) enLines.push(enWinParts.join(' · '));
  if (report.summaryRoute) {
    const fbCount = Number.isSafeInteger(report.summarizationFallbacksCount) ? report.summarizationFallbacksCount : 0;
    const zhRoute = report.summaryRoute === 'session' ? '跟随会话' : report.summaryRoute;
    const enRoute = report.summaryRoute === 'session' ? 'follow session' : report.summaryRoute;
    const zhFb = fbCount > 0 ? `（+${fbCount} 个备选）` : '';
    const enFb = fbCount > 0 ? ` (+${fbCount} fallback(s))` : '';
    zhLines.push(`摘要模型：${zhRoute}${zhFb}`);
    enLines.push(`Summary route: ${enRoute}${enFb}`);
  }
  const zhAlerts = [];
  const enAlerts = [];
  if (report.stopped) { zhAlerts.push('熔断=已触发'); enAlerts.push('breaker=tripped'); }
  else if (report.failures > 0) { zhAlerts.push(`连续失败=${report.failures}`); enAlerts.push(`failures=${report.failures}`); }
  if (report.skipOnceArmed) { zhAlerts.push('单次跳过=已挂起'); enAlerts.push('skip-once=armed'); }
  if (report.hasResumable) { zhAlerts.push('断点=可续传'); enAlerts.push('checkpoint=resumable'); }
  if (report.hasPendingContinuation) { zhAlerts.push('分页续传=待继续'); enAlerts.push('continuation=pending'); }
  if (zhAlerts.length > 0) {
    zhLines.push('状态：' + zhAlerts.join(' · '));
    enLines.push('State: ' + enAlerts.join(' · '));
  }
  return {
    kind: 'success',
    text: locale === 'en' ? enLines.join('\n') : locale === 'zh' ? zhLines.join('\n') : `${zhLines.join('\n')}\n${enLines.join('\n')}`,
  };
}

function isFiberDisposedOrInactive(ctx) {
  const fiber = ctx?.fiber;
  if (!fiber || typeof fiber !== 'object') return false;
  if (fiber.isDisposed === true || fiber.isLive === false) return true;
  return fiber.isDisposed === undefined && fiber.uid === null;
}

export async function apply(ctx) {
  const host = await ctx.loader.import('@deepseek-ai/dsh-command-compact', () => '');
  if (typeof host?.apply !== 'function') throw new Error('Host compact command implementation is unavailable.');
  if (isFiberDisposedOrInactive(ctx)) return undefined;
  ctx.effect(() => {
    try {
      return ctx.commands.register({
        definitionId: 'dsh-compaction-weave/status',
        name: 'weave-status',
        recordInput: false,
        description: '只读检查当前会话的 Weave 引擎',
        handler: async invocation => inspectCurrentSession(invocation, ctx.compaction),
      });
    } catch {
      // A name collision must not prevent the host compact command from mounting.
      return undefined;
    }
  }, 'compaction-weave: read-only session status');
  return host.apply({
    compaction:ctx.compaction,
    commands:{register:definition=>ctx.commands.register(decorateCompactCommand(definition,ctx.compaction))},
    effect:ctx.effect.bind(ctx),
  });
}
export default {name,inject,apply};
