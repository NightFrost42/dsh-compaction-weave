import { Buffer } from 'node:buffer';
import { escapeXmlAttribute, isReferenceContextKind } from './source-provenance.js';
import { extractSystemReminderMeta, isReferencePrefixOnly, isSystemReminderOnly, matchesReferencePrefixBlock, replaceSystemReminders } from './instruction-source.js';
import { createDshReadSnapshot, projectDshSourceMessage } from './dsh-snapshot.js';
import { selectRepeatedRuntimeContexts } from './runtime-context.js';
import { createReferenceInput, createDirectoryEpoch as directoryEpoch } from './core/reference-input.js';
import { extractToolLocator, isArchivedToolStubText } from './tool-locator.js';
import { stripPinnedSourceRules } from './core/text-structure.js';
import {
  buildToolPreview,
  codePointLength,
  computeProseDensity,
  extractSalientProse,
  projectMessageToEntryText,
  sliceCodePointsEnd,
  sliceCodePointsStart,
} from './tool-preview.js';
import { summaryProse } from './validate.js';

export { REPEATED_READ_MIN_CHARS, toolWorkingDirectory, isProjectedSummaryMessage, sanitizeReferenceBody,
  isReasoningBlock, isProtectedReasoningBlock, resolveSummaryProjectionOptions, stripUnsignedReasoningBlocks
} from './core/reference-input.js';

const services = {
  extractSystemReminderMeta, isReferencePrefixOnly, isSystemReminderOnly, matchesReferencePrefixBlock,
  replaceSystemReminders, escapeXmlAttribute, isReferenceContextKind, isArchivedToolStubText, stripPinnedSourceRules,
  buildToolPreview, codePointLength, computeProseDensity, extractSalientProse, projectMessageToEntryText,
  sliceCodePointsEnd, sliceCodePointsStart, summaryProse,
  selectRepeatedContexts: selectRepeatedRuntimeContexts, extractToolLocator, byteLength: Buffer.byteLength,
};
const reference = createReferenceInput(services);

// Live calls use the original bounded locator lookup and filtered state reader.
// Neither helper needs to derive unrelated tool results.
function referenceFor(input) {
  if (Array.isArray(input?.visible)) return reference;
  return createReferenceInput({
    ...services,
    selectRepeatedContexts: (_, seqs) => selectRepeatedRuntimeContexts(input, seqs),
    extractToolLocator: (_, seq) => extractToolLocator(input, seq, input.eventAt(seq)),
  });
}

export function createDirectoryEpoch(session) {
  return directoryEpoch(createDshReadSnapshot(session));
}

export function deduplicateRepeatedFileReads(session, seqs, options = {}) {
  return reference.deduplicateRepeatedFileReads(createDshReadSnapshot(session), seqs, options);
}

export function projectSummaryMessage(session, event, message, options = undefined) {
  if (!event || message === null) return message;
  if (Array.isArray(session?.visible)) return reference.projectSummaryMessage(session, event, message, options);
  if (!message) return message;
  const row = projectDshSourceMessage(session, event, message);
  return referenceFor(session).projectSummaryMessage(createDshReadSnapshot(session), row, message, options);
}

export function projectSummaryMessages(session, seqs, options = {}) {
  if (!Array.isArray(session?.visible) && (typeof session?.eventAt !== 'function' ||
      typeof session?.deriveEventMessage !== 'function')) return [];
  return referenceFor(session).projectSummaryMessages(createDshReadSnapshot(session), seqs, options);
}

export function buildSummaryMessages(session, seqs, options) {
  return referenceFor(session).buildSummarizationInput(createDshReadSnapshot(session), seqs, options, session?.surface?.nodes);
}
