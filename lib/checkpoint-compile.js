// Shared checkpoint compilation, structural validation, size-reduction checks,
// cache reuse key verification, and unconditional hard-redline audit gates.

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { auditInstructionProvenance, summarizeProvenanceFailures } from './audit.js';
import { buildAuditFallbackPayloadDetailed, classifyTier2Warnings } from './audit-fallback.js';
import { DEFAULT_CONFIG } from './config.js';
import { auditMemorySelection } from './constraint-scope.js';
import { deduplicateNotes, retiredMemoryPresent } from './memory-policy.js';
import { approxTokens } from './meter.js';
import { validateProgressFacts } from './progress-facts.js';
import { sourceKindOf } from './source-provenance.js';
import { canonicalMessageBytes } from './summary-budget.js';
import {
  detectCheckpointFormat,
  materializeUserMessageSection,
  summaryProse,
  validateCheckpointCoverage,
  validateSummaryStructure,
  validateUserMessageSection,
} from './validate.js';

export const CHECKPOINT_TEMPLATE_VERSION = 2;
export const AUDIT_KERNEL_VERSION = 2;
export const LIFECYCLE_RULES_VERSION = 2;

export function getCheckpointVersionIdentity() {
  return {
    checkpointTemplateVersion: CHECKPOINT_TEMPLATE_VERSION,
    auditKernelVersion: AUDIT_KERNEL_VERSION,
    lifecycleRulesVersion: LIFECYCLE_RULES_VERSION,
  };
}

const sha256Hex = (v) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
const normBudget = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : null);

function itemParts(item) {
  if (!item || typeof item !== 'object') return [];
  if (Array.isArray(item.blocks) && item.blocks.length > 0) return item.blocks.map((b) => (typeof b?.text === 'string' ? b.text : ''));
  return [typeof item.text === 'string' ? item.text : ''];
}

export function computePinnedRulesHash(pinnedRulesBlock) {
  return sha256Hex(typeof pinnedRulesBlock === 'string' ? pinnedRulesBlock : '');
}

export function computeSourceIdentityHash({ shadowedSeqs = [], preserved = [], memorySelection = null } = {}) {
  const mapList = (list) =>
    Array.isArray(list)
      ? list.map((i) => ({ seq: Number.isSafeInteger(i?.seq) ? i.seq : null, sourceKind: typeof i?.sourceKind === 'string' ? i.sourceKind : null, parts: itemParts(i) }))
      : [];
  const decisions = Array.isArray(memorySelection?.decisions)
    ? memorySelection.decisions.map((d) => ({
        seq: Number.isSafeInteger(d?.seq) ? d.seq : null,
        status: typeof d?.status === 'string' ? d.status : null,
        by: Number.isSafeInteger(d?.by) ? d.by : null,
        reason: typeof d?.reason === 'string' ? d.reason : null,
        sha256: typeof d?.sha256 === 'string' ? d.sha256 : null,
      }))
    : [];
  return sha256Hex({
    shadowedSeqs: Array.isArray(shadowedSeqs) ? shadowedSeqs.filter(Number.isSafeInteger) : [],
    preserved: Array.isArray(preserved) ? preserved.map((i) => ({ seq: Number.isSafeInteger(i?.seq) ? i.seq : null, parts: itemParts(i) })) : [],
    active: mapList(memorySelection?.active),
    retained: mapList(memorySelection?.retained),
    decisions,
  });
}

export function buildValidatedReuseKey({
  rawText,
  surfaceNodes = null,
  replaceGeneration = 0,
  pinnedRulesBlock = '',
  format = 'v1',
  sourceIdentityHash = '',
  localCheckpointBudgetTokens = null,
} = {}) {
  const resolvedFormat = format === 'v1' || format === 'v2' ? format : detectCheckpointFormat(rawText) === 'v2' ? 'v2' : 'v1';
  return {
    rawText: typeof rawText === 'string' ? rawText : '',
    surfaceNodes: Array.isArray(surfaceNodes) ? [...surfaceNodes] : null,
    replaceGeneration: Number.isFinite(replaceGeneration) ? replaceGeneration : 0,
    pinnedRulesHash: computePinnedRulesHash(pinnedRulesBlock),
    format: resolvedFormat,
    sourceIdentityHash: String(sourceIdentityHash ?? ''),
    localCheckpointBudgetTokens: normBudget(localCheckpointBudgetTokens),
  };
}

export function canReuseValidatedCheckpoint(validated, expected) {
  if (!validated || !expected) return false;
  if (validated.rawText !== expected.rawText) return false;
  if ((validated.replaceGeneration ?? 0) !== (expected.replaceGeneration ?? 0)) return false;
  if (!Array.isArray(validated.surfaceNodes) || !Array.isArray(expected.surfaceNodes)) return false;
  if (validated.surfaceNodes.length !== expected.surfaceNodes.length) return false;
  for (let i = 0; i < validated.surfaceNodes.length; i += 1) {
    if (validated.surfaceNodes[i] !== expected.surfaceNodes[i]) return false;
  }
  return (
    Boolean(validated.pinnedRulesHash) &&
    validated.pinnedRulesHash === expected.pinnedRulesHash &&
    (validated.format ?? 'v1') === (expected.format ?? 'v1') &&
    Boolean(validated.sourceIdentityHash) &&
    validated.sourceIdentityHash === expected.sourceIdentityHash &&
    (validated.localCheckpointBudgetTokens ?? null) === (expected.localCheckpointBudgetTokens ?? null)
  );
}

export function isHardConstraintConflict(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.reason === 'polarity' || item.reason === 'scope') return true;
  if (item.reason === 'value' && item.scalarSubjectMismatch === true) return true;
  return item.reason === 'range' || item.reason === 'relation' || item.reason === 'exception';
}

export function splitAuditFindings(lost, policy) {
  const polarity = []; const provenance = []; const hardConflicts = [];
  const softConflicts = []; const conflictOther = []; const coverageOther = []; const other = [];
  for (const item of lost ?? []) {
    if (item?.reason === 'polarity') polarity.push(item);
    else if (item?.reason === 'provenance') provenance.push(item);
    else {
      other.push(item);
      if (item?.reason === 'coverage') coverageOther.push(item);
      else { conflictOther.push(item); (isHardConstraintConflict(item) ? hardConflicts : softConflicts).push(item); }
    }
  }
  const provenanceSummary = provenance.length ? summarizeProvenanceFailures(provenance) : null;
  const provenanceBlocked = Boolean(provenanceSummary && (provenanceSummary.hardProvenance.length > 0 || policy?.auditProvenanceBlock !== false));
  return { polarity, provenance, hardConflicts, softConflicts, conflictOther, coverageOther, coverageOnly: coverageOther, other, provenanceSummary, provenanceBlocked };
}

function collectSourceKindMeta(session, items) {
  const firstSeq = items[0]?.seq ?? null;
  const sourceKind = items[0]?.sourceKind ?? (session ? sourceKindOf(session, firstSeq) : null) ?? 'user';
  const nonUserSourceKinds = [
    ...new Set(
      items
        .map((i) => i?.sourceKind ?? (session ? sourceKindOf(session, i?.seq) : null))
        .filter((k) => typeof k === 'string' && k && k !== 'user' && k !== 'compact-checkpoint'),
    ),
  ];
  return { firstSeq, sourceKind, nonUserSourceKinds };
}

function evaluateAuditGateCore({
  auditReport,
  policy,
  session = null,
  softenCoverageForFocus = false,
  compactionId = '',
  splitLost = null,
  log = null,
  continuation = false,
  allowAcceptedFallback = false,
  maxAuditFallbackConflicts = 3,
}) {
  if (policy?.auditEnabled === false) {
    return { ok: true, audit: auditReport, split: null, semanticWarnings: [], tier2Warnings: [] };
  }
  const lost = auditReport?.lost ?? [];
  const split = typeof splitLost === 'function' ? splitLost(lost, policy) : splitAuditFindings(lost, policy);
  const hardConflicts = split?.hardConflicts ?? [];
  const softConflicts = split?.softConflicts ?? [];
  const coverageItems = split?.coverageOnly ?? split?.coverageOther ?? [];
  const softCoverageCount = auditReport?.softCoverageCount ?? 0;

  if (softCoverageCount > 0 && lost.length === 0 && typeof log === 'function') {
    const scope = auditReport?.coverageScope ?? DEFAULT_CONFIG.auditCoverageScope;
    const prefix = continuation ? 'continuation constraint audit' : 'constraint audit';
    log('warn', `${prefix} ${compactionId}: ${softCoverageCount} out-of-window (${scope}) ordinary coverage gap(s) allowed without blocking`);
  }

  const hasSemantic = split.polarity.length > 0 || Boolean(split.provenanceSummary) || hardConflicts.length > 0 || softConflicts.length > 0 || coverageItems.length > 0;
  if (!hasSemantic) return { ok: true, audit: auditReport, split, semanticWarnings: [], tier2Warnings: [] };

  const prefix = continuation ? 'continuation constraint audit' : 'constraint audit';
  const semanticWarnings = [];
  if (split.polarity.length > 0) {
    const { firstSeq, sourceKind, nonUserSourceKinds } = collectSourceKindMeta(session, split.polarity);
    const msg = continuation
      ? `Continuation notes may reverse a source requirement polarity (seq=${firstSeq ?? 'unknown'}, source=${sourceKind}); advisory only.`
      : `summary may contradict a source constraint (seq=${firstSeq ?? 'unknown'}, source=${sourceKind}, reason=polarity); advisory only`;
    log?.('warn', `${prefix} ${compactionId}: ${msg}`);
    semanticWarnings.push({
      code: 'CONSTRAINT_POLARITY_LOST', constraintSeq: firstSeq, constraintSourceKind: sourceKind,
      ...(nonUserSourceKinds.length > 0 ? { constraintSourceKinds: nonUserSourceKinds } : {}),
      lost: split.polarity, message: msg,
    });
  }
  if (split.provenanceSummary) {
    const p = split.provenanceSummary;
    const msg = continuation
      ? `Continuation notes include an approval/instruction claim without an exact verified user source (${p.provenanceKind}); re-confirm before acting.`
      : `Generated instructions or permissions lack an exact verified user source (reason=provenance, kind=${p.provenanceKind}); re-confirm before acting.`;
    log?.('warn', `${prefix} ${compactionId}: ${msg}`);
    semanticWarnings.push({
      code: 'CONSTRAINT_LOST', constraintReason: 'provenance',
      provenanceLine: p.provenanceLine, provenanceKind: p.provenanceKind,
      lost: split.provenance, message: msg,
    });
  }
  const otherFindings = [...hardConflicts, ...softConflicts, ...coverageItems];
  if (otherFindings.length > 0) {
    if (softenCoverageForFocus === true && hardConflicts.length === 0 && softConflicts.length === 0) {
      log?.('warn', `focus-mode constraint audit ${compactionId}: ${coverageItems.length}/${auditReport?.checked ?? 0} non-polarity coverage gap(s) allowed (worst coverage ${auditReport?.worstCoverage})`);
    } else {
      const first = otherFindings[0];
      const { firstSeq, sourceKind, nonUserSourceKinds } = collectSourceKindMeta(session, otherFindings);
      const msg = continuation
        ? `Continuation notes may omit or alter a source constraint (seq=${firstSeq ?? 'unknown'}, reason=${first?.reason ?? 'coverage'}); advisory only.`
        : `summary advisory audit finding (seq=${firstSeq}, reason=${first?.reason ?? 'coverage'}); continuing without blocking`;
      log?.('warn', `${prefix} ${compactionId}: ${msg}`);
      semanticWarnings.push({
        code: 'CONSTRAINT_LOST', constraintSeq: firstSeq, constraintReason: first?.reason ?? null, constraintSourceKind: sourceKind,
        ...(nonUserSourceKinds.length > 0 ? { constraintSourceKinds: nonUserSourceKinds } : {}),
        lost: otherFindings, message: msg,
      });
    }
  }
  const tier2Warnings = classifyTier2Warnings(semanticWarnings, lost);
  return { ok: true, audit: auditReport, split, semanticWarnings, tier2Warnings };
}

export function evaluateCheckpointAuditGate(args) {
  return evaluateAuditGateCore({ ...args, continuation: false });
}

export function checkCheckpointSizeReduction({
  blocks,
  rawText,
  shadowedTokenCount,
  shadowedCanonicalBytes,
  estimateTokens,
  localCheckpointBudgetTokens = null,
}) {
  const checkpointTokens = estimateTokens(blocks);
  const checkpointBytes = canonicalMessageBytes([{ role: 'user', content: blocks }]);
  const localBudget = normBudget(localCheckpointBudgetTokens);
  const hasTokenCap = Number.isFinite(shadowedTokenCount) && shadowedTokenCount > 0;
  const hasByteCap = Number.isFinite(shadowedCanonicalBytes) && shadowedCanonicalBytes > 0;
  const effTokenLimit = localBudget !== null ? (hasTokenCap ? Math.min(shadowedTokenCount - 1, localBudget) : localBudget) : (hasTokenCap ? shadowedTokenCount - 1 : Infinity);
  const localTargetExceeded = localBudget !== null && checkpointTokens > localBudget;
  const tokensExceeded = hasTokenCap && checkpointTokens >= shadowedTokenCount;
  const SMALL_SPAN_BYTE_GUARD_FLOOR = 4096;
  const enforceByteCap =
    hasByteCap &&
    (shadowedCanonicalBytes >= SMALL_SPAN_BYTE_GUARD_FLOOR || !hasTokenCap || tokensExceeded);
  const bytesExceeded = enforceByteCap && checkpointBytes >= shadowedCanonicalBytes;
  if (checkpointTokens > effTokenLimit || tokensExceeded || bytesExceeded) {
    const proseBytes = Buffer.byteLength(summaryProse(rawText), 'utf8');
    const fixedBytes = Math.max(0, checkpointBytes - proseBytes);
    const maxFromCanonical = hasByteCap ? Math.max(0, shadowedCanonicalBytes - fixedBytes - 1) : Math.max(0, proseBytes - 1);
    let maxFromTokens = maxFromCanonical;
    if (Number.isFinite(effTokenLimit) && checkpointTokens > effTokenLimit) {
      const excess = Math.max(0, checkpointTokens - effTokenLimit);
      const proseTok = approxTokens(summaryProse(rawText));
      maxFromTokens = Math.max(0, Math.min(Math.max(512, proseBytes - excess * 3), Math.max(512, Math.floor((effTokenLimit - Math.max(0, checkpointTokens - proseTok)) * 2.8))));
    }
    const maxSummaryBytes = Math.min(maxFromCanonical, maxFromTokens);
    const reduceBy = Math.max(1, proseBytes - maxSummaryBytes);
    const message =
      checkpointTokens > effTokenLimit || tokensExceeded
        ? localTargetExceeded
          ? `complete checkpoint exceeds local target budget (${checkpointTokens} > ${localBudget} tokens; maxSummaryBytes=${maxSummaryBytes}, reduce summary prose by at least ${reduceBy} UTF-8 bytes)`
          : `complete checkpoint is not smaller than its source span (${checkpointTokens} >= ${shadowedTokenCount} tokens, ${checkpointBytes}/${shadowedCanonicalBytes} bytes; maxSummaryBytes=${maxSummaryBytes}, reduce summary prose by at least ${reduceBy} UTF-8 bytes)`
        : `complete checkpoint does not reduce canonical UTF-8 message bytes (${checkpointBytes} >= ${shadowedCanonicalBytes} bytes; maxSummaryBytes=${maxSummaryBytes}, reduce summary prose by at least ${reduceBy} UTF-8 bytes)`;
    return { ok: false, code: 'SUMMARY_NOT_SMALLER', ...(localTargetExceeded ? { localTargetExceeded: true } : {}), message, maxSummaryBytes };
  }
  return { ok: true, checkpointTokens, checkpointBytes };
}

export function compileAndValidateCheckpoint({
  rawText, language = 'en', format = 'v2', session = null, shadowedSeqs = [], preserved = [],
  expectedUserMessages = [], referenceMessages = [], memorySelection = null, progressSelection = null,
  policy = DEFAULT_CONFIG, compactionId = '', buildBlocks, estimateTokens,
  shadowedTokenCount, shadowedCanonicalBytes, localCheckpointBudgetTokens = null,
  pinnedRulesBlock = '', surfaceNodes = null, replaceGeneration = 0, softenCoverageForFocus = false,
  runAudit = null, auditSelection = null, splitLost = null, log = null,
}) {
  const semanticWarnings = [];
  const semanticLost = [];
  const seenLost = new Set();
  const pushLost = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item !== 'object') continue;
      const key = `${item.reason ?? ''}\0${item.seq ?? ''}\0${item.line ?? ''}`;
      if (!seenLost.has(key)) {
        seenLost.add(key);
        semanticLost.push(item);
      }
    }
  };
  const auditEnabled = policy?.auditEnabled !== false;
  const structure = validateSummaryStructure(rawText ?? '', { language, format });
  if (!structure.ok) return structure;
  const retired = auditEnabled && memorySelection ? retiredMemoryPresent(rawText, memorySelection) : null;
  if (retired) {
    const msg = `Summary may revive a retired (${retired.reason}) request from seq ${retired.seq}; advisory only.`;
    log?.('warn', `constraint audit ${compactionId}: ${msg}`);
    semanticWarnings.push({ code: 'RETIRED_MEMORY_REINTRODUCED', constraintSeq: retired.seq ?? null, message: msg, lost: [] });
  }
  const excerpts = memorySelection?.excerpts ?? [];
  const compiledRawText = materializeUserMessageSection(deduplicateNotes(rawText, preserved), preserved, language, { format: structure.format, excerpts });
  const summary = [{ type: 'text', text: compiledRawText }];
  const compiled = validateSummaryStructure(compiledRawText, { language, format: structure.format });
  if (!compiled.ok) return compiled;
  const listed = validateUserMessageSection(compiled.userSectionBody, preserved, { userSectionNumber: compiled.userSectionNumber, excerpts });
  if (!listed.ok) return listed;

  let reinjectInfo = null;
  let effectivePinnedRulesBlock = pinnedRulesBlock;
  let blocks = buildBlocks(summary, compiledRawText, effectivePinnedRulesBlock, { suppressTelemetry: true, onReinjectMeasured: (info) => { reinjectInfo = info; } });
  const coverage = validateCheckpointCoverage(blocks, preserved, { expected: preserved });
  if (!coverage.ok) return coverage;

  const sizeVerdict = checkCheckpointSizeReduction({ blocks, rawText: compiledRawText, shadowedTokenCount, shadowedCanonicalBytes, estimateTokens, localCheckpointBudgetTokens });
  if (!sizeVerdict.ok) return { ...sizeVerdict, rawText: compiledRawText, summary };

  let auditReport = null;
  let auditFallback = null;
  let auditFallbackSkippedReason = null;
  if (auditEnabled) {
    if (progressSelection) {
      const pv = validateProgressFacts(compiledRawText, progressSelection);
      if (!pv.ok) {
        log?.('warn', `progress advisory ${compactionId}: ${pv.message}; continuing without blocking`);
        semanticWarnings.push({ code: pv.code ?? 'PROGRESS_FACT_CONFLICT', message: pv.message, lost: [] });
      }
    }

    const provenance = auditInstructionProvenance({
      userMessages: memorySelection?.provenanceUserMessages ?? expectedUserMessages,
      retiredDecisions: memorySelection?.provenanceRetiredDecisions ?? memorySelection?.decisions,
      summaryText: compiledRawText,
      referenceMessages,
    });
    if (provenance.length > 0) {
      const p = summarizeProvenanceFailures(provenance);
      log?.('warn', `provenance advisory ${compactionId}: unverified permission/instruction claim (kind=${p.provenanceKind}); re-confirm before acting`);
      semanticWarnings.push({
        code: 'CONSTRAINT_LOST', constraintReason: 'provenance', provenanceLine: p.provenanceLine, provenanceKind: p.provenanceKind,
        message: `Generated instructions or permissions lack an exact verified user source (reason=provenance, kind=${p.provenanceKind}); re-confirm before acting.`,
        lost: provenance,
      });
      pushLost(provenance);
    }

    const checkpointText = Array.isArray(blocks) ? blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : undefined;
    auditReport = typeof runAudit === 'function'
      ? runAudit({ rawText: compiledRawText, blocks })
      : auditSelection
        ? auditMemorySelection({
            selection: auditSelection, summaryText: compiledRawText, checkpointText,
            threshold: policy?.auditCoverageThreshold ?? DEFAULT_CONFIG.auditCoverageThreshold,
            coverageScope: policy?.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope,
            includeAllConflicts: true, referenceMessages,
          })
        : null;

    if (auditReport) {
      const gate = evaluateAuditGateCore({ auditReport, policy, session, softenCoverageForFocus, compactionId, splitLost, log, continuation: false });
      if (Array.isArray(gate.semanticWarnings) && gate.semanticWarnings.length > 0) {
        semanticWarnings.push(...gate.semanticWarnings);
        for (const w of gate.semanticWarnings) pushLost(w.lost);
      }
    }

    if (!effectivePinnedRulesBlock && semanticLost.length > 0) {
      const built = buildAuditFallbackPayloadDetailed({
        blockingLost: semanticLost,
        session,
        userMessages: expectedUserMessages,
        language,
      });
      if (built.ok) {
        let pinnedReinjectInfo = null;
        const pinnedBlocks = buildBlocks(summary, compiledRawText, built.payload.pinnedRulesBlock, {
          suppressTelemetry: true,
          onReinjectMeasured: (info) => { pinnedReinjectInfo = info; },
        });
        const pinnedCov = validateCheckpointCoverage(pinnedBlocks, preserved, { expected: preserved });
        const pinnedSize = pinnedCov.ok
          ? checkCheckpointSizeReduction({ blocks: pinnedBlocks, rawText: compiledRawText, shadowedTokenCount, shadowedCanonicalBytes, estimateTokens, localCheckpointBudgetTokens })
          : { ok: false };
        if (pinnedCov.ok && pinnedSize.ok) {
          effectivePinnedRulesBlock = built.payload.pinnedRulesBlock;
          blocks = pinnedBlocks;
          reinjectInfo = pinnedReinjectInfo;
          auditFallback = built.payload.auditFallback;
          log?.('warn', `audit advisory quotes attached for ${compactionId} (codes=${auditFallback.codes.join(',')}, seqs=${auditFallback.seqs.join(',')}, pinned=${auditFallback.pinnedCount}, bytes=${auditFallback.bytes})`);
        } else {
          auditFallbackSkippedReason = !pinnedCov.ok ? 'structure_invalid' : 'not_smaller';
          log?.('warn', `audit advisory quotes skipped for ${compactionId} (reason=${auditFallbackSkippedReason}); committing summary without pinned quotes`);
        }
      } else {
        auditFallbackSkippedReason = built.skippedReason;
        log?.('warn', `audit advisory quotes skipped for ${compactionId} (reason=${auditFallbackSkippedReason}); committing summary without pinned quotes`);
      }
    }
  }

  const tier2Warnings = auditEnabled ? classifyTier2Warnings(semanticWarnings, semanticLost) : [];
  const sourceIdentityHash = computeSourceIdentityHash({ shadowedSeqs, preserved, memorySelection });
  const validatedEntry = {
    ...buildValidatedReuseKey({ rawText: compiledRawText, surfaceNodes, replaceGeneration, pinnedRulesBlock: effectivePinnedRulesBlock, format: compiled.format, sourceIdentityHash, localCheckpointBudgetTokens }),
    blocks, reinjectInfo,
  };
  return {
    ok: true, listed, format: compiled.format, userSectionNumber: compiled.userSectionNumber,
    rawText: compiledRawText, summary, blocks, reinjectInfo, sourceIdentityHash, validated: validatedEntry, audit: auditReport,
    ...(effectivePinnedRulesBlock ? { pinnedRulesBlock: effectivePinnedRulesBlock } : {}),
    ...(auditFallback ? { auditFallback } : {}),
    ...(auditFallbackSkippedReason ? { auditFallbackSkippedReason } : {}),
    ...(semanticWarnings.length > 0 ? { semanticWarnings, auditAdvisoryLost: semanticLost } : {}),
    ...(tier2Warnings.length > 0 ? { tier2Warnings } : {}),
  };
}

export function validateContinuationAuditGate({
  text, checkpoint, selection, referenceMessages = [], session = null, policy = DEFAULT_CONFIG,
  compactionId = '', allowAcceptedFallback = false, softenCoverageForFocus = false,
  auditCoverageScope = DEFAULT_CONFIG.auditCoverageScope, onSoftAuditWarning = null,
  logger = null, maxAuditFallbackConflicts = 3,
}) {
  if (policy?.auditEnabled === false) {
    return { ok: true, audit: null, semanticWarnings: [], tier2Warnings: [] };
  }
  const auditReport = auditMemorySelection({
    selection, summaryText: text, checkpointText: checkpoint, threshold: policy.auditCoverageThreshold,
    coverageScope: auditCoverageScope, includeAllConflicts: true, referenceMessages,
  });
  if (!auditReport.lost.length) {
    if (auditReport.softCoverageCount > 0) {
      logger?.warn?.(`[compaction-weave] continuation constraint audit ${compactionId}: ${auditReport.softCoverageCount} out-of-window (${auditReport.coverageScope}) ordinary coverage gap(s) allowed without blocking`);
    }
    return { ok: true, audit: auditReport };
  }
  const gate = evaluateAuditGateCore({
    auditReport, policy, session, softenCoverageForFocus, compactionId,
    log: logger ? (_, m) => logger.warn(`[compaction-weave] ${m}`) : null,
    continuation: true, allowAcceptedFallback, maxAuditFallbackConflicts,
  });
  if (gate.split?.provenanceSummary) onSoftAuditWarning?.(gate.split.provenanceSummary);
  return {
    ok: true,
    audit: auditReport,
    ...(gate.semanticWarnings?.length > 0 ? { semanticWarnings: gate.semanticWarnings } : {}),
  };
}

// The fixed template is unavoidable even with empty model prose.
export function estimateRequiredCheckpointFloor(preserved) {
  return preserved.reduce((tokens, item) => {
    const text = typeof item?.text === 'string' ? item.text : item?.blocks?.map(block => block?.text ?? '').join('\n');
    return tokens + approxTokens(text ?? '');
  }, 120);
}

export function precheckRequiredCheckpointFloor({
  shadowedTokens, requiredFloorTokens, targetBudgetTokens = null, messageBudgetTokens = null,
} = {}) {
  const span = Number.isFinite(shadowedTokens) ? shadowedTokens : 0;
  const floor = Number.isFinite(requiredFloorTokens) ? requiredFloorTokens : 0;
  if (floor > 0 && span > 0 && floor >= span) {
    return { feasible: false, reason: 'floor-exceeds-span', requiredFloorTokens: floor, shadowedTokens: span };
  }
  if (Number.isFinite(targetBudgetTokens) && targetBudgetTokens > 0 && floor > targetBudgetTokens) {
    return { feasible: false, reason: 'floor-exceeds-target-budget', requiredFloorTokens: floor, targetBudgetTokens, messageBudgetTokens };
  }
  return { feasible: true, requiredFloorTokens: floor, shadowedTokens: span };
}

export function computeDeferralIdentity({ shadowedSeqs = [], sourceHash = '', reasonCode = '', policyFingerprint = '' } = {}) {
  return sha256Hex({
    shadowedSeqs: Array.isArray(shadowedSeqs) ? shadowedSeqs.filter(Number.isSafeInteger) : [],
    sourceHash: String(sourceHash ?? ''), reasonCode: String(reasonCode ?? ''), policyFingerprint: String(policyFingerprint ?? ''),
  });
}
