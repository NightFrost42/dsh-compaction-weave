import { DEFAULT_CONFIG } from './config.js';
import { createCollapseView } from './dsh-snapshot.js';
import { withReferencePolicy } from './reference-policy.js';
import { isReferencePrefixOnly, isSystemReminderOnly } from './instruction-source.js';
import { computeProseDensity } from './tool-preview.js';
import * as core from './core/context-collapse.js';

export {
  DEFAULT_CONTEXT_COLLAPSE_ENABLED, DEFAULT_CONTEXT_COLLAPSE_MIN_TOKENS, DEFAULT_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS,
  DEFAULT_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS, DEFAULT_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS,
  DEFAULT_CONTEXT_COLLAPSE_MIN_SPAN_NODES, DEFAULT_CONTEXT_COLLAPSE_MIN_SPAN_TOKENS,
} from './core/context-collapse.js';

const services = {
  computeProseDensity,
  isReference: row => isReferencePrefixOnly(row) || isSystemReminderOnly(row),
};

export function inspectContextCollapseSpan(input, surfaceNodes, policy, options = {}) {
  const inspect = () => {
    const { snapshot, readVisible } = policy?.contextCollapseEnabled === true ? createCollapseView(input, {
      surfaceNodes: Array.isArray(surfaceNodes) ? surfaceNodes : surfaceNodes?.nodes,
      capabilities: options?.capabilities,
    }) : { snapshot: null };
    return core.inspectContextCollapseSpan(snapshot, surfaceNodes, policy, options, { ...services, readVisible });
  };
  const extraReferenceSourceKinds = options?.extraReferenceSourceKinds ?? policy?.extraReferenceSourceKinds;
  const extraReferencePrefixes = options?.extraReferencePrefixes ?? policy?.extraReferencePrefixes;
  return extraReferenceSourceKinds === undefined && extraReferencePrefixes === undefined ? inspect()
    : withReferencePolicy({ extraReferenceSourceKinds, extraReferencePrefixes }, inspect);
}

export function selectContextCollapseSpan(input, surfaceNodes, policy, options) {
  return inspectContextCollapseSpan(input, surfaceNodes, policy, options).plan;
}

export function shouldSkipFullIdleSummaryAfterCollapse(results) {
  return core.shouldSkipFullIdleSummaryAfterCollapse(results, DEFAULT_CONFIG);
}
