// Own progress hooks, adaptive status polling and session actions.
// Rendering belongs to progress-sections. Polls never overlap within an effect.
// A hidden tab pauses the timer and stale responses cannot replace a new session.

import {
  rpc, readDismissedBackupKey, readDismissedBiliSession, isDshGoIslandContext, formatTemplate,
  clearDismissedBackupKey, copyTextToClipboard, writeDismissedBiliSession,
  writeDismissedBackupKey, readDismissedArchiveWarnKey, writeDismissedArchiveWarnKey,
} from './rpc.js';
import {
  normalizeStatus, statusChanged, EMPTY_STATUS, deriveProgressCardView, buildTelemetryItems,
  buildSettledTelemetryItems, positiveInt, shareableSessionReport,
} from './status.js';
import {
  ACTIVE_POLL_MS, IDLE_POLL_MS, TOKEN_BORDER_1, TOKEN_SURFACE_1, TOKEN_TEXT_SECONDARY,
  TOKEN_TEXT_PRIMARY,
} from './constants.js';
import { React, h, buildProgressCardSections } from './progress-sections.js';

function isPageHidden() {
  const doc = globalThis.document;
  if (!doc) return false;
  return doc.visibilityState === 'hidden' || doc.hidden === true;
}

function startStatusPolling(sessionId, actionBusy, setStatus, setSkipOnceNotice) {
  if (sessionId === '') return undefined;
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

  const schedule = delayMs => {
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
      const value = await rpc('status', { sessionId });
      if (!alive) return;
      if (value) {
        const next = normalizeStatus(value);
        lastActive = next.active;
        if (next.skipOnceArmed === false && typeof setSkipOnceNotice === 'function') {
          setSkipOnceNotice(prev => (prev ? '' : prev));
        }
        setStatus(previous => (statusChanged(previous, next) ? next : previous));
      }
    } catch {
      // Host unreachable: retain last snapshot instead of flashing.
    } finally {
      inFlight = false;
      if (alive) {
        const busyActive = actionBusy !== null && actionBusy !== 'discarding';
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
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  void tick();

  return () => {
    alive = false;
    clearTimer();
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}

/** Bind a dock component. An epoch change invalidates pending session actions. */
export function createCompactionProgressCard(boundT) {
  return function CompactionProgressCard(props) {
    const sessionId =
      typeof props?.sessionId === 'string' && props.sessionId
        ? props.sessionId
        : typeof props?.session?.id === 'string' && props.session.id
          ? props.session.id
          : '';
    const [status, setStatus] = React.useState(EMPTY_STATUS);
    const [confirmAction, setConfirmAction] = React.useState(null);
    const [actionBusy, setActionBusy] = React.useState(null); // null | 'migrating' | 'restoring' | 'resuming' | 'discarding' | 'retrying' | 'bypassing'
    const [cancelBusy, setCancelBusy] = React.useState(false);
    const [copiedPath, setCopiedPath] = React.useState('');
    const [copiedDiagnostic, setCopiedDiagnostic] = React.useState(false);
    const [actionError, setActionError] = React.useState(null);
    const [migrationReceipt, setMigrationReceipt] = React.useState(null);
    const [restoreResult, setRestoreResult] = React.useState(null);
    const [selectedBackupId, setSelectedBackupId] = React.useState(null);
    const [dismissedKey, setDismissedKey] = React.useState('');
    const [dismissedBackupKey, setDismissedBackupKey] = React.useState(() => readDismissedBackupKey(sessionId));
    const [biliCompatDismissed, setBiliCompatDismissed] = React.useState(() => readDismissedBiliSession(sessionId));
    const [biliModalDismissedKey, setBiliModalDismissedKey] = React.useState('');
    const [archiveWarnDismissedKey, setArchiveWarnDismissedKey] = React.useState(() => readDismissedArchiveWarnKey());
    const [skipOnceNotice, setSkipOnceNotice] = React.useState('');
    const [slowNudgeDismissed, setSlowNudgeDismissed] = React.useState(false);
    const [pollNonce, setPollNonce] = React.useState(0);
    const [actionContext] = React.useState({ sessionId, epoch: 0 });
    if (actionContext.sessionId !== sessionId) {
      actionContext.sessionId = sessionId;
      actionContext.epoch += 1;
    }

    React.useEffect(() => {
      setStatus(EMPTY_STATUS);
      setConfirmAction(null);
      setActionBusy(null);
      setCancelBusy(false);
      setCopiedPath('');
      setCopiedDiagnostic(false);
      setActionError(null);
      setMigrationReceipt(null);
      setRestoreResult(null);
      setSelectedBackupId(null);
      setDismissedKey('');
      setDismissedBackupKey(readDismissedBackupKey(sessionId));
      setBiliCompatDismissed(readDismissedBiliSession(sessionId));
      setBiliModalDismissedKey('');
      setArchiveWarnDismissedKey(readDismissedArchiveWarnKey());
      setSkipOnceNotice('');
      setSlowNudgeDismissed(false);
      return () => { actionContext.epoch += 1; };
    }, [sessionId]);

    React.useEffect(() => {
      if (!copiedPath) return undefined;
      const timer = setTimeout(() => setCopiedPath(''), 1800);
      return () => clearTimeout(timer);
    }, [copiedPath]);

    React.useEffect(() => {
      if (!copiedDiagnostic) return undefined;
      const timer = setTimeout(() => setCopiedDiagnostic(false), 1800);
      return () => clearTimeout(timer);
    }, [copiedDiagnostic]);

    React.useEffect(() => startStatusPolling(sessionId, actionBusy, setStatus, setSkipOnceNotice),
      [sessionId, actionBusy, pollNonce]);

    const tr = typeof props?.t === 'function' ? props.t : boundT;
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
      selectedBackupId,
    });
    if (
      !view.isActive &&
      !view.showBreakerRow &&
      !view.showResumeRow &&
      !view.showBiliRow &&
      !view.showTerminalRow &&
      !view.showEngineInactiveRow &&
      !view.hasSettledTelemetry &&
      !view.showBackupRow &&
      !view.showBiliConflict &&
      !view.showArchiveWarning &&
      !view.showSessionMemoryRow &&
      !view.showSlowNudgeRow &&
      !status.skipOnceArmed &&
      !skipOnceNotice
    ) {
      if (!isDshGoIslandContext()) return null;
      return h('div', {
        role: 'status',
        'aria-live': 'polite',
        'data-weave-island-idle': 'true',
        style: {
          width: 'calc(100% - 2 * var(--dsh-composer-side-clearance, 16px))',
          maxWidth: 'var(--dsh-composer-card-max-width, 760px)',
          margin: '0 auto',
          alignSelf: 'center',
          boxSizing: 'border-box',
          padding: '6px 10px',
          borderRadius: 8,
          border: `1px solid ${TOKEN_BORDER_1}`,
          background: TOKEN_SURFACE_1,
          color: TOKEN_TEXT_SECONDARY,
          fontSize: 12,
          lineHeight: 1.35,
        },
      }, tr('dshGoIslandIdle'));
    }

    const telemetryItems = status.active ? buildTelemetryItems(tr, status) : [];
    const settledTelemetryItems = !view.isActive && view.hasSettledTelemetry
      ? buildSettledTelemetryItems(tr, status)
      : [];

    const handlers = createDockHandlers({
      sessionId, actionContext, actionBusy, cancelBusy, tr, view, status,
      setActionBusy, setCancelBusy, setActionError, setConfirmAction, setPollNonce,
      setStatus, setMigrationReceipt, setRestoreResult, setSelectedBackupId,
      setDismissedKey, setDismissedBackupKey, setBiliCompatDismissed, setBiliModalDismissedKey,
      setArchiveWarnDismissedKey, setSkipOnceNotice, setSlowNudgeDismissed, setCopiedPath, setCopiedDiagnostic,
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
      handlers,
    });

    return h('div', {
      role: 'status',
      'aria-live': 'polite',
      'data-compaction-progress': view.progressAttr,
      style: {
        width: 'calc(100% - 2 * var(--dsh-composer-side-clearance, 16px))',
        maxWidth: 'var(--dsh-composer-card-max-width, 760px)',
        margin: '0 auto',
        alignSelf: 'center',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        padding: '6px 10px',
        borderRadius: 8,
        border: `1px solid ${TOKEN_BORDER_1}`,
        background: TOKEN_SURFACE_1,
        color: TOKEN_TEXT_PRIMARY,
        fontSize: 12,
        lineHeight: 1.35,
      },
    }, sections);
  };
}

function createDockHandlers({
  sessionId, actionContext, actionBusy, cancelBusy, tr, view, status,
  setActionBusy, setCancelBusy, setActionError, setConfirmAction, setPollNonce,
  setStatus, setMigrationReceipt, setRestoreResult, setSelectedBackupId,
  setDismissedKey, setDismissedBackupKey, setBiliCompatDismissed, setBiliModalDismissedKey,
  setArchiveWarnDismissedKey, setSkipOnceNotice, setSlowNudgeDismissed, setCopiedPath, setCopiedDiagnostic,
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
        setPollNonce(n => n + 1);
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
      await rpc('cancel-compaction', { sessionId });
    } catch (error) {
      if (isCurrent()) setActionError(formatTemplate(tr('cancelFailed'), { error: error?.message ?? String(error) }));
    } finally {
      if (isCurrent()) {
        setCancelBusy(false);
        setPollNonce(n => n + 1);
      }
    }
  }

  const handleResumeCompaction = () =>
    runDockAction('resuming', 'resumeFailed', () => rpc('resume-compaction', {
      sessionId,
      ...(view.resumable?.orphanedPending ? { confirmResume: true, pendingId: view.resumable.jobId } : {}),
    }));
  const handleConfirmDiscardResume = () =>
    runDockAction('discarding', 'discardResumeFailed', () => rpc('discard-resume', { sessionId, confirmDiscard: true }));
  const handleRetryCompaction = () =>
    runDockAction('retrying', 'breakerRetryFailed', () => rpc('retry-compaction', { sessionId }));
  const handleSkipOnce = () =>
    runDockAction('skipping-once', 'skipOnceFailed', async isCurrent => {
      await rpc('skip-once', { sessionId });
      if (!isCurrent()) return;
      setSkipOnceNotice(tr('skipOnceArmedNotice'));
      setStatus(previous => {
        const next = normalizeStatus({ ...previous, skipOnceArmed: true, canSkipOnce: false });
        return statusChanged(previous, next) ? next : previous;
      });
    });

  const handleBypassBreaker = (bypass) =>
    runDockAction('bypassing', 'breakerBypassFailed', async isCurrent => {
      const params = bypass
        ? { sessionId, bypass: true, confirmBypass: true }
        : { sessionId, bypass: false };
      const updated = await rpc('bypass-breaker', params);
      if (!isCurrent()) return;
      if (updated && typeof updated === 'object') {
        setStatus(previous => {
          const next = normalizeStatus({ ...previous, ...updated, breaker: updated });
          return statusChanged(previous, next) ? next : previous;
        });
      }
    });

  const handleConfirmConvert = () =>
    runDockAction(
      'migrating',
      'biliConvertFailed',
      async isCurrent => {
        const result = await rpc('bili-migrate', { sessionId, confirmIrreversible: true });
        if (!isCurrent()) return;
        const backupId = typeof result?.backupId === 'string' && result.backupId ? result.backupId : null;
        const backupPath = typeof result?.backupPath === 'string' && result.backupPath ? result.backupPath : null;
        if (backupId || backupPath || result?.accepted) {
          setMigrationReceipt({
            backupId,
            backupPath,
            snapshotOnly: result?.snapshotOnly === true,
            completed: result?.completed === true,
            beforeTokens: positiveInt(result?.beforeTokens),
            afterTokens: positiveInt(result?.afterTokens),
          });
        }
      },
      () => {
        setRestoreResult(null);
        setSelectedBackupId(null);
        setDismissedBackupKey('');
        clearDismissedBackupKey(sessionId);
      },
    );

  const handleConfirmRestore = (backupId) => {
    if (!backupId) return undefined;
    return runDockAction('restoring', 'backupRestoreFailed', async isCurrent => {
      const result = await rpc('backup-restore', { sessionId, backupId, confirmRestore: true });
      if (!isCurrent()) return;
      setRestoreResult({
        status: typeof result?.status === 'string' ? result.status : (result?.requiresReopen ? 'armed' : 'restored'),
        requiresReopen: result?.requiresReopen === true || result?.status === 'armed',
        backupId: typeof result?.backupId === 'string' && result.backupId ? result.backupId : backupId,
        backupPath: typeof result?.backupPath === 'string' ? result.backupPath : view.effectiveBackupPath,
        targetPath: typeof result?.targetPath === 'string' ? result.targetPath : null,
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
      lastDiagnosticPath: status.lastDiagnosticPath ?? null,
    }, null, 2);
    const ok = await copyTextToClipboard(text);
    if (actionContext.sessionId === sessionId && actionContext.epoch === epoch) {
      setCopiedDiagnostic(ok ? (share ? 'shared' : 'local') : 'failed');
    }
  }

  return {
    toggleConfirm: key => setConfirmAction(current => (current === key ? null : key)),
    onReopenBiliModal: () => setBiliModalDismissedKey(''),
    onDismissBiliModal: setBiliModalDismissedKey,
    onCancel: () => void handleCancelCompaction(),
    onDismissTerminal: () => {
      setActionError(null);
      if (view.terminalKey) setDismissedKey(view.terminalKey);
    },
    onRetry: () => void handleRetryCompaction(),
    onSkipOnce: () => void handleSkipOnce(),
    onBypass: bypass => void handleBypassBreaker(bypass),
    onCancelConfirm: () => setConfirmAction(null),
    onCopyDiagnostic: handleCopyDiagnostic,
    onResume: () => void handleResumeCompaction(),
    onConfirmDiscard: () => void handleConfirmDiscardResume(),
    onConfirmConvert: () => void handleConfirmConvert(),
    onDismissBiliCompat: () => {
      setBiliCompatDismissed(true);
      setConfirmAction(current => (current === 'convert' ? null : current));
      writeDismissedBiliSession(sessionId);
    },
    onCopyPath: path => void handleCopyPath(path),
    onSelectBackup: event => {
      setSelectedBackupId(event.target.value);
      setConfirmAction(null);
    },
    onConfirmRestore: id => void handleConfirmRestore(id),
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
    onEnableSlowNudgeJit: () =>
      void runDockAction('enabling-jit', 'slowNudgeEnableFailed', async isCurrent => {
        await rpc('set', { sessionMemoryMode: 'jit', slowCompactionNudgeDismissed: true });
        if (isCurrent()) setSlowNudgeDismissed(true);
      }),
    onDismissSlowNudge: () => {
      setSlowNudgeDismissed(true);
      void rpc('set', { slowCompactionNudgeDismissed: true }).catch(() => {});
    },
  };
}
