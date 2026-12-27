// Plans describe intent without writing to the session or executing services.
// Sequence numbers identify endpoints in visible order, including replacements.
// Only the applying host may authorize a summary-only Tier 2 replacement.

import { HOST_TIERS, assertHostCapabilities } from './types.js';

/** @import { CompactionPlan, HostCapabilities, UniversalSnapshot } from './types.js' */
/** @typedef {HostCapabilities & {allowSummaryReplacement?:boolean}} PlanCapabilities */

export const buildArchiveOperation = () => /** @type {const} */ ('archive');
export const buildReplaceRangeOperation = () => /** @type {const} */ ('replace-range');
export const buildAttachQuotesOperation = () => /** @type {const} */ ('attach-quotes');
export const buildKeepOperation = () => /** @type {const} */ ('keep');

const operations = new Set([buildArchiveOperation(), buildReplaceRangeOperation(), buildAttachQuotesOperation(), buildKeepOperation()]);

/** @param {CompactionPlan} plan @param {PlanCapabilities} [capabilities] */
export function validateCompactionPlan(plan, capabilities) {
  if (!plan || typeof plan.snapshotVersion !== 'string' || !plan.snapshotVersion.trim() ||
      !HOST_TIERS.includes(plan.tier) || !Array.isArray(plan.operations) ||
      plan.operations.some(operation => !operations.has(operation)) ||
      (plan.rawMeta !== undefined && (!plan.rawMeta || typeof plan.rawMeta !== 'object' || Array.isArray(plan.rawMeta)))) {
    throw new TypeError('Invalid compaction plan');
  }
  if (capabilities) assertHostCapabilities(capabilities);
  // Without explicit host permission, Tier 2 supports archive, quotes and keep only.
  const canReplace = plan.tier === 1 || (plan.tier === 2 &&
    capabilities?.allowSummaryReplacement === true && plan.rawMeta?.replacementScope === 'summary');
  if ((capabilities && capabilities.tier !== plan.tier) ||
      (plan.operations.includes('replace-range') && !canReplace)) {
    throw Object.assign(new Error('Host cannot apply this compaction plan'), { code: 'CAPABILITY_NOT_SUPPORTED' });
  }
  const range = plan.selectedRange;
  if (range != null && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end))) {
    throw new TypeError('Invalid selected range');
  }
  return true;
}

/** @param {CompactionPlan} input @param {PlanCapabilities} [capabilities] @returns {CompactionPlan} */
export function buildCompactionPlan(input, capabilities) {
  validateCompactionPlan(input, capabilities);
  return structuredClone(input);
}

/**
 * Check immediately before application. A stale version invalidates every operation.
 * @param {CompactionPlan} plan @param {UniversalSnapshot} snapshot @param {PlanCapabilities} [capabilities]
 */
export function assertPlanMatchesSnapshot(plan, snapshot, capabilities) {
  if (plan.snapshotVersion !== snapshot.snapshotVersion) {
    throw Object.assign(new Error('Compaction snapshot has changed'), { code: 'SNAPSHOT_VERSION_MISMATCH' });
  }
  validateCompactionPlan(plan, capabilities);
  if (!plan.selectedRange) return;
  const { start, end } = plan.selectedRange;
  const first = snapshot.visible.findIndex(message => message.seq === start);
  const last = snapshot.visible.findIndex(message => message.seq === end);
  if (first < 0 || last < first) throw new RangeError('Selected range is outside the snapshot');
}
