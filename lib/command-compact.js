import {buildWindowBudgetStatus, diagnosticText, failureExplanation, sanitizeCompactionTelemetry} from './failure-diagnostics.js';
// Keep host validation, cancellation and success. Decorate failures using only
// this invocation's diagnostic receipt, with durable timeout/budget fallback.
// Also provide Weave subcommands: /compact --all [--] [focus], /compact migrate, /compact backups, /compact restore [backupId],
// /compact resume, /compact cancel, /compact discard, /compact reset, and one-shot /compact <focus>.
import { summaryTimeoutText, timeoutForCommand } from './summary-timeout.js';
import { withCommandHeartbeat } from './command-heartbeat.js';
import {continuationBudgetText,budgetForCommand} from './continuation-budget.js';
import { detectBiliSession } from './foreign-fold.js';
import { safePluginVersion } from './version.js';
export const name = 'compaction-weave-command-compact';
export const inject = ['commands','compaction','loader'];

export const MAX_FOCUS_INSTRUCTION_CHARS = 500;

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
  if (sub === 'restore' && parts.length > 2) {
    return { kind: 'usage-error', subcommand: 'restore' };
  }
  const focusInstruction = sanitizeFocusInstruction(argText);
  return focusInstruction ? { kind: 'focus', focusInstruction } : { kind: 'default' };
}

function formatMissingFilesReceipt(res) {
  const count = Number.isInteger(res?.skippedMissingFilesCount) && res.skippedMissingFilesCount > 0
    ? res.skippedMissingFilesCount
    : (Array.isArray(res?.missingFileAttachments) ? res.missingFileAttachments.length : 0);
  return count > 0
    ? `已跳过 ${count} 个宿主存储中已缺失的历史文件附件（已在检查点提醒 AI 原文件丢失）`
    : '';
}

function formatTelemetryReceipt(rawTelemetry) {
  const telemetry = sanitizeCompactionTelemetry(rawTelemetry);
  if (!telemetry) return '';
  const parts = [];
  if (telemetry.stagePath) parts.push(`路径：${telemetry.stagePath}`);
  if (telemetry.summaryInputMode) parts.push(`输入：${telemetry.summaryInputMode}`);
  if (Number.isSafeInteger(telemetry.auditRejectCount) && telemetry.auditRejectCount > 0) {
    parts.push(`审计重试：${telemetry.auditRejectCount} 次`);
  }
  if (telemetry.auditFallbackUsed === true) {
    parts.push('受控兜底：是');
  }
  if (telemetry.windowSource === 'fallback') {
    const winText = Number.isSafeInteger(telemetry.fallbackWindow) && telemetry.fallbackWindow > 0
      ? ` ${telemetry.fallbackWindow}`
      : '';
    parts.push(`窗口来源：回退上限${winText}（可在 cordis.patch.yml 的 windowProviderMap 中指定）`);
  }
  const b = telemetry.checkpointBreakdownBytes;
  if (b) {
    const total = (b.proseBytes ?? 0) + (b.verbatimUserBytes ?? 0) + (b.reinjectBytes ?? 0) + (b.metadataBytes ?? 0);
    if (total > 0) {
      parts.push(
        `构成：散文 ${b.proseBytes ?? 0} B / 原话 ${b.verbatimUserBytes ?? 0} B / 重注入 ${b.reinjectBytes ?? 0} B / 元数据 ${b.metadataBytes ?? 0} B`,
      );
    }
  }
  return parts.join('，');
}

function appendMissingNoticeToErrorText(text, ...sources) {
  if (typeof text !== 'string') return text;
  let missingNotice = '';
  for (const src of sources) {
    const candidate = formatMissingFilesReceipt(src);
    if (candidate) {
      missingNotice = candidate;
      break;
    }
  }
  if (!missingNotice || text.includes(missingNotice)) return text;
  return `${text}\n${missingNotice}`;
}

function decorateCompactError(error, invocation, compaction) {
  const session = invocation?.agent?.session;
  const commandId = invocation?.commandId;
  const telemetry = compaction?.telemetryForCommand?.(session, commandId) ?? null;
  const diagnostic = compaction?.failureForCommand?.(session, commandId);
  if (diagnostic) {
    return { kind: 'error', text: appendMissingNoticeToErrorText(diagnostic.explanation + diagnosticText(diagnostic), error, diagnostic, telemetry) };
  }
  const budget = budgetForCommand(session, commandId);
  if (budget) {
    return { kind: 'error', text: appendMissingNoticeToErrorText(continuationBudgetText(budget), error, telemetry) };
  }
  const timeout = timeoutForCommand(session, commandId);
  if (timeout) {
    return { kind: 'error', text: appendMissingNoticeToErrorText(summaryTimeoutText(timeout), error, telemetry) };
  }
  const directBudget = continuationBudgetText(error);
  if (directBudget) {
    return { kind: 'error', text: appendMissingNoticeToErrorText(directBudget + diagnosticText(error), error, telemetry) };
  }
  const directTimeout = summaryTimeoutText(error);
  if (directTimeout) {
    return { kind: 'error', text: appendMissingNoticeToErrorText(directTimeout + diagnosticText(error), error, telemetry) };
  }
  return { kind: 'error', text: appendMissingNoticeToErrorText(failureExplanation(error) + diagnosticText(error), error, telemetry) };
}

async function runWeaveSubcommand(sub, invocation, compaction) {
  if (sub.kind === 'usage-error') {
    return { kind: 'error', text: `用法：/compact ${sub.subcommand}${sub.subcommand === 'restore' ? ' [backupId]' : ''}。聚焦指令请使用 /compact -- <focus>。` };
  }
  if (sub.kind === 'focus-empty') {
    return { kind: 'error', text: '请在 /compact -- 后输入需要重点保留的聚焦指令（例如：/compact -- 保留 API 协议细节）。' };
  }
  const session = invocation?.agent?.session;
  if (sub.kind === 'focus') {
    if (!session) {
      return { kind: 'error', text: '当前没有可用的活动会话，无法执行聚焦压缩。' };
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
          text: `当前会话暂无可压缩的历史范围（未执行聚焦指令：${sub.focusInstruction}）。`,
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
      const stats = [`共提交 ${chunks} 段检查点`];
      if (coveredTokens !== null) {
        if (checkpointTokens !== null && coveredTokens >= checkpointTokens) {
          stats.push(`覆盖约 ${coveredTokens} tok（净缩减约 ${coveredTokens - checkpointTokens} tok）`);
        } else {
          stats.push(`覆盖源历史约 ${coveredTokens} tok`);
        }
      }
      if (Array.isArray(res.shadowedSeqs)) stats.push(`覆盖 ${res.shadowedSeqs.length} 个消息节点`);
      if (res.provider && res.model) stats.push(`摘要模型：${res.provider}/${res.model}`);
      const telemetrySummary = formatTelemetryReceipt(res);
      if (telemetrySummary) stats.push(telemetrySummary);
      const missingNotice = formatMissingFilesReceipt(res);
      if (missingNotice) stats.push(missingNotice);
      return {
        kind: 'success',
        text: `已完成聚焦压缩（聚焦指令：${sub.focusInstruction}）：${stats.join('，')}。`,
        ...(typeof res.summarySeq === 'number' ? { sourceEventSeq: res.summarySeq } : {}),
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      return decorateCompactError(error, invocation, compaction);
    }
  }
  if (!session?.id) {
    return { kind: 'error', text: '当前没有可用的活动会话，无法执行该操作。' };
  }
  if (sub.kind === 'backups') {
    const backups = typeof compaction?.listSessionBackupsFor === 'function'
      ? compaction.listSessionBackupsFor(session.id)
      : compaction?.backupStore?.list?.(session.id) ?? [];
    const summary = typeof compaction?.summarizeBackupsFor === 'function'
      ? compaction.summarizeBackupsFor(session.id)
      : compaction?.backupStore?.summarize?.(session.id) ?? null;
    let pending = null;
    try { pending = compaction?.backupStore?.readPendingRestore?.(session.id) ?? null; } catch {}
    const lines = [];
    let targetKind = 'unknown';
    if (pending || backups.some(b => b.present && !b.snapshotOnly)) {
      try {
        targetKind = await compaction?.sessionRestoreKindFor?.(session.id, invocation.signal) ?? 'unknown';
      } catch (error) {
        if (invocation.signal?.aborted) throw error;
      }
      if (targetKind === 'sqlite') lines.push('当前会话为 SQLite，旧 JSONL 备份不可直接还原。');
      else if (targetKind !== 'jsonl') lines.push('无法确认当前会话的存储位置，暂时无法判断备份能否直接还原。');
    }
    if (pending) {
      lines.push(targetKind === 'jsonl'
        ? `待执行还原：${pending.backupId}（关闭并重新打开当前会话或重载 DSH 后自动生效）。`
        : `待还原记录：${pending.backupId}（未确认可执行）。`);
    }
    if (!backups.length) {
      lines.push('当前会话暂无已保存的 Weave 完整会话备份。');
    } else {
      lines.push(`当前会话共有 ${backups.length} 份 Weave 备份（最新在前）：`);
      for (const b of backups.slice(0, 10)) {
        const sizeStr = formatBackupBytes(b.bytes);
        const timeStr = formatBackupTimestamp(b.createdAt);
        const nodeStr = typeof b.surfaceNodeCount === 'number' ? ` | ${b.surfaceNodeCount} 节点` : '';
        const baselineTag = b.isBaseline || (summary?.originalBackupId && b.backupId === summary.originalBackupId) ? ' [原始基线]' : '';
        const statusStr = !b.present ? '缺失' : b.snapshotOnly ? 'SQLite 快照，不支持原地还原'
          : targetKind === 'sqlite' ? 'JSONL 备份已保存'
          : targetKind === 'jsonl' ? '可用' : '可用（仅确认备份文件存在）';
        lines.push(`- ${b.backupId}${baselineTag} | ${timeStr} | ${b.encoding ?? 'none'} | ${sizeStr}${nodeStr} | ${b.reason ?? 'manual'} | ${statusStr}\n  ${b.backupPath ?? b.backupDir ?? ''}`);
      }
      const restorable = targetKind === 'jsonl' && backups.find(b => b.present && !b.snapshotOnly);
      if (restorable && summary?.originalBackupId && backups.some(b => b.backupId === summary.originalBackupId && b.present && !b.snapshotOnly)) {
        lines.push(`可执行 /compact restore 默认还原原始基线备份（${summary.originalBackupId}），或执行 /compact restore <backupId> 指定版本。`);
      } else if (restorable) {
        lines.push(`可执行 /compact restore ${restorable.backupId} 还原最新可用备份。`);
      }
    }
    return { kind: 'success', text: lines.join('\n') };
  }
  if (sub.kind === 'migrate') {
    if (typeof compaction?.migrateBiliSession !== 'function') {
      return { kind: 'error', text: 'Weave 兼容转换引擎不可用。' };
    }
    const detection = detectBiliSession(session);
    if (!detection.detected) {
      return { kind: 'success', text: '当前会话未检测到未转换的 billion-context 格式，无需兼容转换。' };
    }
    try {
      const res = await compaction.migrateBiliSession(session, {
        agent: invocation.agent,
        signal: invocation.signal,
        sourceCommandId: invocation.commandId,
        asyncRollingWave: true,
      });
      const missingNotice = formatMissingFilesReceipt(res);
      const restoreHintId = res.originalBackupId ?? res.backupId;
      if (res?.accepted === true && res?.completed === false) {
        return {
          kind: 'success',
          text: [
            `已完成全量备份校验并启动 billion-context → Weave 后台兼容转换（当前 ${res.beforeTokens} tok）。`,
            `完整备份已校验：${res.backupId}${res.originalBackupId && res.originalBackupId !== res.backupId ? `（原始基线：${res.originalBackupId}）` : ''}`,
            `备份路径：${res.backupPath}`,
            '滚动压缩转换已在后台持续推进，可在对话输入框上方进度卡片查看实时状态。',
            res.snapshotOnly
              ? 'SQLite 快照仅供导出，不支持原地还原。'
              : `如需撤销转换，可执行：/compact restore ${restoreHintId}`,
            ...(missingNotice ? [missingNotice] : []),
          ].join('\n'),
        };
      }
      const tokenSummary = typeof res.afterTokens === 'number'
        ? `${res.beforeTokens} → ${res.afterTokens} tok`
        : `${res.beforeTokens} tok`;
      return {
        kind: 'success',
        text: [
          `已完成 billion-context → Weave 兼容转换（${tokenSummary}）。`,
          `完整备份已校验：${res.backupId}${res.originalBackupId && res.originalBackupId !== res.backupId ? `（原始基线：${res.originalBackupId}）` : ''}`,
          `备份路径：${res.backupPath}`,
          res.snapshotOnly
            ? 'SQLite 快照仅供导出，不支持原地还原。'
            : `如需撤销转换，可执行：/compact restore ${restoreHintId}`,
          ...(missingNotice ? [missingNotice] : []),
        ].join('\n'),
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      return { kind: 'error', text: appendMissingNoticeToErrorText(failureExplanation(error) + diagnosticText(error), error) };
    }
  }
  if (sub.kind === 'restore') {
    if (typeof compaction?.restoreSessionBackupFor !== 'function') {
      return { kind: 'error', text: 'Weave 备份还原引擎不可用。' };
    }
    try {
      const res = await compaction.restoreSessionBackupFor(session.id, {
        backupId: sub.backupId,
        signal: invocation.signal,
      });
      if (res.requiresReopen || res.status === 'armed') {
        return {
          kind: 'success',
          text: [
            `备份还原已就绪（备份编号：${res.backupId}）。`,
            `备份路径：${res.backupPath}`,
            '当前会话已锁定写入；请关闭并重新打开当前会话（或重载 DSH）以自动加载还原后的历史。',
          ].join('\n'),
        };
      }
      return {
        kind: 'success',
        text: [
          `已从备份 ${res.backupId} 完成会话还原。`,
          `备份路径：${res.backupPath}`,
          `目标日志：${res.targetPath}`,
        ].join('\n'),
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      return { kind: 'error', text: appendMissingNoticeToErrorText(failureExplanation(error) + diagnosticText(error), error) };
    }
  }
  if (sub.kind === 'resume') {
    if (typeof compaction?.resumeCompactionFor !== 'function') {
      return { kind: 'error', text: 'Weave 断点续传引擎不可用。' };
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
        // A cancelled pre-compact hook can leave the job intact. The resume
        // API also returns null for a page checkpoint with no job wrapper.
        const state = compaction.sessionState?.read?.(session.id);
        if (state?.resumableCompaction) {
          return {
            kind: 'error',
            text: '本次续压未完成，压缩断点仍保留。请先查看压缩状态，确认可以继续后再执行 /compact resume。 / Resume did not finish. The checkpoint remains.',
          };
        }
        if (state?.continuationPending) {
          return {
            kind: 'error',
            text: '当前仍有分页断点，无法用 /compact resume 单独续传。请先检查压缩状态。可用 /compact 重新核验并尝试继续，可能产生摘要费用。 / A page checkpoint remains. Running /compact may incur additional charges.',
          };
        }
        return { kind: 'success', text: '当前会话没有待继续的压缩或转换任务。' };
      }
      if (res.alreadyRunning) {
        return { kind: 'success', text: '当前会话已有压缩或转换任务正在进行中。' };
      }
      const ids = res.compactionIds ?? (res.compactionId ? [res.compactionId] : []);
      const missingNotice = formatMissingFilesReceipt(res);
      const missingSuffix = missingNotice ? `\n${missingNotice}` : '';
      if (res.completed === false && res.remainingSeqsCount > 0) {
        return {
          kind: 'success',
          text: `本次续压已提交 ${ids.length} 段检查点，剩余 ${res.remainingSeqsCount} 条消息待处理。可执行 /compact resume 继续。${missingSuffix}`,
        };
      }
      return {
        kind: 'success',
        text: `已继续并完成剩余压缩任务（共提交 ${ids.length || 1} 段检查点）。${missingSuffix}`,
      };
    } catch (error) {
      if (invocation.signal?.aborted) throw error;
      return { kind: 'error', text: appendMissingNoticeToErrorText(failureExplanation(error) + diagnosticText(error), error) };
    }
  }
  if (sub.kind === 'cancel') {
    if (typeof compaction?.cancelActiveCompactionFor !== 'function') {
      return { kind: 'error', text: 'Weave 压缩取消接口不可用。' };
    }
    const res = compaction.cancelActiveCompactionFor(session.id);
    if (res?.cancelled) {
      return {
        kind: 'success',
        text: '已请求暂停当前压缩或转换任务。请等待任务停止，若压缩状态显示有可用断点，可执行 /compact resume。 / Pause requested. Check for a resumable checkpoint once the task stops.',
      };
    }
    if (compaction.progressTracker?.hasActiveRun?.(session.id) || compaction._busy?.has?.(session)) {
      return { kind: 'success', text: '当前任务仍在处理，暂时无法再次请求暂停。请等待状态更新。 / The task is still active. Wait for the status to update.' };
    }
    return { kind: 'success', text: '当前会话没有正在进行的压缩或转换任务。' };
  }
  if (sub.kind === 'discard') {
    if (typeof compaction?.discardResumableFor !== 'function') {
      return { kind: 'error', text: 'Weave 断点清理接口不可用。' };
    }
    if (compaction?.progressTracker?.hasActiveRun?.(session.id) || compaction?._busy?.has?.(session)) {
      return { kind: 'error', text: '当前会话有压缩任务正在运行，请先执行 /compact cancel 暂停后再放弃。' };
    }
    const res = compaction.discardResumableFor(session.id);
    if (res?.discarded || res?.clearedContinuation) {
      return {
        kind: 'success',
        text: '已放弃当前会话未完成的压缩断点进度（完整会话备份仍完整保留）。',
      };
    }
    return { kind: 'success', text: '当前会话没有可放弃的未完成压缩进度。' };
  }
  if (sub.kind === 'reset') {
    if (typeof compaction?.resetBreakerFor !== 'function') {
      return { kind: 'error', text: 'Weave 熔断重置接口不可用。' };
    }
    if (compaction?.progressTracker?.hasActiveRun?.(session.id) || compaction?._busy?.has?.(session)) {
      return { kind: 'error', text: '当前会话有压缩或迁移任务正在运行，请先等待完成或执行 /compact cancel 暂停后再重置熔断状态。' };
    }
    try {
      const res = await compaction.resetBreakerFor(session);
      if (res?.rebuilt) {
        return {
          kind: 'success',
          text: '检测到原状态文件损坏（STATE_INVALID），确认无未决恢复事务后已原子重建干净状态并重置熔断（failures=0，stopped=false）。',
        };
      }
      if (res?.reset) {
        const prev = Number.isSafeInteger(res.previousFailures) ? res.previousFailures : 0;
        const stoppedNote = res.wasStopped ? '、已解除 stopped 熔断锁定' : '';
        return {
          kind: 'success',
          text: `已重置当前会话压缩熔断状态（failures 已由 ${prev} 清零${stoppedNote}；window 观测值与未完成断点均已保留）。`,
        };
      }
      return {
        kind: 'success',
        text: '当前会话未处于熔断或连续失败状态（failures=0，stopped=false），无需重置。',
      };
    } catch (error) {
      if (error?.code === 'busy') {
        return { kind: 'error', text: '当前会话有压缩或迁移任务正在运行，请先等待完成或暂停后再执行 /compact reset。' };
      }
      if (error?.code === 'RECOVERY_REQUIRED') {
        return { kind: 'error', text: '检测到当前会话存在未完成的压缩恢复事务（RECOVERY_REQUIRED），已拒绝重置以避免破坏恢复链；请先重载 DSH 或完成恢复后再试。' };
      }
      if (error?.code === 'STATE_LOCKED') {
        return { kind: 'error', text: '状态文件正在被其他写入持有锁（STATE_LOCKED），请稍后重试。' };
      }
      return { kind: 'error', text: failureExplanation(error) + diagnosticText(error) };
    }
  }
  if (sub.kind === 'full-fold') {
    if (!session) {
      return { kind: 'error', text: '当前没有可用的活动会话，无法执行全量压缩。' };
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
            ? `当前会话暂无可压缩的历史范围（未执行全量聚焦指令：${sub.focusInstruction}）。`
            : '当前会话暂无可压缩的历史范围。',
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
      const stats = [`共提交 ${chunks} 段检查点`];
      if (coveredTokens !== null) {
        if (checkpointTokens !== null && coveredTokens >= checkpointTokens) {
          stats.push(`覆盖约 ${coveredTokens} tok（净缩减约 ${coveredTokens - checkpointTokens} tok）`);
        } else {
          stats.push(`覆盖源历史约 ${coveredTokens} tok`);
        }
      }
      if (Array.isArray(res.shadowedSeqs)) stats.push(`覆盖 ${res.shadowedSeqs.length} 个消息节点`);
      const retainedTailCount = Array.isArray(res.retainedOriginalSeqs) ? res.retainedOriginalSeqs.length : 0;
      if (retainedTailCount > 0) stats.push(`保留未缩减尾部 ${retainedTailCount} 条消息`);
      if (res.provider && res.model) stats.push(`摘要模型：${res.provider}/${res.model}`);
      const telemetrySummary = formatTelemetryReceipt(res);
      if (telemetrySummary) stats.push(telemetrySummary);
      const missingNotice = formatMissingFilesReceipt(res);
      if (missingNotice) stats.push(missingNotice);
      return {
        kind: 'success',
        text: res.resumedSavedRange || res.continuation?.resumedPages > 0
          ? `本次按原断点范围续压，${stats.join('，')}。如需折叠新增消息，请在续压完成后再执行 /compact --all。`
          : retainedTailCount > 0
            ? sub.focusInstruction
              ? `已提交 ${chunks} 段聚焦压缩，尾部 ${retainedTailCount} 条消息无法继续缩减已原样保留（聚焦指令：${sub.focusInstruction}）：${stats.join('，')}。`
              : `已提交 ${chunks} 段压缩，尾部 ${retainedTailCount} 条消息无法继续缩减已原样保留：${stats.join('，')}。`
            : sub.focusInstruction
              ? `已完成全量聚焦压缩（聚焦指令：${sub.focusInstruction}）：${stats.join('，')}。`
              : `已完成全量手动压缩（已折叠尾部保留区）：${stats.join('，')}。`,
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
    hint: '/compact [--all|migrate|backups|restore [backupId]|resume|cancel|discard|reset] 或 /compact [--all] -- <focus>',
  }, async handler(invocation) {
    const sub = parseCompactSubcommand(invocation);
    if (requiresExplicitResume(compaction, invocation, sub)) {
      return { kind: 'error', text: '已保留压缩断点。请执行 /compact resume 有界续跑，或执行 /compact discard 放弃断点。 / Run /compact resume to continue or /compact discard to discard the checkpoint.' };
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
      return {kind:'error',text:appendMissingNoticeToErrorText(diagnostic.explanation+diagnosticText(diagnostic), error, diagnostic, telemetry)};
    }
    if (result?.kind === 'success' && !invocation.signal?.aborted) {
      const telemetry = compaction?.telemetryForCommand?.(invocation.agent?.session, invocation.commandId);
      const telemetrySummary = formatTelemetryReceipt(telemetry);
      const missingNotice = formatMissingFilesReceipt(telemetry);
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
    if(diagnostic)return {...result,text:appendMissingNoticeToErrorText(diagnostic.explanation+diagnosticText(diagnostic), result, diagnostic, telemetry)};
    const budget=budgetForCommand(invocation.agent?.session,invocation.commandId);
    if(budget)return {...result,text:appendMissingNoticeToErrorText(continuationBudgetText(budget), result, telemetry)};
    const timeout = timeoutForCommand(invocation.agent?.session, invocation.commandId);
    if (timeout) return {...result,text:appendMissingNoticeToErrorText(summaryTimeoutText(timeout), result, telemetry)};
    if (typeof result.text !== 'string') return result;
    const withMissing = appendMissingNoticeToErrorText(result.text, result, telemetry);
    return withMissing === result.text ? result : { ...result, text: withMissing };
  }};
}
// A separate command keeps every existing /compact <focus> invocation intact.
// It never accepts a user-supplied session id or starts maintenance.
function inspectCurrentSession(invocation, engine) {
  if (invocation.rawInput?.trim() || invocation.rawArgs?.trim() || invocation.args?.length) {
    return { kind: 'error', text: '用法 / Usage: /weave-status' };
  }
  const agent = invocation.agent;
  let report;
  try {
    const id = agent?.session?.id;
    if (id) report = engine._runtime?.inspectSession?.(id, agent, engine);
  } catch { /* Optional host services can disappear during a reload. */ }
  if (report?.binding !== 'weave') {
    return { kind: 'success', text: '当前会话的压缩引擎尚未确认。请检查 Weave 设置。 / Session binding unknown. Check Weave settings.' };
  }
  const version = safePluginVersion(report.engineVersion) ?? 'unknown';
  const auto = typeof report.auto === 'boolean' ? report.auto : 'unknown';
  let text = `当前会话已绑定 Weave / Session bound to Weave ${version} · auto=${auto}`;
  const budget = buildWindowBudgetStatus(report);
  if (budget.largeWindowSoftCapApplied) {
    const reduction = budget.effectiveMinimumReductionRatio.toLocaleString('en-US', { style: 'percent', maximumFractionDigits: 4 });
    text += `\n软工作窗 / Soft window ${budget.workingWindow.toLocaleString('en-US')} · 触发 / Trigger ${budget.thresholdTokens.toLocaleString('en-US')}` +
      ` · 自动最小缩减 / Min auto reduction ${reduction} · 覆盖 / Override windowProviderMap or largeWindowSoftCapTokens: 0`;
  }
  return { kind: 'success', text };
}

export async function apply(ctx) {
  const host = await ctx.loader.import('@deepseek-ai/dsh-command-compact', () => '');
  if (typeof host?.apply !== 'function') throw new Error('Host compact command implementation is unavailable.');
  ctx.effect(() => {
    try {
      return ctx.commands.register({
        definitionId: 'dsh-compaction-weave/status',
        name: 'weave-status',
        recordInput: false,
        description: '只读检查当前会话的 Weave 引擎 / Check this session’s Weave engine',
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
