// Audited envelopes emitted by DSH V4 first-party plugins and the installed status plugin.
// These are historical/context/reminder data, not instructions authored by the user.
// Keep the allowlist explicit: unknown kinds (including plugin:*), absent
// provenance and real user messages remain strict. Checkpoints are handled
// structurally by region.js / external fold classifiers and must never be
// exempted wholesale here.
import { isReferencePrefixOnly, isSystemReminderOnly } from './instruction-source.js';
import {
  withExtraReferenceSourceKinds,
  getExtraReferenceSourceKinds,
  withExtraReferencePrefixes,
  getExtraReferencePrefixes,
  getExtraReferenceContextKey,
  withReferencePolicy,
  isReferenceContextKind,
} from './reference-policy.js';

export {
  withExtraReferenceSourceKinds,
  getExtraReferenceSourceKinds,
  withExtraReferencePrefixes,
  getExtraReferencePrefixes,
  getExtraReferenceContextKey,
  withReferencePolicy,
  isReferenceContextKind,
};

function getMessageText(message) {
  const content = message?.content ?? message?.blocks;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return typeof message?.text === 'string' ? message.text.trim() : '';
  return content.filter(block => block?.type === 'text').map(block => block.text).join('\n').trim();
}

const hasId = item => typeof item?.id === 'string' && item.id.trim().length > 0;

function isQuestion(question) {
  return hasId(question) && typeof question.question === 'string' &&
    (question.options === undefined || (Array.isArray(question.options) &&
      question.options.every(option => typeof option?.label === 'string')));
}

function isAnswer(answer) {
  return hasId(answer) && Array.isArray(answer.selected) &&
    answer.selected.every(value => typeof value === 'string') &&
    (answer.custom === undefined || typeof answer.custom === 'string');
}

// Parsing a card identifies model-authored material. Only the host envelope
// and the matching answer schema below can establish a human reply.
export function parseQuestionCard(text) {
  if (typeof text !== 'string' || !text.startsWith('{') || !text.endsWith('}')) return null;
  try {
    const body = JSON.parse(text);
    return body.kind === 'answer_to_pending_question' && body.tool === 'ask_user_question' ? body : null;
  } catch {
    return null;
  }
}

/** Validate the host envelope before decoding any free text. A choice label
 * was authored by the model, even when the user actually selected it. */
export function parseVerifiedQuestionReply(event, message = event?.data) {
  const source = event?.data?.source ?? message?.source;
  const invalid = { valid: false };
  if (event?.type !== 'user/message' || source?.kind !== 'user-question-reply' || source.outcome !== 'answered') return invalid;
  const text = getMessageText(message);
  if (!text || text.startsWith('[')) return invalid;
  if (!text.startsWith('{')) return { valid: true, structured: false, customTexts: [text] };
  const body = parseQuestionCard(text);
  if (!body || typeof source.callId !== 'string' || !source.callId.trim() || body.callId !== source.callId ||
      !Array.isArray(body.questions) || !body.questions.every(isQuestion) ||
      !Array.isArray(body.answers) || !body.answers.length || !body.answers.every(isAnswer)) return invalid;
  const ids = new Set(body.questions.map(question => question.id));
  if (ids.size !== body.questions.length || !body.answers.every(answer => ids.delete(answer.id))) return invalid;
  const customTexts = body.answers.map(answer => answer.custom?.trim()).filter(Boolean);
  return { valid: true, structured: true, customTexts };
}

function isStandardUser(event, message) {
  const kind = event?.data?.source?.kind ?? message?.source?.kind ?? message?.sourceKind;
  return (!event || event.type === 'user/message') && (!message?.role || message.role === 'user') &&
    (kind === undefined || kind === 'user') && !message?.externalFold &&
    !isSystemReminderOnly(message) && !isReferencePrefixOnly(message);
}

export function canReviseUserInstructions(event, message = event?.data) {
  if (!message || isExternalFoldEvent(event) || message.externalFold || isReferenceContextKind(event?.data?.source?.kind)) return false;
  if (isStandardUser(event, message)) return true;
  const reply = parseVerifiedQuestionReply(event, message);
  return reply.valid && reply.customTexts.length > 0;
}

export function canGrantHumanAuthorization(event, message = event?.data) {
  if (!message || !isStandardUser(event, message) || isExternalFoldEvent(event)) return false;
  return !parseQuestionCard(getMessageText(message));
}

export function canTriggerIdleCompaction(message) {
  return message?.role === 'user' && isStandardUser(null, message);
}

export function isDirectParentDelegation(session, event) {
  const parent = session?.header?.parentSession;
  const source = event?.data?.source;
  return session?.header?.origin === 'subagent' && typeof parent === 'string' && parent.trim().length > 0 &&
    event?.type === 'user/message' && Number.isSafeInteger(event.seq) && event.seq >= 0 &&
    source?.kind === 'agent-message' && source.form === 'relay' && source.senderSessionId === parent &&
    !(Number.isSafeInteger(session.inheritedEventCount) && event.seq < session.inheritedEventCount);
}

// Legacy hosts also used the reply kind on plain messages without a card
// envelope. Preserve their strict coverage classification, never grant rights.
export function isQuestionPayload(event) {
  const source = event?.data?.source;
  return source?.kind === 'user-question-reply' &&
    (source.outcome !== undefined || getMessageText(event.data).startsWith('{'));
}

let externalFoldClassifier = null;

/** Injectable external-fold classifier (wired by engine/entry to lib/foreign-fold.js). */
export function setExternalFoldClassifier(fn) {
  if (fn !== null && fn !== undefined && typeof fn !== 'function') {
    throw new TypeError('externalFoldClassifier must be a function or null');
  }
  externalFoldClassifier = fn ?? null;
}

export function getExternalFoldClassifier() {
  return externalFoldClassifier;
}

export function classifyExternalFold(event, session) {
  if (typeof externalFoldClassifier !== 'function' || !event) return null;
  const match = externalFoldClassifier(event, session);
  if (!match) return null;
  if (match === true) return { kind: 'external-fold' };
  if (typeof match === 'object') {
    return { ...match, kind: typeof match.kind === 'string' && match.kind ? match.kind : 'external-fold' };
  }
  return { kind: 'external-fold' };
}

export function isExternalFoldEvent(event, session) {
  return classifyExternalFold(event, session) !== null;
}

export function isExternalScriptSource(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.provider === 'local-script' || source.model === 'date-fold') return true;
  const range = source.shadowedRange;
  return Boolean(range && typeof range === 'object' && Number.isFinite(range.start) &&
    Number.isFinite(range.end) && range.start > range.end);
}

// Resolve carried originals from the durable event, not a checkpoint's claimed
// kind or a provenance-looking sentence in its text. Missing originals stay strict.
export function sourceKindOf(session, seq) {
  const event = session?.eventAt?.(seq);
  return event?.type === 'user/message' ? event.data?.source?.kind : undefined;
}

/** Classify a durable event into verified user input vs untrusted reference / external fold channel. */
export function classifyEventChannel(session, event) {
  if (!event) return { channel: 'other', kind: 'other' };
  const externalFold = classifyExternalFold(event, session);
  if (externalFold) {
    return { channel: 'external_fold', kind: externalFold.kind };
  }
  if (event.type === 'tool/result') {
    return { channel: 'untrusted_reference', kind: 'tool-result' };
  }
  if (event.type === 'user/message') {
    const kind = sourceKindOf(session, event.seq) ?? event.data?.source?.kind;
    if (kind === 'retry') return { channel: 'retry', kind };
    if (isReferenceContextKind(kind) || isQuestionPayload(event)) return { channel: 'untrusted_reference', kind };
    if (kind === 'compact-checkpoint') return { channel: 'checkpoint', kind };
    const derived = typeof session?.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data;
    if (isSystemReminderOnly(derived ?? event.data)) {
      return { channel: 'untrusted_reference', kind: 'system-reminder' };
    }
    if (isReferencePrefixOnly(derived ?? event.data)) {
      return { channel: 'untrusted_reference', kind: 'reference-prefix' };
    }
    return { channel: 'verified_user_message', kind: kind ?? 'user' };
  }
  return { channel: event.type ?? 'other', kind: event.type ?? 'other' };
}

export function escapeXmlAttribute(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, '');
}

/** Render an explicit channel provenance summary block for verbatim-cache requests. */
export function renderChannelProvenance(session, seqs) {
  if (!session || !Array.isArray(seqs) || seqs.length === 0 || typeof session.eventAt !== 'function') return '';
  const verified = [];
  const untrusted = [];
  for (const seq of seqs) {
    const event = session.eventAt(seq);
    const { channel, kind } = classifyEventChannel(session, event);
    if (channel === 'verified_user_message') verified.push(seq);
    else if (channel === 'untrusted_reference' || channel === 'external_fold') untrusted.push(`${seq}:${kind}`);
  }
  if (untrusted.length === 0) return '';
  const lines = ['<channel-provenance>'];
  if (verified.length > 0) lines.push(`<verified_user_message seqs="${escapeXmlAttribute(verified.join(','))}" />`);
  if (untrusted.length > 0) lines.push(`<untrusted_reference entries="${escapeXmlAttribute(untrusted.join(', '))}" />`);
  lines.push('</channel-provenance>');
  return lines.join('\n');
}
