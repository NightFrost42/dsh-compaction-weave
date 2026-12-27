// Resolve tool targets without loading results or following region dependencies.
// Explicit parents take priority over nearby calls. Only the locator fields
// reach archive stubs, with the same truncation for both input formats.

import { findSnapshotCall, formatToolLocator } from './core/persisted-output.js';

export {
  OBSERVATION_MASK_MARKER, PERSISTED_OUTPUT_MARKER, MICROCOMPACT_SUPERSEDED_MARKER,
  MICROCOMPACT_COMMAND_SUPERSEDED_MARKER, isArchivedToolStubText, LOCATOR_KEYS,
} from './core/persisted-output.js';

function getCallBlock(blocks, callId) {
  if (!Array.isArray(blocks)) return;
  return blocks.find(block => block?.type === 'tool-call' &&
    (!callId || block.callId === callId || block.id === callId));
}

function findLiveCall(session, seq, event) {
  const message = event?.data?.message;
  const callId = message?.toolCallId ?? message?.source?.callId;
  const parents = event?.sourceEventSeqs;
  if (Array.isArray(parents) && typeof session?.eventAt === 'function') {
    for (let index = parents.length - 1; index >= 0; index--) {
      const parent = session.eventAt(parents[index]);
      if (parent?.type === 'tool/call') return { name: parent.data?.name, args: parent.data?.arguments };
    }
  }
  if (callId && typeof session?.eventAt === 'function') {
    for (let previous = seq - 1; previous >= Math.max(0, seq - 32); previous--) {
      const candidate = session.eventAt(previous);
      if (candidate?.type === 'tool/call' && candidate.data?.callId === callId) {
        return { name: candidate.data.name, args: candidate.data.arguments };
      }
      if (candidate?.type !== 'assistant/message') continue;
      const call = getCallBlock(candidate.data?.message?.content, callId);
      if (call) return call;
    }
  }
  if (typeof event?.data?.name === 'string') return { name: event.data.name, args: event.data.arguments };
  if (typeof message?.toolName === 'string') {
    return { name: message.toolName, args: message.toolArguments ?? message.arguments };
  }
}

/** Resolve the nearest matching call without parsing the result payload. */
export function findToolLocator(session, seq, toolResultEvent) {
  const call = Array.isArray(session?.visible) ? findSnapshotCall(session, seq, toolResultEvent)
    : findLiveCall(session, seq, toolResultEvent);
  return formatToolLocator(call);
}

/** Public wrapper returning `{ toolName, target }` for a tool result node. */
export function extractToolLocator(session, seq, toolResultEvent) {
  return findToolLocator(session, seq, toolResultEvent);
}
