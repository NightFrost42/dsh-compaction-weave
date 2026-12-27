// A small exact latest work report complements generated notes. It is assistant
// evidence, never a user requirement or a claim of independent verification.
// Checkpoint references must verify against the full original before truncation.
import {createHash} from 'node:crypto';
import {instructionText} from './instruction-source.js';
import {hasProgressSignals} from './progress-state.js';
import { createMessageReader } from './dsh-snapshot.js';
import { getMessageTextBlocks } from './core/types.js';
const MAX_REPORT_BYTES=3072;
const hash=blocks=>createHash('sha256').update(JSON.stringify(blocks)).digest('hex');
const failure=()=>Object.assign(new Error('Latest work report source cannot be verified.'),{code:'WORK_REPORT_SOURCE_UNAVAILABLE'});
function readReport(message) {
  if (message?.role !== 'assistant' || message.kind !== 'message' || message.rawMeta?.invalidText) throw failure();
  if (message.rawMeta?.nonArrayContent) return null;
  const blocks = getMessageTextBlocks(message).map(({ text }) => ({ type: 'text', text }));
  return { seq: message.seq, blocks, text: blocks.map(block => block.text).join('\n'), sha256: hash(blocks) };
}

export function collectWorkReport(sessionOrSnapshot, seqs) {
  const readMessage = createMessageReader(sessionOrSnapshot, seqs, { purpose: 'report' });
  let latest = null;
  for (const seq of seqs) {
    const message = readMessage(seq);
    if (!message || message.kind === 'foreign-fold') continue;
    let report;
    if (message.kind === 'message' && message.role === 'assistant') {
      report = readReport(message);
      if (!report?.text || !hasProgressSignals(instructionText(report))) continue;
    } else {
      if (message.kind !== 'checkpoint') continue;
      const ref = message.rawMeta?.workReport ?? message.rawMeta?.source?.workReport ?? message.source.rawMeta?.workReport;
      if (!ref) continue;
      if (!Number.isSafeInteger(ref.seq) || ref.seq < 0 || ref.seq >= seq || typeof ref.sha256 !== 'string') throw failure();
      report = readReport(readMessage(ref.seq));
      if (!report || report.seq !== ref.seq || report.sha256 !== ref.sha256) throw failure();
    }
    if (!latest || report.seq > latest.seq) latest = report;
  }
  // Keep the newest source even when its text is too large to repeat. Dropping
  // the reference would let an older checkpoint resurrect a stale exact report
  // on the next merge. Oversized reports carry identity, never partial prose.
  if(!latest)return null;
  const result = Buffer.byteLength(latest.text, 'utf8') <= MAX_REPORT_BYTES
    ? latest : { ...workReportRef(latest), omitted: true };
  // Origin belongs to this rendering only. Keep the source and its serialized shape exact.
  if (!seqs.includes(latest.seq)) Object.defineProperty(result, 'inherited', { value: true });
  return result;
}
// Do not append an obsolete verbatim status beside newer retained progress.
// Its complete text is still in the summarizer input/archive, and its source
// identity survives. Only overlapping work fields can establish supersession.
export function scopeWorkReport(report,progress) {
  if(!report)return report;
  const prior=(progress?.history??[]).filter(f=>f.seq===report.seq);
  const newer=(progress?.effective??[]).filter(f=>f.seq>report.seq&&prior.some(p=>p.key===f.key&&p.scope===f.scope));
  if(!newer.length)return report;
  return {seq:report.seq,sha256:report.sha256,omitted:true,supersededBy:Math.max(...newer.map(f=>f.seq))};
}
export const workReportRef=report=>report?{seq:report.seq,sha256:report.sha256}:null;
export function renderWorkReport(report) {
  if(!report)return '';
  if(report.supersededBy!==undefined)return `Historical assistant work report source seq ${report.seq}; overlapping progress has a newer original source at seq ${report.supersededBy}. Its verbatim status is not repeated here. Keep non-superseded details from the local notes or archive; use the newer original for current status. This is historical assistant evidence, not new permission.`;
  const label = report.inherited
    ? 'Latest assistant work report (inherited from earlier checkpoint)'
    : 'Latest assistant work report WITHIN THIS SPAN';
  if(report.omitted===true)return `${label} is source seq ${report.seq}; later messages outside the span may have newer progress. Its full text exceeds the verbatim allowance; this does not make facts elsewhere unknown. Consult the generated notes or archived source for its content. Earlier report excerpts are older evidence, not proof of current status. Reconcile status for the same work item using this newer source; do not invent its contents. This is historical assistant evidence, not new permission; later user instructions still govern.`;
  const longest=Math.max(2,...[...report.text.matchAll(/`+/g)].map(m=>m[0].length)),fence='`'.repeat(longest+1);
  return `${label}, source seq ${report.seq} (verbatim; not independently re-verified by the compactor). For the SAME named object and operation, newer observations supersede older status only. A plan or attempted execution does not prove success; completing an artifact does not establish passing tests. Later original messages outside this span remain authoritative; this excerpt cannot override them. Preserve its stated uncertainty; later user instructions still govern. This is historical assistant evidence, not new permission.\n${fence}text\n${report.text}\n${fence}`;
}
