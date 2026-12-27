// Fixed-density estimates use the projected blocks and preserve visible order.
// Image accounting reads attachment metadata only. Offloaded entries still
// consume an index so callers can locate an image in the original message.

import { createSnapshotReader } from './types.js';

/** @import { UniversalMessage, UniversalSnapshot } from './types.js' */
/** @typedef {Pick<UniversalMessage,'seq'|'role'|'blocks'|'rawMeta'>} ImageRow */

const CHARS_PER_TOKEN = 4;
const BLOCK_OVERHEAD = 4;
const ROLE_OVERHEAD = 4;

/** @param {Record<string,unknown>} block */
function estimateStructuralBlock(block) {
  if (block.type === 'image') {
    const { offloaded: _offloaded, ...reference } = block;
    return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(reference).length / CHARS_PER_TOKEN);
  }
  return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN);
}

/** @param {unknown} blocks */
function estimateContent(blocks) {
  if (!Array.isArray(blocks)) {
    const str = typeof blocks === 'string' ? blocks : '';
    return str.length === 0 ? 0 : Math.ceil(str.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
  }
  let tokens = 0;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    switch (block.type) {
      case 'text':
      case 'reasoning':
        tokens += Math.ceil(String(block.text ?? '').length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
        break;
      case 'tool-call': {
        const name = typeof block.name === 'string'
          ? block.name
          : (typeof block.toolName === 'string' ? block.toolName : '');
        const args = typeof block.arguments === 'string'
          ? block.arguments
          : (block.args !== undefined ? JSON.stringify(block.args) : '');
        tokens +=
          Math.ceil(name.length / CHARS_PER_TOKEN) +
          Math.ceil(args.length / CHARS_PER_TOKEN) +
          BLOCK_OVERHEAD;
        break;
      }
      default:
        tokens += estimateStructuralBlock(block);
    }
  }
  return tokens;
}

// System text is trimmed and joined before rounding, with no charge for an empty head.
/** @param {unknown} content */
function estimateSystemContent(content) {
  if (!Array.isArray(content) || content.length === 0) return 0;
  let characters = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const text = block.type === 'text' ? String(block.text ?? '').trim() : JSON.stringify(block);
    if (text.length === 0) continue;
    if (characters > 0) characters += 2;
    characters += text.length;
  }
  return characters === 0 ? 0 : Math.ceil(characters / CHARS_PER_TOKEN) + ROLE_OVERHEAD;
}

/** @param {string} role @param {unknown} content */
export function estimateMessageContentTokens(role, content) {
  return role === 'system' ? estimateSystemContent(content) : estimateContent(content) + ROLE_OVERHEAD;
}

/** @param {UniversalMessage} message */
export function estimateUniversalMessageTokens(message) {
  const meta = message.rawMeta;
  if (meta?.missingEvent || meta?.missingProjection) return 0;
  const role = typeof meta?.projectedRole === 'string' ? meta.projectedRole : message.role;
  const first = message.blocks[0];
  const content = meta?.stringContent && first?.type === 'text' ? first.text : message.blocks;
  return estimateMessageContentTokens(role, content);
}

/** @param {UniversalSnapshot} snapshot @param {readonly number[]} [seqs] */
function* selectMessages(snapshot, seqs) {
  if (!seqs) return yield* snapshot.visible;
  const read = createSnapshotReader(snapshot);
  for (const seq of seqs) {
    const message = read(seq);
    if (message) yield message;
  }
}

/** @param {UniversalSnapshot} snapshot @param {readonly number[]} [seqs] */
export function measureUniversalSnapshot(snapshot, seqs) {
  const nodes = [];
  let totalTokens = 0;
  for (const message of selectMessages(snapshot, seqs)) {
    const tokens = estimateUniversalMessageTokens(message);
    nodes.push({ seq: message.seq, tokens });
    totalTokens += tokens;
  }
  return { nodes, totalTokens };
}

const IMAGE_OVERSIZED_EDGE_PX = 2000;

/** @param {unknown} value */
function getPositiveSize(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** @param {Iterable<ImageRow>} rows */
export function scanInputImages(rows) {
  const entries = [];
  let visibleImageBytes = 0;
  let oversizedEdgeImageCount = 0;
  for (const { seq, role, blocks, rawMeta } of rows) {
    if (rawMeta?.missingProjection || (role !== 'user' && role !== 'tool')) continue;
    const eventType = typeof rawMeta?.eventType === 'string' ? rawMeta.eventType : role;
    let index = 0;
    for (const block of blocks) {
      if (block?.type !== 'image') continue;
      const imageIndex = index++;
      if ('offloaded' in block && block.offloaded === true) continue;
      const attachment = /** @type {Record<string,unknown> | undefined} */ ('attachment' in block ? block.attachment : undefined);
      const bytes = getPositiveSize(attachment?.bytes);
      const width = getPositiveSize(attachment?.width);
      const height = getPositiveSize(attachment?.height);
      const oversizedEdge = Math.max(width, height) > IMAGE_OVERSIZED_EDGE_PX;
      visibleImageBytes += bytes;
      if (oversizedEdge) oversizedEdgeImageCount++;
      entries.push({ seq, eventType, imageIndex, bytes, width, height, oversizedEdge, block });
    }
  }
  return { visibleImageBytes, visibleImageCount: entries.length, oversizedEdgeImageCount, entries };
}

/** @param {UniversalSnapshot} snapshot @param {readonly number[]} [seqs] */
export function scanVisibleImagesFromSnapshot(snapshot, seqs) {
  return scanInputImages(selectMessages(snapshot, seqs));
}

// CJK-weighted relative estimate for comparing summary projections.
/** @param {string} text */
export function approxTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk + other / 4);
}
