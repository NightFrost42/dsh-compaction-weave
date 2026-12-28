// Shared checkpoint compilation, structural validation, size-reduction checks,
// cache reuse key verification and deterministic quote materialization.
// A cached result is valid only for the same source, surface and budget.

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { stripPinnedSourceRules } from './core/text-structure.js';
import { deduplicateNotes } from './memory-policy.js';
import { approxTokens } from './meter.js';
import { canonicalMessageBytes } from './summary-budget.js';
import {
  detectCheckpointFormat,
  materializeUserMessageSection,
  summaryProse,
  validateCheckpointCoverage,
  validateSummaryStructure,
  validateUserMessageSection,
} from './validate.js';

export const CHECKPOINT_TEMPLATE_VERSION = 3;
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
  rawText, language = 'en', format = 'v2', shadowedSeqs = [], preserved = [],
  memorySelection = null, buildBlocks, estimateTokens,
  shadowedTokenCount, shadowedCanonicalBytes, localCheckpointBudgetTokens = null,
  surfaceNodes = null, replaceGeneration = 0,
}) {
  rawText = stripPinnedSourceRules(rawText);
  const structure = validateSummaryStructure(rawText, { language, format });
  if (!structure.ok) return structure;
  const excerpts = memorySelection?.excerpts ?? [];
  const compiledRawText = materializeUserMessageSection(deduplicateNotes(rawText, preserved), preserved, language, { format: structure.format, excerpts });
  const summary = [{ type: 'text', text: compiledRawText }];
  const compiled = validateSummaryStructure(compiledRawText, { language, format: structure.format });
  if (!compiled.ok) return compiled;
  const listed = validateUserMessageSection(compiled.userSectionBody, preserved, { userSectionNumber: compiled.userSectionNumber, excerpts });
  if (!listed.ok) return listed;

  let reinjectInfo = null;
  const blocks = buildBlocks(summary, compiledRawText, { suppressTelemetry: true, onReinjectMeasured: (info) => { reinjectInfo = info; } });
  const coverage = validateCheckpointCoverage(blocks, preserved, { expected: preserved });
  if (!coverage.ok) return coverage;

  const sizeVerdict = checkCheckpointSizeReduction({ blocks, rawText: compiledRawText, shadowedTokenCount, shadowedCanonicalBytes, estimateTokens, localCheckpointBudgetTokens });
  if (!sizeVerdict.ok) return { ...sizeVerdict, rawText: compiledRawText, summary };

  const sourceIdentityHash = computeSourceIdentityHash({ shadowedSeqs, preserved, memorySelection });
  const validatedEntry = {
    ...buildValidatedReuseKey({ rawText: compiledRawText, surfaceNodes, replaceGeneration, format: compiled.format, sourceIdentityHash, localCheckpointBudgetTokens }),
    blocks, reinjectInfo,
  };
  return {
    ok: true, listed, format: compiled.format, userSectionNumber: compiled.userSectionNumber,
    rawText: compiledRawText, summary, blocks, reinjectInfo, sourceIdentityHash, validated: validatedEntry,
  };
}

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
