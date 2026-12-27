// Resolve tool targets without loading results or following region dependencies.
// Explicit parents take priority over nearby calls. Only the locator fields
// reach archive stubs, with the same truncation for both input formats.

import { createSnapshotReader } from './core/types.js';

export const OBSERVATION_MASK_MARKER = '[Output masked; archived at ';
export const PERSISTED_OUTPUT_MARKER = '[Large tool output persisted; archived at ';
export const MICROCOMPACT_SUPERSEDED_MARKER = '[Earlier read of ';
export const MICROCOMPACT_COMMAND_SUPERSEDED_MARKER = '[Earlier read-only command ';

/** Check whether `text` already contains an archive-backed masked/persisted/superseded stub. */
export function isArchivedToolStubText(text) {
  if (typeof text !== 'string') return false;
  return (
    text.includes(OBSERVATION_MASK_MARKER) ||
    text.includes(PERSISTED_OUTPUT_MARKER) ||
    (text.includes(MICROCOMPACT_SUPERSEDED_MARKER) && text.includes('history_read(')) ||
    (text.includes(MICROCOMPACT_COMMAND_SUPERSEDED_MARKER) && text.includes('history_read('))
  );
}

export const LOCATOR_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target_file',
  'targetFile',
  'TargetFile',
  'AbsolutePath',
  'absolute_path',
  'file',
  'filename',
  'DirectoryPath',
  'directory',
  'pattern',
  'Pattern',
  'query',
  'command',
  'CommandLine',
  'url',
];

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

function findMessageCall(message, callId) {
  if (!message || message.kind === 'foreign-fold') return;
  return getCallBlock(message.blocks, callId) ?? getCallBlock(message.rawBlocks, callId);
}

function findSnapshotCall(snapshot, seq, result) {
  const read = createSnapshotReader(snapshot, 'locator');
  const row = result ?? read(seq);
  const block = row?.blocks?.find(item => item.type === 'tool-result');
  const meta = row?.rawMeta ?? row?.source?.rawMeta;
  const callId = block?.callId ?? block?.id ?? meta?.callId ?? meta?.toolCallId ??
    meta?.source?.callId ?? row?.source?.rawMeta?.callId;
  const parents = meta?.sourceEventSeqs;
  if (Array.isArray(parents)) {
    for (let index = parents.length - 1; index >= 0; index--) {
      const call = findMessageCall(read(parents[index]), callId);
      if (call) return call;
    }
  }
  if (callId && Number.isSafeInteger(seq)) {
    const end = snapshot.visible.findIndex(message => message.seq === seq);
    for (let index = (end < 0 ? snapshot.visible.length : end) - 1; index >= 0; index--) {
      const call = findMessageCall(snapshot.visible[index], callId);
      if (call) return call;
    }
    if (snapshot.history) {
      for (let previous = seq - 1; previous >= Math.max(0, seq - 32); previous--) {
        const call = findMessageCall(read(previous), callId);
        if (call) return call;
      }
    }
  }
  const fallback = meta?.toolCall ?? meta;
  return {
    name: block?.name ?? block?.toolName ?? fallback?.toolName ?? fallback?.name,
    args: block?.args ?? block?.arguments ?? block?.input ?? fallback?.toolArguments ??
      fallback?.args ?? fallback?.arguments ?? fallback?.input,
  };
}

/** Resolve the nearest matching call without parsing the result payload. */
export function findToolLocator(session, seq, toolResultEvent) {
  const call = Array.isArray(session?.visible) ? findSnapshotCall(session, seq, toolResultEvent)
    : findLiveCall(session, seq, toolResultEvent);
  const toolName = call?.toolName ?? call?.name ?? '';
  let args = call?.args ?? call?.arguments ?? call?.input;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = undefined;
    }
  }
  let target = '';
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    for (const key of LOCATOR_KEYS) {
      const value = args[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        target = value.trim().slice(0, 120);
        break;
      }
    }
  }
  return { toolName, target };
}

/** Public wrapper returning `{ toolName, target }` for a tool result node. */
export function extractToolLocator(session, seq, toolResultEvent) {
  return findToolLocator(session, seq, toolResultEvent);
}
