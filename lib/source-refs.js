// Persist exact source coordinates, independently of future sentence splitting.
// Legacy projections are accepted only when every non-whitespace character can
// be traced, in order, to the immutable original user event.
import {createHash} from 'node:crypto';
import {sourceEvidenceSentences} from './core/text-structure.js';
const digest = value => createHash('sha256').update(value).digest('hex');
export const originalTextSha256 = texts => digest(JSON.stringify(texts));
const blocksOf = message => message.blocks?.length ? message.blocks : [{type:'text',text:message.text??''}];
const unavailable = (reason = 'source_part_mismatch') =>
  Object.assign(new Error('Memory source fragments are unavailable.'), {
    code: 'MEMORY_SOURCE_UNAVAILABLE',
    memorySourceReason: reason,
  });
const LIST_MARKER_GAP_RE = /^(\s*)((?:\d+[.)]|\(\d+\)[^\S\r\n]+|[-*•+][^\S\r\n]+))$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const MAX_REANCHOR_EXTRA_BLOCKS = 32;
const MAX_REANCHOR_STEPS = 4096;
const MAX_REANCHOR_HASH_BYTES = 2 * 1024 * 1024;
const layouts=new WeakMap();

export function getSourceLayout(message) {
  return layouts.has(message) ? structuredClone(layouts.get(message)) : null;
}

// Re-anchor a v2 layout when non-empty placeholder blocks are inserted in-place
// into an original message. Validates originSha256 format, bounds both search
// steps and cumulative hashed bytes, counts ALL valid mappings (including
// unshifted ones), verifies the full candidate original block sequence against
// originSha256, and accepts ONLY a unique shifted monotonic match.
function reanchorLayout(originals, layout) {
  if (typeof layout.originSha256 !== 'string' || !SHA256_HEX_RE.test(layout.originSha256)) return null;
  const partsByBlock = new Map();
  for (const block of layout.blocks) {
    if (!Array.isArray(block.parts)) return null;
    for (const part of block.parts) {
      if (typeof part.space === 'string') {
        if (!/^\s*$/.test(part.space)) return null;
        continue;
      }
      const { block: index, start, end, sha256 } = part;
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end <= start ||
        typeof sha256 !== 'string' ||
        !SHA256_HEX_RE.test(sha256)
      ) {
        return null;
      }
      let list = partsByBlock.get(index);
      if (!list) {
        list = [];
        partsByBlock.set(index, list);
      }
      list.push({ start, end, sha256 });
    }
  }
  const refBlocks = [...partsByBlock.keys()].sort((a, b) => a - b);
  if (!refBlocks.length) return null;
  const maxRef = refBlocks.at(-1);
  if (originals.length <= maxRef) return null;
  if (originals.length - refBlocks.length > MAX_REANCHOR_EXTRA_BLOCKS) return null;

  let steps = 0;
  let hashedBytes = 0;
  let aborted = false;
  const boundedDigest = (value) => {
    steps += 1;
    hashedBytes += Buffer.byteLength(value, 'utf8');
    if (steps > MAX_REANCHOR_STEPS || hashedBytes > MAX_REANCHOR_HASH_BYTES) {
      aborted = true;
      return null;
    }
    return digest(value);
  };

  const candidates = refBlocks.map((oldIdx) => {
    if (aborted) return [];
    const required = partsByBlock.get(oldIdx);
    const list = [];
    for (let j = oldIdx; j < originals.length; j += 1) {
      if (aborted) return [];
      const text = originals[j];
      if (typeof text !== 'string') continue;
      steps += 1;
      if (steps > MAX_REANCHOR_STEPS) { aborted = true; return []; }
      let ok = true;
      for (const p of required) {
        if (p.end > text.length) { ok = false; break; }
        const h = boundedDigest(text.slice(p.start, p.end));
        if (aborted || h !== p.sha256) { ok = false; break; }
      }
      if (ok) list.push(j);
    }
    return list;
  });
  if (aborted || candidates.some((list) => list.length === 0)) return null;

  // Verify the full candidate original block sequence (including any unreferenced
  // gap blocks in [0..maxRef]) against layout.originSha256 so [A]->[X,AB] and
  // [A,B]->[X,A,C] fail closed.
  const isContiguous = refBlocks.every((r, i) => r === i);
  const verifyFullOrigin = (chosen) => {
    if (isContiguous) {
      const payload = JSON.stringify(chosen.map((j) => originals[j]));
      return boundedDigest(payload) === layout.originSha256;
    }
    const targetLen = maxRef + 1;
    const pinned = new Map();
    refBlocks.forEach((oldIdx, i) => pinned.set(oldIdx, chosen[i]));
    const full = new Array(targetLen);
    let matched = 0;
    const fillGaps = (pos, prevIdx) => {
      if (aborted || matched >= 2) return;
      if (pos === targetLen) {
        const payload = JSON.stringify(full.map((j) => originals[j]));
        if (boundedDigest(payload) === layout.originSha256) matched += 1;
        return;
      }
      if (pinned.has(pos)) {
        const j = pinned.get(pos);
        if (j <= prevIdx) return;
        full[pos] = j;
        fillGaps(pos + 1, j);
        return;
      }
      const remaining = targetLen - pos - 1;
      for (let j = prevIdx + 1; j + remaining < originals.length; j += 1) {
        steps += 1;
        if (steps > MAX_REANCHOR_STEPS) { aborted = true; return; }
        full[pos] = j;
        fillGaps(pos + 1, j);
        if (aborted || matched >= 2) return;
      }
    };
    fillGaps(0, -1);
    return !aborted && matched === 1;
  };

  const solutions = [];
  const chosen = new Array(refBlocks.length);
  const dfs = (pos, prevIdx) => {
    if (aborted || solutions.length >= 2) return;
    if (pos === refBlocks.length) {
      if (verifyFullOrigin(chosen)) solutions.push([...chosen]);
      return;
    }
    const remaining = refBlocks.length - pos - 1;
    for (const j of candidates[pos]) {
      steps += 1;
      if (steps > MAX_REANCHOR_STEPS) {
        aborted = true;
        return;
      }
      if (j <= prevIdx) continue;
      if (j + remaining >= originals.length) break;
      chosen[pos] = j;
      dfs(pos + 1, j);
      if (aborted || solutions.length >= 2) return;
    }
  };
  dfs(0, -1);
  if (aborted || solutions.length !== 1) return null;
  if (!solutions[0].some((j, i) => j > refBlocks[i])) return null;
  const blockMap = new Map();
  refBlocks.forEach((oldIdx, i) => blockMap.set(oldIdx, solutions[0][i]));
  return {
    version: 2,
    originSha256: originalTextSha256(originals),
    blocks: layout.blocks.map((block) => ({
      sha256: block.sha256,
      parts: block.parts.map((part) => (typeof part.space === 'string' ? { ...part } : { ...part, block: blockMap.get(part.block) })),
    })),
  };
}

// Selection already knows which occurrence it removed. Keep that coordinate
// proof through partial projections instead of searching equal strings again.
export function projectSourceLayout(selected, parent, projection) {
  const parentBlocks=blocksOf(parent).map(b=>String(b.text??''));
  const base=layouts.get(parent)??{version:2,originSha256:originalTextSha256(parentBlocks),blocks:parentBlocks.map((text,block)=>({parts:text?[{block,start:0,end:text.length,sha256:digest(text)}]:[]}))};
  const texts=blocksOf(selected).map(b=>String(b.text??''));
  const blocks=projection.blocks.map((block,index)=>{
    const parts=[];
    for(const slice of block.parts) {
      if(typeof slice.space==='string'){parts.push({space:slice.space});continue;}
      let cursor=0;
      for(const part of base.blocks[slice.block].parts) {
        const length=typeof part.space==='string'?part.space.length:part.end-part.start;
        const start=Math.max(slice.start,cursor),end=Math.min(slice.end,cursor+length);
        if(end>start) {
          if(typeof part.space==='string')parts.push({space:part.space.slice(start-cursor,end-cursor)});
          else {
            const text=parentBlocks[slice.block].slice(start,end);
            parts.push({block:part.block,start:part.start+start-cursor,end:part.start+end-cursor,sha256:digest(text)});
          }
        }
        cursor+=length;
      }
    }
    return {sha256:digest(texts[index]),parts};
  });
  layouts.set(selected,{version:2,originSha256:base.originSha256,blocks});return selected;
}

// Resolve one current policy slice to its immutable original occurrence. A
// discontinuous projection cannot be represented by one sourcePart; reject it
// rather than guessing a matching substring with the same bytes.
export function sourcePartCoordinates(message, {blockIndex,start,end}) {
  const text=String(blocksOf(message)[blockIndex]?.text??'');
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||end>text.length)throw unavailable();
  const selected={blocks:[{type:'text',text:text.slice(start,end)}]};
  projectSourceLayout(selected,message,{blocks:[{parts:[{block:blockIndex,start,end}]}]});
  const parts=layouts.get(selected).blocks[0].parts;
  if(!parts.length||parts.some(part=>typeof part.space==='string'))throw unavailable();
  let last=parts[0];
  for(const part of parts.slice(1)) {
    if(part.block!==last.block||part.start!==last.end)throw unavailable();
    last=part;
  }
  return {block:parts[0].block,start:parts[0].start,end:last.end};
}

export function sourceLayout(selected, original) {
  const originals=blocksOf(original).map(b=>String(b.text??''));
  const known=layouts.get(selected);
  if(known) {
    const restored=restoreSourceLayout(original,known);
    if(JSON.stringify(blocksOf(restored))!==JSON.stringify(blocksOf(selected)))throw unavailable('source_part_mismatch');
    return structuredClone(layouts.get(restored)??known);
  }
  // A complete identical message has fixed block coordinates even when its
  // text repeats. Partial legacy projections have no such occurrence proof.
  const selectedTexts=blocksOf(selected).map(b=>String(b.text??''));
  if(JSON.stringify(selectedTexts)===JSON.stringify(originals))return {
    version:2,originSha256:originalTextSha256(originals),
    blocks:originals.map((text,block)=>({sha256:digest(text),parts:text?[{block,start:0,end:text.length,sha256:digest(text)}]:[]})),
  };
  let sourceBlock=0,sourceOffset=0;
  const locate = text => {
    let found;
    for(let index=sourceBlock;index<originals.length;index++){
      const start=originals[index].indexOf(text,index===sourceBlock?sourceOffset:0);
      if(start<0)continue;
      // Choosing the first equal string can turn a surviving historical quote
      // into a cancelled real instruction. Without exact persisted offsets,
      // refuse ambiguity rather than infer a trust boundary from equal bytes.
      if(found||originals[index].indexOf(text,start+1)>=0)throw unavailable();
      found={block:index,start,end:start+text.length,sha256:digest(text)};
    }
    if(!found)throw unavailable();
    sourceBlock=found.block;sourceOffset=found.end;return found;
  };
  const blocks=blocksOf(selected).map(block=>{
    const text=String(block.text??'');
    // Whole literal/code blocks remain whole whenever possible.
    const before=[sourceBlock,sourceOffset];
    try{return {sha256:digest(text),parts:text?[locate(text)]:[]};}
    catch{[sourceBlock,sourceOffset]=before;}
    const parts=[];let cursor=0;
    for(const piece of sourceEvidenceSentences(text)){
      const at=text.indexOf(piece,cursor);
      if(at<cursor)throw unavailable();
      const gap=text.slice(cursor,at);
      if(gap){
        if(/^\s*$/.test(gap)){
          parts.push({space:gap});
          parts.push(locate(piece));
        }else{
          const m=LIST_MARKER_GAP_RE.exec(gap);
          const atLineStart=cursor===0||text[cursor-1]==='\n'||/\n/.test(m?.[1]??'');
          const numNeedsSpace=!m||!/^\d+[.)]$/.test(m[2])||/^\s/.test(piece);
          if(!m||!atLineStart||!numNeedsSpace)throw unavailable('source_part_mismatch');
          const leadingSpace=m[1],marker=m[2];
          if(leadingSpace)parts.push({space:leadingSpace});
          const beforePiece=[sourceBlock,sourceOffset];
          try{
            parts.push(locate(marker+piece));
          }catch{
            [sourceBlock,sourceOffset]=beforePiece;
            const piecePart=locate(piece);
            const origText=originals[piecePart.block];
            const lineStart=origText.lastIndexOf('\n',piecePart.start-1)+1;
            const linePrefix=origText.slice(lineStart,piecePart.start);
            const indentLen=/^[^\S\r\n]*/.exec(linePrefix)?.[0].length??0;
            const markerStart=lineStart+indentLen,markerEnd=markerStart+marker.length;
            const monotonic=piecePart.block>beforePiece[0]||(piecePart.block===beforePiece[0]&&markerStart>=beforePiece[1]);
            if(!monotonic||markerEnd>piecePart.start||origText.slice(markerStart,markerEnd)!==marker)throw unavailable('source_part_mismatch');
            parts.push({block:piecePart.block,start:markerStart,end:markerEnd,sha256:digest(marker)});
            parts.push(piecePart);
          }
        }
      }else{
        parts.push(locate(piece));
      }
      cursor=at+piece.length;
    }
    const space=text.slice(cursor);
    if(space){if(!/^\s*$/.test(space))throw unavailable();parts.push({space});}
    return {sha256:digest(text),parts};
  });
  return {version:2,originSha256:originalTextSha256(originals),blocks};
}

export function restoreSourceLayout(original, layout) {
  const originals=blocksOf(original).map(b=>String(b.text??''));
  if(!layout||layout.version!==2||!Array.isArray(layout.blocks))throw unavailable('source_part_mismatch');
  if(typeof layout.originSha256!=='string'||!SHA256_HEX_RE.test(layout.originSha256))throw unavailable('sha_mismatch');
  let activeLayout=layout;
  if(layout.originSha256!==originalTextSha256(originals)) {
    const reanchored=reanchorLayout(originals,layout);
    if(!reanchored)throw unavailable('sha_mismatch');
    activeLayout=reanchored;
  }
  let lastBlock=0,lastEnd=0;
  const blocks=activeLayout.blocks.map(block=>{
    if(!Array.isArray(block.parts))throw unavailable();
    const text=block.parts.map(part=>{
      if(typeof part.space==='string'){
        if(!/^\s*$/.test(part.space))throw unavailable();
        return part.space;
      }
      const {block:index,start,end,sha256}=part;
      if(!Number.isSafeInteger(index)||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||index<lastBlock||start<0||end<=start||index===lastBlock&&start<lastEnd||typeof originals[index]!=='string'||end>originals[index].length)throw unavailable();
      const piece=originals[index].slice(start,end);
      if(digest(piece)!==sha256)throw unavailable('sha_mismatch');
      lastBlock=index;lastEnd=end;return piece;
    }).join('');
    if(digest(text)!==block.sha256)throw unavailable('sha_mismatch');
    return {type:'text',text};
  });
  if(!blocks.length)return null;
  const restored={...original,blocks,text:blocks.map(b=>b.text).join('\n')};
  layouts.set(restored,structuredClone(activeLayout));return restored;
}

export function copySourceLayout(original, selected) {
  if(layouts.has(original))layouts.set(selected,layouts.get(original));return selected;
}
