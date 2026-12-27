// Render composer sections and expose the host React binding to the UI.
// No polling or RPC here. React DOM is optional and loaded only for a portal.
// Resume eligibility uses the current server verification state.

import {
  confirmBannerStyle, TOKEN_TEXT_PRIMARY, compactPrimaryButtonStyle, compactButtonStyle,
  TOKEN_STATE_ERROR, TOKEN_STATE_WARNING, TOKEN_SURFACE_2, statusDotStyle, TOKEN_TEXT_SECONDARY,
  TOKEN_ACCENT, pillStyle, disabledStyle, compactMicroButtonStyle, TOKEN_BORDER_1,
  compactDismissButtonStyle, TOKEN_STATE_SUCCESS, statusNoticeStyle, sectionRowStyle, dividerStyle,
  ISSUE_REPORT_URL, codePathStyle, compactSelectStyle,
} from './constants.js';
import {
  biliConflictTitleKey, phaseLabelFor, clampPercent, buildBiliSummary, buildBiliPreflightSummary,
  formatBackupOptionLabel, EMPTY_STATUS,
} from './status.js';
import { formatTemplate, formatElapsed, formatTokenDeltaText, formatBytes } from './rpc.js';

import React from 'react';
export { React };
export const h = React.createElement;

function renderInlineConfirmBar({
  confirmKey,
  hintText,
  confirmText,
  cancelText,
  disabled,
  onConfirm,
  onCancel,
}) {
  return h('div', { 'data-confirm': confirmKey, style: confirmBannerStyle },
    h('span', { style: { flex: 1, minWidth: 180, fontSize: 11, color: TOKEN_TEXT_PRIMARY } }, hintText),
    h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
      h('button', {
        type: 'button',
        'data-action': `${confirmKey}-confirm`,
        disabled,
        style: compactPrimaryButtonStyle,
        onClick: onConfirm,
      }, confirmText),
      h('button', {
        type: 'button',
        'data-action': `${confirmKey}-cancel`,
        disabled,
        style: compactButtonStyle,
        onClick: onCancel,
      }, cancelText),
    ),
  );
}

function renderModalPortal(modalNode) {
  try {
    if (typeof document !== 'undefined' && document?.body) {
      const rd = require('react-dom');
      if (typeof rd?.createPortal === 'function') {
        return rd.createPortal(modalNode, document.body);
      }
    }
  } catch {
    // Fallback inline when react-dom or document.body is unavailable in headless mocks.
  }
  return modalNode;
}

function renderConflictBannerAndModal({
  tr,
  biliConflict,
  biliConflictKey,
  showBiliConflictModal,
  onReopen,
  onDismissModal,
}) {
  const conflictAccent = biliConflict.activePlugin ? TOKEN_STATE_ERROR : TOKEN_STATE_WARNING;
  const signalList = Array.isArray(biliConflict.signals) && biliConflict.signals.length > 0
    ? biliConflict.signals.join(', ')
    : biliConflict.kind;
  const nodes = [
    h('div', {
      key: 'bili-conflict-banner',
      role: 'alert',
      'data-bili-conflict-banner': biliConflict.kind,
      style: statusNoticeStyle(conflictAccent, {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        flexWrap: 'wrap',
        padding: '5px 8px',
      }),
    },
      h('span', { 'aria-hidden': 'true', style: statusDotStyle(conflictAccent) }),
      h('span', { style: { flex: 1, minWidth: 180, fontWeight: 600, color: TOKEN_TEXT_PRIMARY } },
        tr(biliConflictTitleKey(biliConflict.kind))),
      h('span', { style: { flex: '1 1 100%', fontSize: 11, color: TOKEN_TEXT_SECONDARY } },
        tr('biliConflictBannerText')),
      h('button', {
        type: 'button',
        'data-action': 'reopen-bili-conflict-modal',
        'data-bili-conflict-reopen': 'true',
        style: compactPrimaryButtonStyle,
        onClick: onReopen,
      }, tr('biliConflictReopen')),
    ),
  ];
  if (showBiliConflictModal) {
    nodes.push(renderModalPortal(
      h('div', {
        key: 'bili-conflict-modal',
        role: 'alertdialog',
        'aria-modal': 'true',
        'data-bili-conflict-modal': biliConflict.kind,
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 9999,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 16,
          background: 'rgba(15, 23, 42, 0.56)',
        },
      },
        h('div', {
          style: {
            width: '100%',
            maxWidth: 520,
            boxSizing: 'border-box',
            borderRadius: 10,
            border: `1px solid ${TOKEN_BORDER_1}`,
            borderLeft: `4px solid ${conflictAccent}`,
            background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
            color: TOKEN_TEXT_PRIMARY,
            padding: '14px 16px',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            boxShadow: '0 12px 32px rgba(0, 0, 0, 0.32)',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 14, fontWeight: 700, color: TOKEN_TEXT_PRIMARY } },
            h('span', { 'aria-hidden': 'true', style: statusDotStyle(conflictAccent) }),
            tr(biliConflictTitleKey(biliConflict.kind))),
          h('p', { style: { margin: 0, fontSize: 12, lineHeight: 1.45, color: TOKEN_TEXT_PRIMARY } },
            tr('biliConflictBody')),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, lineHeight: 1.45, color: TOKEN_TEXT_PRIMARY } },
            h('div', { key: 's1' }, tr('biliConflictStep1')),
            h('div', { key: 's2' }, tr('biliConflictStep2')),
            h('div', { key: 's3', style: { fontWeight: 600 } }, tr('biliConflictStep3')),
            h('div', { key: 's4', style: { color: TOKEN_TEXT_SECONDARY } }, tr('biliConflictStep4')),
          ),
          h('div', { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' } },
            formatTemplate(tr('biliConflictSignal'), { signals: signalList })),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 } },
            h('button', {
              type: 'button',
              'data-action': 'dismiss-bili-conflict-modal',
              'data-bili-conflict-dismiss': 'true',
              style: compactPrimaryButtonStyle,
              onClick: () => onDismissModal(biliConflictKey),
            }, tr('biliConflictDismiss')),
          ),
        ),
      ),
    ));
  }
  return nodes;
}

function renderActiveProgressSection({
  tr,
  status,
  activePhase,
  progressPercent,
  indeterminateStep,
  telemetryItems,
  cancelBusy,
  onCancel,
}) {
  const rawTranslatedKey = status.active && status.messageKey && status.messageKey !== 'biliConvertResumedDone'
    ? tr(status.messageKey) : '';
  const hasTranslatedKey = Boolean(rawTranslatedKey && rawTranslatedKey !== status.messageKey);
  const translatedKey = hasTranslatedKey && status.messageParams
    ? formatTemplate(rawTranslatedKey, status.messageParams)
    : rawTranslatedKey;
  const headerText = status.active
    ? (hasTranslatedKey ? translatedKey : (status.message || phaseLabelFor(tr, activePhase)))
    : phaseLabelFor(tr, activePhase);
  const hasOverallPercent = status.overallPercent !== null;
  const showConcurrencyChip = status.rateLimited === true || (status.concurrency !== null && status.concurrency > 1);
  const concurrencyLabel = status.rateLimited === true
    ? tr('rateLimitedChip')
    : formatTemplate(tr('concurrencyChip'), { count: status.concurrency });
  const indeterminateMargins = ['0%', '22%', '44%', '65%'];
  return h('div', { key: 'progress', 'data-compaction-section': 'progress', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
      h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_ACCENT) }),
      hasOverallPercent
        ? h('span', {
            'data-overall-percent': String(status.overallPercent),
            style: { fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: TOKEN_TEXT_PRIMARY },
          }, formatTemplate(tr('overallProgress'), { percent: status.overallPercent }))
        : progressPercent !== null
          ? h('span', {
              'data-progress-percent': String(progressPercent),
              style: { fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: TOKEN_TEXT_PRIMARY },
            }, `${progressPercent}%`)
          : null,
      hasOverallPercent || progressPercent !== null
        ? h('span', { 'aria-hidden': 'true', style: { color: TOKEN_TEXT_SECONDARY } }, '·')
        : null,
      h('span', { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, headerText),
      status.summaryModel
        ? h('span', { 'data-summary-model': status.summaryModel, style: pillStyle() }, status.summaryModel)
        : null,
      showConcurrencyChip
        ? h('span', {
            'data-compaction-concurrency': status.rateLimited ? 'rate-limited' : String(status.concurrency),
            title: status.activeWorkers !== null && status.concurrency !== null
              ? `${status.activeWorkers}/${status.concurrency}`
              : undefined,
            style: status.rateLimited
              ? pillStyle(TOKEN_TEXT_PRIMARY, { display: 'inline-flex', alignItems: 'center', gap: 4, fontVariantNumeric: 'tabular-nums' })
              : pillStyle(TOKEN_TEXT_SECONDARY, { fontVariantNumeric: 'tabular-nums' }),
          },
            status.rateLimited ? h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_STATE_WARNING) }) : null,
            concurrencyLabel)
        : null,
      h('span', {
        'data-compaction-elapsed': 'true',
        style: { marginLeft: 'auto', fontSize: 11, fontVariantNumeric: 'tabular-nums', color: TOKEN_TEXT_SECONDARY },
      }, formatElapsed(status.elapsedMs)),
      status.cancellable === true
        ? h('button', {
            type: 'button',
            'data-action': 'cancel-compaction',
            disabled: cancelBusy,
            style: disabledStyle(compactMicroButtonStyle, cancelBusy),
            onClick: onCancel,
          }, cancelBusy ? tr('pausing') : tr('pause'))
        : null,
    ),
    h('div', {
      role: 'progressbar',
      'aria-valuemin': 0,
      'aria-valuemax': 100,
      ...(progressPercent === null ? {} : { 'aria-valuenow': progressPercent }),
      'data-progress-mode': progressPercent === null ? 'indeterminate' : 'determinate',
      style: { width: '100%', height: 4, borderRadius: 999, overflow: 'hidden', background: TOKEN_BORDER_1 },
    },
      h('div', {
        style: progressPercent === null
          ? {
              width: '35%',
              height: '100%',
              borderRadius: 999,
              marginLeft: indeterminateMargins[indeterminateStep],
              background: TOKEN_ACCENT,
              transition: 'margin-left 450ms ease',
            }
          : {
              width: `${progressPercent}%`,
              height: '100%',
              borderRadius: 999,
              background: TOKEN_ACCENT,
              transition: 'width 250ms ease',
            },
      }),
    ),
    telemetryItems.length > 0
      ? h('div', {
          'data-compaction-telemetry': 'true',
          ...(status.retryReasonCode ? { 'data-retry-reason': status.retryReasonCode } : {}),
          style: { fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
        }, telemetryItems.join(' · '))
      : null,
  );
}

function renderShareDiagnostic(tr, copiedDiagnostic, onCopyDiagnostic) {
  return h('button', {
    type: 'button', 'data-action': 'copy-redacted-diagnostic',
    style: compactButtonStyle,
    onClick: () => onCopyDiagnostic(true),
  }, copiedDiagnostic === 'failed' ? tr('runtimeCopyFailed') :
    tr(copiedDiagnostic === 'shared' ? 'breakerShared' : 'breakerShare'));
}

function renderTerminalSection({ tr, hasPrev, actionError, actionBusy, status, settledTelemetryItems = [], onDismiss, onSkipOnce, copiedDiagnostic, onShare }) {
  const isErr = actionError !== null || status.phase === 'error';
  const reason = status.error?.message ?? status.message ?? tr('errorFallback');
  const migrationFailed = status.trigger === 'migration' && status.resumable?.trigger !== 'migration';
  const errMessage = actionError ?? (migrationFailed ? formatTemplate(tr('biliConvertFailed'), { error: reason }) : reason);
  const doneDeltaText = formatTokenDeltaText(tr, status.beforeTokens, status.currentTokens);
  const doneDelta = doneDeltaText ? ` (${doneDeltaText})` : '';
  const doneElapsed = status.elapsedMs > 0 ? ` · ${formatElapsed(status.elapsedMs)}` : '';
  const doneLabel = status.trigger === 'migration'
    ? tr(status.messageKey === 'biliConvertResumedDone' ? 'biliConvertResumedDone' : 'biliConvertDone')
    : (status.message || tr('doneSummary'));
  const dismissBtn = h('button', {
    type: 'button',
    'data-action': 'dismiss-terminal',
    'aria-label': tr('dismiss'),
    title: tr('dismiss'),
    style: compactDismissButtonStyle,
    onClick: onDismiss,
  }, '×');
  const skipBtn = isErr && status.canSkipOnce === true && onSkipOnce
    ? h('button', {
        type: 'button',
        'data-action': 'skip-once',
        disabled: actionBusy !== null,
        style: disabledStyle(compactButtonStyle, actionBusy !== null),
        onClick: onSkipOnce,
      }, actionBusy === 'skipping-once' ? tr('skipOnceBusy') : tr('skipOnce'))
    : null;
  const errorPrefix = tr('statusErrorPrefix');
  const formattedErr = errorPrefix && errorPrefix !== 'statusErrorPrefix' && !errMessage.startsWith(errorPrefix)
    ? `${errorPrefix}${errMessage}`
    : errMessage;
  const statusDot = h('span', {
    'aria-hidden': 'true',
    style: statusDotStyle(isErr ? TOKEN_STATE_ERROR : TOKEN_STATE_SUCCESS),
  });
  const leadSpan = h('span', {
    style: { flex: 1, minWidth: 0, wordBreak: 'break-word', color: TOKEN_TEXT_PRIMARY },
  }, isErr ? formattedErr : `${doneLabel}${doneDelta}${doneElapsed}`);
  if (!isErr && settledTelemetryItems.length > 0) {
    return h('div', {
      key: 'terminal',
      'data-compaction-section': 'done',
      style: sectionRowStyle(hasPrev, { gap: 3 }),
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } }, statusDot, leadSpan, dismissBtn),
      h('div', {
        'data-compaction-telemetry': 'true',
        style: { fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
      }, settledTelemetryItems.join(' · ')),
    );
  }
  return h('div', {
    key: 'terminal',
    'data-compaction-section': isErr ? 'error' : 'done',
    style: { ...(hasPrev ? dividerStyle : {}), display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  }, statusDot, leadSpan, skipBtn, isErr && onShare ? renderShareDiagnostic(tr, copiedDiagnostic, onShare) : null, dismissBtn);
}

function renderBreakerSection({
  tr,
  hasPrev,
  isBypassedActive,
  pressureBreakerAction,
  status,
  actionBusy,
  copiedDiagnostic,
  confirmAction,
  onToggleBypassConfirm,
  onRetry,
  onSkipOnce,
  onBypass,
  onCancelConfirm,
  onCopyDiagnostic,
}) {
  const breakerBusy = actionBusy !== null;
  const canConfirmBypass = !isBypassedActive && pressureBreakerAction !== 'block' && status.breakerBypassed !== true;
  const canRestoreBlock = isBypassedActive && pressureBreakerAction === 'confirm' && status.breakerBypassed === true;
  const details = [
    status.lastFailureCode ? formatTemplate(tr('breakerFailureCode'), { code: status.lastFailureCode }) : null,
    status.lastDiagnosticId ? formatTemplate(tr('breakerDiagnosticId'), { id: status.lastDiagnosticId }) : null,
  ].filter(Boolean);
  const linkStyle = { ...compactButtonStyle, textDecoration: 'none', display: 'inline-flex', alignItems: 'center' };
  return h('div', {
    key: 'breaker',
    'data-breaker-banner': isBypassedActive ? 'bypassed' : 'blocked',
    style: sectionRowStyle(hasPrev, statusNoticeStyle(isBypassedActive ? TOKEN_STATE_WARNING : TOKEN_STATE_ERROR)),
  },
    h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 6, flexWrap: 'wrap' } },
      h('div', { style: { flex: 1, minWidth: 160, display: 'flex', flexDirection: 'column', gap: 2 } },
        h('div', { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } },
          isBypassedActive ? tr('breakerBypassedTitle') : tr('breakerBlockedTitle')),
        details.length > 0
          ? h('div', {
              'data-breaker-meta': 'true',
              style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
            }, details.join(' · '))
          : null,
        h('div', { 'data-breaker-billing-warning': 'true', style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY } },
          tr('breakerBillingWarning')),
      ),
    ),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
      status.resumable?.orphanedPending ? null : h('button', {
        type: 'button',
        'data-action': 'retry-compaction',
        disabled: breakerBusy,
        style: disabledStyle(compactPrimaryButtonStyle, breakerBusy),
        onClick: onRetry,
      }, actionBusy === 'retrying' ? tr('breakerRetrying') : (isBypassedActive ? tr('breakerRetryBypassed') : tr('breakerRetry'))),
      status.canSkipOnce === true && onSkipOnce
        ? h('button', {
            type: 'button',
            'data-action': 'skip-once',
            disabled: breakerBusy,
            style: disabledStyle(compactButtonStyle, breakerBusy),
            onClick: onSkipOnce,
          }, actionBusy === 'skipping-once' ? tr('skipOnceBusy') : tr('skipOnce'))
        : null,
      canConfirmBypass
        ? h('button', {
            type: 'button',
            'data-action': 'bypass-breaker',
            disabled: breakerBusy,
            style: disabledStyle(compactButtonStyle, breakerBusy),
            onClick: onToggleBypassConfirm,
          }, tr('breakerBypass'))
        : null,
      canRestoreBlock
        ? h('button', {
            type: 'button',
            'data-action': 'restore-breaker-block',
            disabled: breakerBusy,
            style: disabledStyle(compactButtonStyle, breakerBusy),
            onClick: () => onBypass(false),
          }, tr('breakerRestoreBlock'))
        : null,
      renderShareDiagnostic(tr, copiedDiagnostic, onCopyDiagnostic),
      h('button', {
        type: 'button',
        'data-action': 'copy-diagnostic',
        style: compactButtonStyle,
        onClick: () => onCopyDiagnostic(false),
      }, copiedDiagnostic === 'local' ? tr('breakerCopiedDiagnostic') : tr('breakerCopyDiagnostic')),
      h('a', {
        href: ISSUE_REPORT_URL,
        target: '_blank',
        rel: 'noopener noreferrer',
        'data-action': 'report-issue',
        style: linkStyle,
      }, tr('breakerReportIssue')),
    ),
    canConfirmBypass && confirmAction === 'bypass-breaker' && !breakerBusy
      ? renderInlineConfirmBar({
          confirmKey: 'bypass-breaker',
          hintText: tr('breakerBypassConfirmHint'),
          confirmText: tr('breakerBypassConfirm'),
          cancelText: tr('cancel'),
          disabled: breakerBusy,
          onConfirm: () => onBypass(true),
          onCancel: onCancelConfirm,
        })
      : null,
  );
}

// A damaged record and an unloaded session require different guidance even when both hide Resume.
function resolveCheckpointLabel(resumable) {
  if (resumable.verificationState === 'unverified_unloaded') return 'resumeUnverified';
  if (resumable.verificationState === 'invalid') return 'resumeInvalid';
  if (resumable.sourceChanged) return 'resumeSourceChanged';
  if (resumable.orphanedPending) return 'resumeOrphanedPending';
  return resumable.trigger === 'migration' ? 'resumeMigration' : 'resumeCompaction';
}

function renderResumableSection({
  tr,
  hasPrev,
  resumable,
  actionBusy,
  confirmAction,
  onResume,
  onToggleResumeConfirm,
  onToggleDiscardConfirm,
  onConfirmDiscard,
  onCancelConfirm,
}) {
  const isMigrationResume = resumable.trigger === 'migration';
  // A past range conflict cannot invalidate the server's live verification.
  const isSourceChanged = resumable.sourceChanged === true;
  const isUnverified = resumable.verificationState === 'unverified_unloaded';
  const isOrphanedPending = resumable.orphanedPending === true;
  const discardOnly = isSourceChanged || isUnverified || (isOrphanedPending &&
    (resumable.discardOnly !== false || resumable.verificationState !== 'verified_valid' || Boolean(resumable.lastErrorCode)));
  const resumePercent = resumable.overallPercent
    ?? (resumable.initialTotalTokens && resumable.initialTotalTokens > 0 && resumable.completedTokens !== null
      ? clampPercent((resumable.completedTokens / resumable.initialTotalTokens) * 100)
      : 0);
  const label = resolveCheckpointLabel(resumable);
  const resumeDetails = [];
  if (isMigrationResume && resumable.completedChunks > 0) {
    resumeDetails.push(formatTemplate(tr('resumeMigrationChunks'), { count: resumable.completedChunks }));
  }
  if (discardOnly || isOrphanedPending) {
    resumeDetails.push(tr(discardOnly && label === 'resumeOrphanedPending' ? 'resumeOrphanBlocked' : label + 'Detail'));
    if (Array.isArray(resumable.seqRange) && resumable.seqRange.length === 2) {
      resumeDetails.push(
        formatTemplate(tr('resumeSeqRange'), { start: resumable.seqRange[0], end: resumable.seqRange[1] }),
      );
    } else if (resumable.remainingNodes > 0) {
      resumeDetails.push(formatTemplate(tr('resumeProgressDetail'), { percent: resumePercent, remaining: resumable.remainingNodes }));
    }
  } else {
    resumeDetails.push(
      formatTemplate(tr('resumeProgressDetail'), { percent: resumePercent, remaining: resumable.remainingNodes }),
    );
    if (resumable.status === 'paused_budget') resumeDetails.push(tr('resumePausedBudget'));
    else if (resumable.status === 'paused_failure') resumeDetails.push(tr('resumePausedFailure'));
    if (resumable.canAutoResume === true) resumeDetails.push(tr('resumeAutoHint'));
    else if (isMigrationResume && resumable.status === 'interrupted') resumeDetails.push(tr('resumeMigrationManualHint'));
  }
  const resumeBusy = actionBusy !== null;
  return h('div', {
    key: 'resumable',
    'data-compaction-resumable': resumable.jobId,
    ...(isSourceChanged ? { 'data-source-changed': 'true' } : {}),
    ...(isOrphanedPending ? { 'data-orphaned-pending': 'true' } : {}),
    style: sectionRowStyle(hasPrev),
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
      h('div', { style: { flex: 1, minWidth: 140, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
        h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_STATE_WARNING) }),
        h('span', { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } },
          tr(label + 'Title')),
        h('span', {
          title: resumable.lastErrorMessage || undefined,
          style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
        }, resumeDetails.join(' · ')),
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 } },
        !discardOnly
          ? h('button', {
              type: 'button',
              'data-action': 'resume-compaction',
              disabled: resumeBusy,
              style: disabledStyle(compactPrimaryButtonStyle, resumeBusy),
              onClick: isOrphanedPending ? onToggleResumeConfirm : onResume,
            }, actionBusy === 'resuming'
              ? tr('resumingAction')
              : (isMigrationResume ? tr('resumeMigrationAction') : tr('resumeCompactionAction')))
          : null,
        h('button', {
          type: 'button',
          'data-action': 'discard-resume',
          disabled: resumeBusy,
          style: disabledStyle(discardOnly ? compactPrimaryButtonStyle : compactButtonStyle, resumeBusy),
          onClick: isSourceChanged ? onConfirmDiscard : onToggleDiscardConfirm,
        }, actionBusy === 'discarding'
          ? tr('discardingResume')
          : (discardOnly ? tr('discardResumeAction') : tr('discardResume'))),
      ),
    ),
    isOrphanedPending && !discardOnly && confirmAction === 'resume-' + resumable.jobId && !resumeBusy
      ? renderInlineConfirmBar({
          confirmKey: 'resume-compaction',
          hintText: tr('resumeOrphanConfirmHint'),
          confirmText: tr('resumeOrphanConfirm'),
          cancelText: tr('cancel'),
          disabled: resumeBusy,
          onConfirm: onResume,
          onCancel: onCancelConfirm,
        })
      : null,
    !isSourceChanged && confirmAction === 'discard-resume' && !resumeBusy
      ? renderInlineConfirmBar({
          confirmKey: 'discard-resume',
          hintText: tr('discardResumeConfirmHint'),
          confirmText: tr('discardResumeConfirm'),
          cancelText: tr('cancel'),
          disabled: actionBusy !== null,
          onConfirm: onConfirmDiscard,
          onCancel: onCancelConfirm,
        })
      : null,
  );
}

function renderBiliCompatSection({
  tr,
  hasPrev,
  bili,
  isActive,
  actionBusy,
  confirmAction,
  onToggleConvertConfirm,
  onConfirmConvert,
  onCancelConfirm,
  onDismiss,
}) {
  const summary = buildBiliSummary(tr, bili);
  const preflightSummary = buildBiliPreflightSummary(tr, bili);
  const disabledReason = bili.hasOpenTurn
    ? tr('biliWaitOpenTurn')
    : isActive
      ? tr('biliWaitBusy')
      : '';
  const convertDisabled = isActive || bili.hasOpenTurn || bili.canConvert === false;
  return h('div', {
    key: 'bili',
    'data-bili-compat': 'detected',
    style: sectionRowStyle(hasPrev),
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
      h('div', { style: { flex: 1, minWidth: 140 } },
        h('span', { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } }, tr('biliDetectedTitle')),
        summary ? h('span', { style: { color: TOKEN_TEXT_SECONDARY } }, ` (${summary})`) : null,
        disabledReason
          ? h('span', { style: { marginLeft: 6, fontSize: 11, color: TOKEN_TEXT_SECONDARY } }, disabledReason)
          : null,
        preflightSummary
          ? (() => {
              const isLarge = bili.surfaceNodeCount >= 1000 || bili.estimatedSurfaceTokens >= 100000;
              return h('div', {
                'data-bili-preflight': bili.strategy,
                style: isLarge
                  ? {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 5,
                      marginTop: 3,
                      fontSize: 11,
                      color: TOKEN_TEXT_PRIMARY,
                      fontVariantNumeric: 'tabular-nums',
                    }
                  : {
                      marginTop: 3,
                      fontSize: 11,
                      color: TOKEN_TEXT_SECONDARY,
                      fontVariantNumeric: 'tabular-nums',
                    },
              },
                isLarge ? h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_STATE_WARNING) }) : null,
                preflightSummary);
            })()
          : null,
      ),
      h('button', {
        type: 'button',
        'data-action': 'bili-convert',
        disabled: convertDisabled,
        style: disabledStyle(compactPrimaryButtonStyle, convertDisabled),
        onClick: onToggleConvertConfirm,
      }, actionBusy === 'migrating' ? tr('biliConverting') : tr('biliConvert')),
      h('button', {
        type: 'button',
        'data-action': 'bili-dismiss',
        disabled: actionBusy === 'migrating',
        title: tr('biliDismissTitle'),
        style: disabledStyle(compactButtonStyle, actionBusy === 'migrating'),
        onClick: onDismiss,
      }, tr('biliDismiss')),
    ),
    confirmAction === 'convert' && !convertDisabled
      ? renderInlineConfirmBar({
          confirmKey: 'bili-convert',
          hintText: tr('biliConvertConfirmHint'),
          confirmText: tr('biliConvertConfirm'),
          cancelText: tr('cancel'),
          disabled: actionBusy !== null,
          onConfirm: onConfirmConvert,
          onCancel: onCancelConfirm,
        })
      : null,
  );
}

function renderBackupSection({
  tr,
  hasPrev,
  pendingRestore,
  showRestoredBanner,
  restoreResult,
  effectiveBackupId,
  effectiveBackupPath,
  backupItems,
  backup,
  isActive,
  bili,
  status,
  showServerTerminal,
  migrationReceipt,
  actionBusy,
  copiedPath,
  confirmAction,
  onCopyPath,
  onSelectBackup,
  onToggleRestoreConfirm,
  onConfirmRestore,
  onCancelConfirm,
  onDismissRestored,
  onDismissReceipt,
}) {
  if (pendingRestore) {
    const pendingPath = pendingRestore.backupPath || effectiveBackupPath;
    return h('div', {
      key: 'pending-restore',
      'data-backup-pending-restore': pendingRestore.backupId,
      style: sectionRowStyle(hasPrev, statusNoticeStyle(TOKEN_STATE_WARNING, { gap: 3 })),
    },
      h('div', { style: { fontWeight: 600, color: TOKEN_TEXT_PRIMARY } },
        backup?.restoreUnsupported ? tr('backupSqliteTarget')
          : formatTemplate(tr('backupRestoreArmed'), { id: pendingRestore.backupId })),
      pendingPath
        ? h('div', { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' } },
            tr('backupPathLabel'),
            h('code', { 'data-backup-path': 'true', title: pendingPath, style: codePathStyle }, pendingPath),
            h('button', {
              type: 'button',
              'data-action': 'copy-backup-path',
              style: compactMicroButtonStyle,
              onClick: () => onCopyPath(pendingPath),
            }, copiedPath === pendingPath ? tr('copiedPath') : tr('copyPath')))
        : null,
    );
  }
  if (showRestoredBanner) {
    return h('div', {
      key: 'restored',
      'data-backup-restored': restoreResult.backupId,
      style: { ...(hasPrev ? dividerStyle : {}), display: 'flex', alignItems: 'center', gap: 6 },
    },
      h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_STATE_SUCCESS) }),
      h('span', { style: { flex: 1, color: TOKEN_TEXT_PRIMARY } },
        formatTemplate(tr('backupRestored'), { id: restoreResult.backupId })),
      h('button', {
        type: 'button',
        'data-action': 'dismiss-backup',
        'aria-label': tr('dismiss'),
        title: tr('dismiss'),
        style: compactDismissButtonStyle,
        onClick: onDismissRestored,
      }, '×'),
    );
  }
  const selectionDisabled = isActive || bili?.hasOpenTurn === true;
  const restoreDisabled = selectionDisabled || backup?.restoreUnsupported === true;
  const snapshotOnly = backupItems.find(item => item.backupId === effectiveBackupId)?.snapshotOnly
    ?? (migrationReceipt?.backupId === effectiveBackupId && migrationReceipt?.snapshotOnly === true);
  const serverOwnsMigrationDone = status.phase === 'done' && status.trigger === 'migration';
  const receiptLead = migrationReceipt?.completed && !showServerTerminal && !serverOwnsMigrationDone && !isActive
    && status.phase !== 'error' && status.resumable?.trigger !== 'migration' && !bili?.detected
    ? tr('biliConvertDone')
    : null;
  const sortedBackupItems = backupItems.length > 1
    ? [
        ...backupItems.filter(item => item.isBaseline || item.backupId === backup?.originalBackupId),
        ...backupItems.filter(item => !(item.isBaseline || item.backupId === backup?.originalBackupId)),
      ]
    : backupItems;
  return h('div', {
    key: 'backup-receipt',
    'data-backup-receipt': effectiveBackupId,
    style: sectionRowStyle(hasPrev),
  },
    receiptLead
      ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 5, color: TOKEN_TEXT_PRIMARY, fontWeight: 500, fontSize: 11 } },
          h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_STATE_SUCCESS) }),
          receiptLead)
      : null,
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
      h('div', { style: { flex: 1, minWidth: 140, display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden' } },
        h('span', {
          title: effectiveBackupPath || effectiveBackupId,
          style: { color: TOKEN_TEXT_PRIMARY, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
        }, formatTemplate(tr('backupSaved'), { id: effectiveBackupId })),
        effectiveBackupPath
          ? h('code', { 'data-backup-path': 'true', title: effectiveBackupPath, style: codePathStyle }, effectiveBackupPath)
          : null,
        effectiveBackupPath
          ? h('button', {
              type: 'button',
              'data-action': 'copy-backup-path',
              style: compactMicroButtonStyle,
              onClick: () => onCopyPath(effectiveBackupPath),
            }, copiedPath === effectiveBackupPath ? tr('copiedPath') : tr('copyPath'))
          : null,
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 } },
        sortedBackupItems.length > 1
          ? h('select', {
              'data-backup-select': 'true',
              'aria-label': tr('backupSelectLabel'),
              disabled: selectionDisabled,
              value: effectiveBackupId,
              style: disabledStyle(compactSelectStyle, selectionDisabled),
              onChange: onSelectBackup,
            }, sortedBackupItems.map(item =>
              h('option', { key: item.backupId, value: item.backupId },
                formatBackupOptionLabel(tr, item, backup?.originalBackupId)),
            ))
          : null,
        snapshotOnly || backup?.restoreUnsupported
          ? h('span', null, tr(snapshotOnly ? 'backupSnapshotOnly' : 'backupSqliteTarget')) : h('button', {
          type: 'button',
          'data-action': 'backup-restore',
          disabled: restoreDisabled,
          style: disabledStyle(compactButtonStyle, restoreDisabled),
          onClick: onToggleRestoreConfirm,
        }, actionBusy === 'restoring' ? tr('backupRestoring') : tr('backupRestore')),
        !isActive
          ? h('button', {
              type: 'button',
              'data-action': 'dismiss-backup',
              'aria-label': tr('dismiss'),
              title: tr('dismiss'),
              style: compactDismissButtonStyle,
              onClick: onDismissReceipt,
            }, '×')
          : null,
      ),
    ),
    confirmAction === 'restore' && !restoreDisabled && !snapshotOnly
      ? renderInlineConfirmBar({
          confirmKey: 'backup-restore',
          hintText: formatTemplate(tr('backupRestoreConfirmHint'), { id: effectiveBackupId }),
          confirmText: tr('backupRestoreConfirm'),
          cancelText: tr('cancel'),
          disabled: actionBusy !== null,
          onConfirm: () => onConfirmRestore(effectiveBackupId),
          onCancel: onCancelConfirm,
        })
      : null,
  );
}

function renderArchiveWarningSection({ tr, hasPrev, archiveWarning, onDismiss }) {
  return h('div', {
    key: 'archive-warning',
    'data-archive-warning': 'true',
    style: sectionRowStyle(hasPrev, statusNoticeStyle(TOKEN_STATE_WARNING, { gap: 3 })),
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
      h('span', { style: { flex: 1, minWidth: 160, fontWeight: 600, fontSize: 12, color: TOKEN_TEXT_PRIMARY } },
        tr('archiveWarnDockTitle')),
      h('button', {
        type: 'button',
        'data-action': 'dismiss-archive-warning',
        'aria-label': tr('dismiss'),
        title: tr('dismiss'),
        style: compactDismissButtonStyle,
        onClick: onDismiss,
      }, '×'),
    ),
    h('div', { style: { fontSize: 11, color: TOKEN_TEXT_PRIMARY, lineHeight: 1.4 } },
      formatTemplate(tr('archiveWarnDockDetail'), {
        total: formatBytes(archiveWarning.totalBytes),
        warn: formatBytes(archiveWarning.warnBytes),
      })),
    h('div', { style: { fontSize: 11, color: TOKEN_TEXT_SECONDARY, lineHeight: 1.35 } },
      tr('archiveWarnDockNoAutoDelete')),
  );
}

function appendProgressAndWarnings(sections, {
  tr, view, status, actionError, actionBusy, skipOnceNotice, cancelBusy, copiedDiagnostic, handlers,
  telemetryItems, settledTelemetryItems = [],
}) {
  if (view.showBiliConflict) {
    sections.push(...renderConflictBannerAndModal({
      tr,
      biliConflict: view.biliConflict,
      biliConflictKey: view.biliConflictKey,
      showBiliConflictModal: view.showBiliConflictModal,
      onReopen: handlers.onReopenBiliModal,
      onDismissModal: handlers.onDismissBiliModal,
    }));
  }
  if (view.showEngineInactiveRow) {
    sections.push(
      h('div', {
        key: 'engine-inactive',
        role: 'alert',
        'data-compaction-section': 'engine-inactive',
        'data-engine-inactive': 'true',
        style: sectionRowStyle(sections.length > 0, statusNoticeStyle(TOKEN_STATE_WARNING, { gap: 3 })),
      },
        h('div', { style: { fontWeight: 600, fontSize: 12, color: TOKEN_TEXT_PRIMARY } }, tr('engineInactiveTitle')),
        h('div', { style: { fontSize: 11, color: TOKEN_TEXT_PRIMARY, lineHeight: 1.4 } }, tr('engineInactiveBody')),
      ),
    );
  }
  if (view.isActive) {
    sections.push(renderActiveProgressSection({
      tr,
      status: status.active ? status : EMPTY_STATUS,
      activePhase: view.activePhase,
      progressPercent: view.progressPercent,
      indeterminateStep: view.indeterminateStep,
      telemetryItems,
      cancelBusy,
      onCancel: handlers.onCancel,
    }));
  }
  if (view.showTerminalRow) {
    sections.push(renderTerminalSection({
      tr,
      copiedDiagnostic,
      onShare: view.showBreakerRow ? null : handlers.onCopyDiagnostic,
      onSkipOnce: view.showBreakerRow ? null : handlers.onSkipOnce,
      hasPrev: sections.length > 0,
      actionError,
      actionBusy,
      status,
      settledTelemetryItems,
      onDismiss: handlers.onDismissTerminal,
    }));
  } else if (!view.isActive && !view.terminalKey && settledTelemetryItems.length > 0) {
    sections.push(
      h('div', {
        key: 'settled-telemetry',
        'data-compaction-section': 'telemetry',
        style: { ...(sections.length > 0 ? dividerStyle : {}), display: 'flex', alignItems: 'center', gap: 6 },
      },
        h('div', {
          'data-compaction-telemetry': 'true',
          style: { fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
        }, settledTelemetryItems.join(' · ')),
      ),
    );
  }
  if (status.skipOnceArmed || skipOnceNotice) {
    sections.push(
      h('div', {
        key: 'skip-once-armed',
        'data-skip-once-armed': 'true',
        style: sectionRowStyle(sections.length > 0, {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          fontSize: 11,
          color: TOKEN_TEXT_PRIMARY,
        }),
      },
        h('span', { 'aria-hidden': 'true', style: statusDotStyle(TOKEN_STATE_WARNING) }),
        skipOnceNotice || tr('skipOnceArmedNotice')),
    );
  }
}

function appendRecoveryControls(sections, {
  tr, view, status, actionBusy, copiedDiagnostic, copiedPath, confirmAction, handlers,
  restoreResult, migrationReceipt,
}) {
  if (view.showBreakerRow) {
    sections.push(renderBreakerSection({
      tr,
      hasPrev: sections.length > 0,
      isBypassedActive: view.isBypassedActive,
      pressureBreakerAction: view.pressureBreakerAction,
      status,
      actionBusy,
      copiedDiagnostic,
      confirmAction,
      onToggleBypassConfirm: () => handlers.toggleConfirm('bypass-breaker'),
      onRetry: handlers.onRetry,
      onSkipOnce: handlers.onSkipOnce,
      onBypass: handlers.onBypass,
      onCancelConfirm: handlers.onCancelConfirm,
      onCopyDiagnostic: handlers.onCopyDiagnostic,
    }));
  }
  if (view.showResumeRow) {
    sections.push(renderResumableSection({
      tr,
      hasPrev: sections.length > 0,
      resumable: view.resumable,
      actionBusy,
      confirmAction,
      onResume: handlers.onResume,
      onToggleResumeConfirm: () => handlers.toggleConfirm('resume-' + view.resumable.jobId),
      onToggleDiscardConfirm: () => handlers.toggleConfirm('discard-resume'),
      onConfirmDiscard: handlers.onConfirmDiscard,
      onCancelConfirm: handlers.onCancelConfirm,
    }));
  }
  if (view.showBiliRow) {
    sections.push(renderBiliCompatSection({
      tr,
      hasPrev: sections.length > 0,
      bili: view.bili,
      isActive: view.isActive,
      actionBusy,
      confirmAction,
      onToggleConvertConfirm: () => handlers.toggleConfirm('convert'),
      onConfirmConvert: handlers.onConfirmConvert,
      onCancelConfirm: handlers.onCancelConfirm,
      onDismiss: handlers.onDismissBiliCompat,
    }));
  }
  if (view.showBackupRow) {
    sections.push(renderBackupSection({
      tr,
      hasPrev: sections.length > 0,
      pendingRestore: view.pendingRestore,
      showRestoredBanner: view.showRestoredBanner,
      restoreResult,
      effectiveBackupId: view.effectiveBackupId,
      effectiveBackupPath: view.effectiveBackupPath,
      backupItems: view.backupItems,
      backup: view.backup,
      isActive: view.isActive,
      bili: view.bili,
      status,
      showServerTerminal: view.showServerTerminal,
      migrationReceipt,
      actionBusy,
      copiedPath,
      confirmAction,
      onCopyPath: handlers.onCopyPath,
      onSelectBackup: handlers.onSelectBackup,
      onToggleRestoreConfirm: () => handlers.toggleConfirm('restore'),
      onConfirmRestore: handlers.onConfirmRestore,
      onCancelConfirm: handlers.onCancelConfirm,
      onDismissRestored: handlers.onDismissRestored,
      onDismissReceipt: handlers.onDismissReceipt,
    }));
  }
}

function appendStorageAndPreheatStatus(sections, { tr, view, actionBusy, handlers }) {
  if (view.showArchiveWarning) {
    sections.push(renderArchiveWarningSection({
      tr,
      hasPrev: sections.length > 0,
      archiveWarning: view.archiveWarning,
      onDismiss: handlers.onDismissArchiveWarning,
    }));
  }
  if (view.showSessionMemoryRow && view.sessionMemory) {
    const sm = view.sessionMemory;
    const smText = sm.updating
      ? formatTemplate(tr('sessionMemoryUpdating'), { used: sm.callsUsed ?? 0, max: sm.maxCalls ?? 0 })
      : sm.ready
        ? formatTemplate(tr('sessionMemoryReady'), { nodes: sm.coveredNodes ?? 0, used: sm.callsUsed ?? 0, max: sm.maxCalls ?? 0 })
        : formatTemplate(tr('sessionMemoryActive'), { used: sm.callsUsed ?? 0, max: sm.maxCalls ?? 0 });
    sections.push(
      h('div', {
        key: 'session-memory',
        'data-compaction-section': 'session-memory',
        style: { ...(sections.length > 0 ? dividerStyle : {}), fontSize: 11, lineHeight: 1.35, color: TOKEN_TEXT_SECONDARY, fontVariantNumeric: 'tabular-nums' },
      }, smText),
    );
  }
  if (view.showSlowNudgeRow && view.slowNudge) {
    sections.push(
      h('div', {
        key: 'slow-nudge',
        'data-compaction-section': 'slow-nudge',
        style: {
          ...(sections.length > 0 ? dividerStyle : {}),
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexWrap: 'wrap',
          fontSize: 11,
          lineHeight: 1.35,
          color: TOKEN_TEXT_SECONDARY,
        },
      },
        h('span', { style: { flex: 1, minWidth: 180 } },
          formatTemplate(tr('slowNudgeText'), { sec: view.slowNudge.elapsedSec })),
        h('button', {
          type: 'button',
          'data-action': 'enable-session-memory-jit',
          disabled: actionBusy !== null,
          style: disabledStyle(compactPrimaryButtonStyle, actionBusy !== null),
          onClick: handlers.onEnableSlowNudgeJit,
        }, actionBusy === 'enabling-jit' ? tr('slowNudgeEnabling') : tr('slowNudgeEnable')),
        h('button', {
          type: 'button',
          'data-action': 'dismiss-slow-nudge',
          'aria-label': tr('dismiss'),
          title: tr('dismiss'),
          disabled: actionBusy !== null,
          style: compactDismissButtonStyle,
          onClick: handlers.onDismissSlowNudge,
        }, '×'),
      ),
    );
  }
}

/** Keep alerts above recovery actions and base separators on the visible rows. */
export function buildProgressCardSections(props) {
  const sections = [];
  appendProgressAndWarnings(sections, props);
  appendRecoveryControls(sections, props);
  appendStorageAndPreheatStatus(sections, props);
  return sections;
}
