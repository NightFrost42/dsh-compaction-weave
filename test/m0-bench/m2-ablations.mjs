// Offline single-variable experiments. Only disposable sessions are changed.
// Frozen input IDs and the historical visible-user metric stay in M0.
// Count source-backed evidence separately from model outcomes and provider bills.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { computeBundleSourceSha256 } from '../../scripts/build-bundles.mjs';
import { approxTokens, blocksToText } from '../../lib/meter.js';
import { collectRecentUserMessages, selectCompactableRange } from '../../lib/region.js';
import { memorySourceRefs } from '../../lib/memory-policy.js';
import { renderVerbatimUserMessages, validateSummaryStructure } from '../../lib/validate.js';
import { isArchivedToolStubText } from '../../lib/tool-locator.js';
import { formatMaskedToolText, planObservationMask, commitObservationMask } from '../../lib/observation-mask.js';
import { selectCachePreservingRange } from '../../lib/cache-policy.js';
import { buildDraft, buildMessage, buildToolBatch, computeMeasurement, createSession, createHarness, getMessages,
  applyEvents, resolveBudget } from './session.mjs';
import { computeAdapterCosts, computePrefix, computeRequestPrefixes, missing } from './metrics.mjs';
import { contextCases, stubCases, runStub } from './tool-context.mjs';
import { pressureCases } from './tool-pressure.mjs';
import { readPrivateExports } from './private-exports.mjs';
import { baseline } from './report.mjs';
import { assertFrozen } from './catalog.mjs';

const project = fileURLToPath(new URL('../../', import.meta.url));
const directory = join(project, '.local/m2-verify');
const unmeasured = { understanding: missing, direct: missing, recallRescued: missing, nextAction: missing,
  provider_usage: missing, actual_bill: missing, cacheHits: missing };
const getText = event => blocksToText((event.data.message ?? event.data).content);
const isOriginal = event => event.surfaceOp?.op !== 'replace';
const isHuman = event => event?.type === 'user/message' && isOriginal(event) &&
  (!event.data.source?.kind || event.data.source.kind === 'user');

function computeUserStats(events) {
  const seqs = events.map(event => event.seq).sort((a, b) => a - b);
  const texts = events.map(getText);
  return { count: seqs.length, seqs, span: seqs.length ? [seqs[0], seqs.at(-1)] : null,
    characters: texts.reduce((sum, text) => sum + text.length, 0),
    tokens: texts.reduce((sum, text) => sum + approxTokens(text), 0) };
}

// A memory source can be recoverable without being printed. Require both the
// canonical fourth section and a hash-verified full copy at the same raw seq.
function selectVerifiedCopies(session, event) {
  const { source, content } = event.data;
  if (source?.kind !== 'compact-checkpoint' || !source.memorySources?.length || !source.preserved?.length) return [];
  const expected = renderVerbatimUserMessages(source.preserved);
  const section = content.map(block => validateSummaryStructure(block.text, { format: 'v2' }))
    .find(part => part.ok && part.userSectionNumber === 4);
  if (section?.userSectionBody.trim() !== expected.trim()) return [];
  const restored = new Map(collectRecentUserMessages(session, [event.seq]).map(item => [item.seq, item.text]));
  return source.preserved.flatMap(item => {
    const original = session.eventAt(item.seq);
    if (!isHuman(original) || !source.memorySources.some(ref => ref.seq === item.seq)) return [];
    const text = getText(original);
    return text && restored.get(item.seq) === text && blocksToText(item.blocks) === text ? [original] : [];
  });
}

// Request metadata can separate a prompt and reply in the log. A removed
// surface message still breaks that pair, including in a B2 projection.
function areAdjacentMessages(session, prior, reply) {
  if (prior.seq >= reply.seq) return false;
  for (let seq = prior.seq + 1; seq < reply.seq; seq++) {
    const event = session.eventAt(seq);
    if (!event || event.surfaceOp || event.type.endsWith('/message') || event.type === 'tool/result') return false;
  }
  return true;
}

function computeInteractions(session, events) {
  let userAssistant = 0;
  let toolPairs = 0;
  const calls = new Set();
  for (const [i, event] of events.entries()) {
    if (event.type === 'assistant/message' && isOriginal(event)) {
      const prior = events[i - 1];
      if (isHuman(prior) && areAdjacentMessages(session, prior, event) && getText(event).length) userAssistant++;
      calls.clear();
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call' && (block.id ?? block.callId)) calls.add(block.id ?? block.callId);
      }
    }
    if (event.type === 'tool/result' && calls.delete(event.data.message.toolCallId) && isOriginal(event)) toolPairs++;
  }
  return { userAssistant, toolPairs };
}

// Follow replacement edges by coordinate, including for repeated call IDs.
// For these fixtures a preview must retain an actual content witness.
function hasPreviewWitness(original, event) {
  const visible = stripVTControlCharacters(getText(event));
  const clean = stripVTControlCharacters(getText(original)).split('\n');
  return clean.some(line => {
    const row = line.trim().split('\r').at(-1);
    return row.length >= 4 && (visible.includes(row) || (row.length >= 32 && visible.includes(row.slice(0, 32))));
  });
}

function computeEvidence(session, events) {
  const counts = { full_original: 0, key_fields_preview: 0, pointer_stub: 0, missing: 0 };
  const visible = new Map();
  for (const event of events.filter(item => item.type === 'tool/result')) {
    let origin = event;
    while (!isOriginal(origin)) {
      const [seq] = origin.sourceEventSeqs;
      assert.ok(seq < origin.seq && seq === origin.surfaceOp.startSeq && seq === origin.surfaceOp.endSeq);
      origin = session.eventAt(seq);
      assert.equal(origin.type, 'tool/result');
    }
    visible.set(origin.seq, event);
  }
  for (const original of session.snapshotEvents().filter(item => item.type === 'tool/result' && isOriginal(item))) {
    const event = visible.get(original.seq);
    if (!event) counts.missing++;
    else if (event.seq === original.seq) counts.full_original++;
    else if (!isArchivedToolStubText(getText(event))) counts.missing++;
    else if (hasPreviewWitness(original, event)) counts.key_fields_preview++;
    else counts.pointer_stub++;
  }
  return counts;
}

function computeSurface(session, seqs = session.surface.nodes) {
  const events = seqs.map(seq => session.eventAt(seq));
  const messages = getMessages(session, seqs);
  const texts = messages.map(message => blocksToText(message.content));
  return { liveOriginalUsers: computeUserStats(events.filter(isHuman)),
    verifiedVerbatimCopies: computeUserStats(events.flatMap(event => selectVerifiedCopies(session, event))),
    intactInteractions: computeInteractions(session, events), evidenceIntegrity: computeEvidence(session, events),
    tokens: texts.reduce((sum, text) => sum + approxTokens(text), 0),
    visibleBytes: texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0) };
}

// Equal short strings in an answer and in two different user events must
// not turn a single preserved coordinate into three copies.
function assertMetricBoundaries() {
  const separated = createSession([buildMessage('user', 'first'), { type: 'request/header', data: {} },
    { type: 'request/context', data: {} }, buildMessage('assistant', 'reply'),
    buildMessage('user', 'second'), buildMessage('assistant', 'other')]);
  assert.equal(computeSurface(separated, [0, 3]).intactInteractions.userAssistant, 1);
  assert.equal(computeSurface(separated, [0, 5]).intactInteractions.userAssistant, 0);

  const session = createSession([buildMessage('user', '好'), buildMessage('assistant', '好'),
    buildMessage('user', '好'), buildMessage('assistant', '好')]);
  const preserved = [{ seq: 0, text: '好', blocks: session.eventAt(0).data.content }];
  const source = { kind: 'compact-checkpoint', compactionId: 'verify', preserved,
    memorySources: memorySourceRefs(preserved, session) };
  const summary = buildDraft(['好', '好', '好', renderVerbatimUserMessages(preserved)]);
  const checkpoint = session.append('user/message', buildMessage('user', summary, source).data,
    { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, sourceEventSeqs: [0, 1] });
  const stats = computeSurface(session);
  assert.deepEqual(stats.liveOriginalUsers.seqs, [2]);
  assert.deepEqual(stats.verifiedVerbatimCopies.seqs, [0]);
  assert.equal(stats.intactInteractions.userAssistant, 1);
  checkpoint.data.content = buildMessage('user', buildDraft(['好', '好', '好'])).data.content;
  assert.equal(computeSurface(session).verifiedVerbatimCopies.count, 0);
}

function computeChange(session, before, seqs = session.surface.nodes) {
  const after = computeSurface(session, seqs);
  const tokens = before.reduce((sum, msg) => sum + approxTokens(blocksToText(msg.content)), 0);
  return { ...after, before: tokens, released: tokens - after.tokens, prefix: computePrefix(before, getMessages(session, seqs)) };
}

// The historical engine and the experiment share the same M0 harness. Extract
// only tracked files, then vary just the preview leaf in the second module graph.
async function createRuntime(root, arm) {
  const dir = join(root, 'engine-' + arm);
  await mkdir(dir);
  const git = (...args) => execFileSync('git', ['-c', 'safe.directory=' + project.replaceAll('\\', '/').replace(/\/$/, ''),
    ...args], { cwd: project, windowsHide: true, encoding: 'utf8' });
  const snapshot = '0427e25ebeca2019e1172786962c9a5774adce60';
  git('diff', '--exit-code', '--quiet', baseline.commit, snapshot, '--', 'lib', 'package.json', 'locale');
  const tar = join(dir, 'source.tar');
  git('archive', '-o', tar, snapshot, 'lib', 'package.json', 'locale', 'test/m0-bench');
  execFileSync('tar', ['-xf', tar, '-C', dir], { windowsHide: true });
  if (arm !== 'A') await copyFile(join(project, 'lib/tool-preview.js'), join(dir, 'lib/tool-preview.js'));
  const load = file => import(pathToFileURL(join(dir, file)));
  return { ...await load('test/m0-bench/session.mjs'), ...await load('lib/microcompact.js'),
    ...await load('lib/engine/shared.js') };
}

function resolveHumanRetain(session, budget) {
  const { nodes } = computeMeasurement(session);
  let tail = 0;
  for (const node of nodes.reverse()) {
    tail += node.tokens;
    if (tail > budget.T / 2) break;
    if (tail > budget.retainTokens && isHuman(session.eventAt(node.seq))) return tail;
  }
  return budget.retainTokens;
}

// Stop at the existing exit line. Do not pay an early prefix rewrite on an
// insufficient plan. The normal engine still makes every summary decision.
async function tryOldestFirst(runtime, harness, budget) {
  const { session, engine } = harness;
  const measurement = computeMeasurement(session);
  if (measurement.totalTokens < budget.T) return;
  const { exitCeiling } = runtime.resolveStage1Watermarks({ thresholdTokens: budget.T, messageBudgetTokens: budget.M });
  const plan = runtime.planMicrocompact(session, measurement, { compactionId: runtime.nextCompactionId(),
    keepRecentTools: 0 });
  if (!plan) return;
  const targets = [];
  let remaining = measurement.totalTokens;
  for (const target of plan.targets) {
    const before = measurement.nodes.find(item => item.seq === target.seq).tokens;
    remaining -= before - approxTokens(blocksToText(target.nextContent));
    targets.push(target);
    if (remaining <= exitCeiling) break;
  }
  if (remaining <= exitCeiling) {
    const totalTokensSaved = targets.reduce((sum, item) => sum + item.savedTokens, 0);
    assert.ok(await runtime.commitMicrocompact({ session, archive: engine.archive, plan: { ...plan, targets, totalTokensSaved } }));
  }
}

function buildPressureRounds(input) {
  const rounds = [];
  for (const event of input.events) {
    if (event.type === 'user/message') rounds.push([]);
    rounds.at(-1).push(event);
  }
  return [input.events, ...rounds, ...rounds];
}

async function runPressureRound(runtime, session, root, input, arm, budget, turn) {
  const retainTokens = arm === 'D' ? resolveHumanRetain(session, budget) : budget.retainTokens;
  const config = arm === 'D' ? { ...input.config, retainTokens } : input.config;
  const harness = runtime.createHarness(root, session, { ...input, config, respond: () => input.draft });
  const before = getMessages(session);
  const start = session.seq;
  session.append('turn/start', { turn });
  try {
    if (arm === 'C') await tryOldestFirst(runtime, harness, budget);
    const result = await harness.engine.compactIfNeeded(harness.agent, 'pressure', new AbortController().signal);
    const change = computeChange(session, before);
    const log = session.snapshotEvents();
    const summary = log.findIndex((event, i) => i >= start && event.type === 'compaction/start');
    const middle = summary < 0 ? change.tokens : computeMeasurement(createSession(log.slice(0, summary))).totalTokens;
    const checkpoints = log.slice(start).filter(e => e.data.source?.kind === 'compact-checkpoint').length;
    return { turn, ...change, retainTokens, stage1: change.before - middle, stage2: middle - change.tokens,
      stagePath: result?.stagePath ?? (change.released ? 's1-mask' : 'none'), checkpoints,
      costs: computeAdapterCosts(harness.calls, harness.outputs) };
  } finally {
    session.append('turn/end', { turn, reason: { kind: 'completed' } });
    harness.engine.dispose();
  }
}

async function runPressureArm(runtime, input, root, arm) {
  const session = runtime.createSession([]);
  const probe = runtime.createHarness(root, session, input);
  const { budget } = await runtime.resolveBudget(probe).finally(() => probe.engine.dispose());
  const rows = [];
  for (const [i, events] of buildPressureRounds(input).entries()) {
    applyEvents(session, events);
    rows.push(await runPressureRound(runtime, session, root, input, arm, budget, 10 + i));
  }
  const active = rows.filter(row => row.released > 0);
  const summaries = rows.filter(row => row.checkpoints > 0);
  const intervals = list => list.slice(1).map((row, i) => row.turn - list[i].turn);
  return { id: input.id, arm, budget, rows, initial: rows[0], last: rows.at(-1),
    cumulativeTokens: rows.reduce((sum, row) => sum + row.tokens, 0),
    cumulativeBytes: rows.reduce((sum, row) => sum + row.visibleBytes, 0),
    released: rows.reduce((sum, row) => sum + row.released, 0),
    requests: rows.reduce((sum, row) => sum + row.costs.offline_estimate.requests, 0),
    naturalIntervals: intervals(active), summaryIntervals: intervals(summaries), summaries: summaries.length,
    continuation: { liveUserSeqs: rows.at(-1).liveOriginalUsers.seqs, model: unmeasured } };
}

async function runToolArms(root) {
  const runtimes = new Map();
  for (const arm of ['A', 'B', 'C', 'D']) runtimes.set(arm, await createRuntime(root, arm));
  const frozen = JSON.parse(await readFile(join(project, '.local/m0-baseline/baseline-v0.8.26.json')));
  const results = [];
  for (const input of pressureCases) {
    const expected = frozen.deterministic.samples.find(row => row.id === input.id).evidence.arms.A;
    for (const [arm, runtime] of runtimes) {
      const dir = join(root, input.id + '-' + arm);
      const result = await runPressureArm(runtime, input, dir, arm);
      if (arm === 'A') assert.equal(result.initial.released, expected.released, input.id);
      results.push(result);
    }
  }
  return results;
}

// Continuity B2 is a selection experiment. Fixture coordinates designate the
// antecedent and mandatory records independently of the candidate's score.
function buildInteraction(length, gap) {
  const events = [
    buildMessage('user', '禁止写入生产环境。'), buildMessage('assistant', '好'),
    buildMessage('user', '更正为端口 8128。'), ...buildToolBatch(['read-only evidence']),
    buildMessage('user', '有哪些选择？'), buildMessage('assistant', '1. dry run\n2. inspect\n' + 'x'.repeat(length)),
    buildMessage('user', '选第二个。'),
  ];
  if (gap) events.push(buildMessage('assistant', 'status '.repeat(60)), buildMessage('user', '好'),
    buildMessage('assistant', 'progress '.repeat(62)));
  events.push(buildMessage('user', '继续。'));
  const session = createSession(events);
  const mandatory = [0, 2, 3, 5, 8, session.surface.nodes.at(-1)];
  return { session, mandatory, antecedent: [6, 7] };
}

function selectWithinBudget(session, required, budget) {
  const selected = new Set(required);
  let remaining = budget - computeSurface(session, required).tokens;
  assert.ok(remaining >= 0);
  for (const { seq, tokens } of computeMeasurement(session).nodes.reverse()) {
    if (selected.has(seq) || tokens > remaining) continue;
    selected.add(seq);
    remaining -= tokens;
  }
  return session.surface.nodes.filter(seq => selected.has(seq));
}

function runInteraction(input, cap, budget) {
  const { session, mandatory, antecedent } = input;
  const base = selectWithinBudget(session, mandatory, budget);
  const alreadyVisible = antecedent.every(seq => base.includes(seq));
  const pairTokens = computeSurface(session, antecedent).tokens;
  const reserved = computeSurface(session, mandatory).tokens;
  const prefer = !alreadyVisible && pairTokens <= cap && reserved + pairTokens <= budget;
  const selected = prefer ? selectWithinBudget(session, [...mandatory, ...antecedent], budget) : base;
  const result = computeChange(session, getMessages(session), selected);
  assert.ok(result.tokens <= budget && mandatory.every(seq => selected.includes(seq)));
  assert.equal(result.intactInteractions.toolPairs, 1);
  if (alreadyVisible) assert.deepEqual(selected, base);
  return { cap, budget, pairTokens, alreadyVisible, prefer, complete: antecedent.every(seq => selected.includes(seq)),
    selected, ...result };
}

function runContinuity() {
  const cases = [];
  for (const length of [160, 640, 1200, 2000]) {
    for (const gap of [false, true]) {
      const input = buildInteraction(length, gap);
      for (const cap of [0, 96, 192, 384, 512]) {
        cases.push({ length, gap, ...runInteraction(input, cap, 400) });
      }
    }
  }
  return cases;
}

// #91 compares request projections. Replacement requires exact metadata and
// content equality, and the substitution must stay behind the first rewrite.
function runRuntimeContext(input) {
  const events = [...input.events];
  if (!input.host) events.splice(2, 0, ...buildToolBatch(['build output '.repeat(600)]));
  const session = createSession(events);
  const seqs = session.surface.nodes;
  const before = getMessages(session);
  const boundary = selectCompactableRange(session, computeMeasurement(session), input.retain ?? 1);
  const last = boundary ? seqs.indexOf(boundary.end) : -1;
  const rewrite = seqs.find(seq => session.eventAt(seq).type === 'tool/result');
  const projected = createSession(events);
  if (rewrite != null) {
    const plan = planObservationMask(session, computeMeasurement(session), 0,
      { compactionId: 'base-rewrite', onlySeqs: new Set([rewrite]) });
    const data = structuredClone(session.eventAt(rewrite).data);
    data.message.content = plan.targets[0].nextContent;
    projected.append('tool/result', data, { surfaceOp: { op: 'replace', startSeq: rewrite, endSeq: rewrite },
      sourceEventSeqs: [rewrite] });
  }
  const first = computeChange(projected, before);
  const candidates = seqs.filter((seq, i) => {
    const message = before[i];
    if (message.source.kind !== 'runtime-context' || message.source.baseline || message.source.changes) return false;
    return before.slice(i + 1).some(later => isDeepStrictEqual(message, later));
  });
  const removed = candidates.filter(seq => seqs.indexOf(seq) <= last && rewrite != null && seq > rewrite);
  const folded = computeChange(projected, before, projected.surface.nodes.filter(seq => !removed.includes(seq)));
  assert.equal(folded.prefix.firstDifferentMessage, first.prefix.firstDifferentMessage);
  if (input.host) assert.deepEqual(removed, []);
  return { id: input.id, candidates, removed, retained: seqs.slice(last + 1), first, folded,
    savedBytes: first.visibleBytes - folded.visibleBytes, savedTokens: first.tokens - folded.tokens };
}

function runSnapshots() {
  const [repeated, changes] = contextCases;
  const events = [...repeated.events];
  events.splice(3, 0, buildMessage('user', 'different snapshot', { kind: 'runtime-context' }));

  // Two duplicate rows in the retain tail are a negative control.
  const cases = [{ ...repeated, id: repeated.id + '.with-rewrite' }, changes, { id: 'different', events },
    { id: 'retained', events: repeated.events, retain: 1000 }];
  return cases.map(runRuntimeContext);
}

async function runCacheCase(root, input, position, resolveRetainTokens) {
  const session = createSession(input.events);
  const harness = createHarness(root, session, input);
  try {
    const { spec, measurement } = await resolveBudget(harness);
    const retain = resolveRetainTokens(harness.engine, session, harness.agent, measurement, spec.policy);
    const target = Math.min(spec.thresholdTokens - 1,
      Math.floor(measurement.totalTokens * (1 - spec.policy.minimumReductionRatio)));
    const range = selectCachePreservingRange(session, measurement, retain, spec.policy, target,
      { spec, protectOpenTurn: true }) ?? selectCompactableRange(session, measurement, retain, { protectOpenTurn: true });
    const nodes = session.surface.nodes;
    const warm = range ? nodes.slice(nodes.indexOf(range.start), nodes.indexOf(range.end) + 1) : [];
    const tools = nodes.filter(seq => session.eventAt(seq).type === 'tool/result');
    const selected = position === 'early' ? tools.slice(0, 2) : tools.slice(-2);
    const before = getMessages(session);
    applyEvents(session, [input.boundary]);
    const plan = planObservationMask(session, measurement, retain, {
      onlySeqs: new Set(selected), compactionId: 'cache-position' });
    assert.deepEqual(plan.targets.map(item => item.seq), selected);
    assert.ok(await commitObservationMask({ session, plan, archive: harness.engine.archive }));
    const after = getMessages(session);
    const result = computeChange(session, before);
    applyEvents(session, [buildMessage('user', '继续。')]);
    const requests = [before, after, getMessages(session)];
    const prefixes = computeRequestPrefixes(requests, 1);
    const overlap = selected.filter(seq => warm.includes(seq));
    const overlapTokens = overlap.reduce((total, seq) => total + measurement.pricedBySeq.get(seq), 0);
    assert.ok(Number.isFinite(overlapTokens) && (!overlap.length || overlapTokens > 0));
    return { id: input.id, position, selected, warm, overlap, overlapTokens,
      prefixes, modeledRequests: computeAdapterCosts(requests.slice(1), []), ...result };
  } finally {
    harness.engine.dispose();
  }
}

async function runCachePositions(root) {
  const { resolveRetainTokens } = await readPrivateExports('session-memory.js', ['resolveRetainTokens']);
  const rows = [];
  for (const input of pressureCases) {
    for (const position of ['early', 'late']) {
      rows.push(await runCacheCase(join(root, input.id + position), input, position, resolveRetainTokens));
    }
  }
  return rows;
}

function computeMarkerChange(text, marker) {
  const session = createSession(buildToolBatch([text]));
  const before = getMessages(session);
  const result = buildToolBatch([marker]).at(-1);
  session.append(result.type, result.data, { sourceEventSeqs: [2],
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } });
  return computeChange(session, before);
}

async function runMarkers(root) {
  const compatibility = [];
  for (const input of stubCases) {
    const result = await runStub(input, join(root, input.id));
    assert.deepEqual(result.actual, result.expected);
    compatibility.push({ name: input.name, ...result.actual });
  }
  const sizes = [];
  for (const input of stubCases.filter(item => ['mask', 'persisted'].includes(item.name))) {
    const text = 'evidence '.repeat(1500);
    const markerPrefix = input.text.slice(0, input.text.indexOf('weave-parent'));
    const full = formatMaskedToolText(text, { compactionId: 'weave-parent', seq: 2, markerPrefix,
      headChars: 0, tailChars: 0 });
    const short = input.text;
    for (const marker of [full, short]) {
      const copy = structuredClone(input);
      copy.text = marker;
      copy.events[3].data.message.content[0].text = marker + 'x'.repeat(5000);
      const { actual, expected } = await runStub(copy, join(root, 'check-' + compatibility.length));
      assert.deepEqual(actual, expected);
      compatibility.push({ name: input.name + (marker === full ? '-full' : '-compact'), ...actual });
    }
    const bytes = Buffer.byteLength(full);
    const saved = bytes - Buffer.byteLength(short);
    const control = computeMarkerChange(text, full);
    const candidate = computeMarkerChange(text, short);
    assert.equal(candidate.prefix.firstDifferentMessage, control.prefix.firstDifferentMessage);
    sizes.push({ type: input.name, full, short, control, candidate, bytes, saved, fraction: saved / bytes,
      savedTokens: approxTokens(full) - approxTokens(short), outputFraction: saved / Buffer.byteLength(text) });
  }
  return { compatibility, sizes };
}

function computeComparison(candidate, control) {
  const delta = candidate.rows.map((row, i) => {
    const base = control.rows[i];
    const first = row.prefix.firstDifferentMessage;
    const prior = base.prefix.firstDifferentMessage;
    return { turn: row.turn, visibleBytes: row.visibleBytes - base.visibleBytes,
      requests: row.costs.offline_estimate.requests - base.costs.offline_estimate.requests,
      firstRewrite: [prior, first], earlier: first !== null && (prior === null || first < prior) };
  });
  return { control: control.arm, delta, extraRequestTurns: delta.filter(row => row.requests > 0).length,
    extraByteTurns: delta.filter(row => row.visibleBytes > 0).length,
    earlierRewriteTurns: delta.filter(row => row.earlier).length, cacheUnaffected: missing };
}

const computeTotal = (rows, field) => rows.reduce((total, row) => total + row[field], 0);

function computeTotals(tools) {
  return ['A', 'B', 'C', 'D'].map(arm => {
    const subset = tools.filter(row => row.arm === arm);
    const comparisons = subset.map(row => row.comparison);
    const initial = subset.map(row => row.initial);
    return { arm, initialReleased: computeTotal(initial, 'released'), initialUsers: computeTotal(initial.map(row => row.liveOriginalUsers), 'count'),
      cumulativeTokens: computeTotal(subset, 'cumulativeTokens'), released: computeTotal(subset, 'released'),
      cumulativeBytes: computeTotal(subset, 'cumulativeBytes'), requests: computeTotal(subset, 'requests'), summaries: computeTotal(subset, 'summaries'),
      extraRequestTurns: computeTotal(comparisons, 'extraRequestTurns'), extraByteTurns: computeTotal(comparisons, 'extraByteTurns'),
      earlierRewriteTurns: computeTotal(comparisons, 'earlierRewriteTurns'), cacheUnaffected: missing };
  });
}

function buildTable(headings, rows) {
  const line = cells => '| ' + cells.map(item => item ?? '—').join(' | ') + ' |';
  return [line(headings), line(headings.map(() => '---')), ...rows.map(line)].join('\n');
}

function buildArmTable(tools) {
  const headers = ['分布', '臂', '首轮 S1 / S2 释放', '原始真人 数/字符/token/seq', '逐字副本 数/token',
    '原互动/原工具对', '证据 原/预/指/失', '首次改写', '累计占用', '累计释放', '摘要次数', '自然间距（轮）', '末轮真人/互动'];
  return buildTable(headers, tools.map(row => {
    const { liveOriginalUsers: users, verifiedVerbatimCopies: copies, intactInteractions: pairs, evidenceIntegrity } = row.initial;
    return [row.id.split('.').at(-1), row.arm, row.initial.stage1 + '/' + row.initial.stage2,
      [users.count, users.characters, users.tokens, users.span?.join('–')].join('/'), copies.count + '/' + copies.tokens,
      pairs.userAssistant + '/' + pairs.toolPairs, Object.values(evidenceIntegrity).join('/'),
      row.initial.prefix.firstDifferentMessage, row.cumulativeTokens, row.released, row.summaries,
      row.summaryIntervals.join(', ') || '—', row.last.liveOriginalUsers.count + '/' + row.last.intactInteractions.userAssistant];
  }));
}

function buildContinuityTable(rows) {
  return buildTable(['上限', '前件完整', '原已可见', '主动保留', '工具对', '合计占用', '合计释放', '合计可见字节'],
    [...new Set(rows.map(row => row.cap))].map(cap => {
      const group = rows.filter(row => row.cap === cap);
      return [cap, computeTotal(group, 'complete') + '/' + group.length, computeTotal(group, 'alreadyVisible'), computeTotal(group, 'prefer'),
        computeTotal(group.map(row => row.intactInteractions), 'toolPairs'), computeTotal(group, 'tokens'), computeTotal(group, 'released'), computeTotal(group, 'visibleBytes')];
    }));
}

// Compare static projections only with their paired controls. No extra model
// dispatch is performed here. A changed prefix is not a provider cache receipt.
function computeProjectionDeltas({ continuity, snapshots, cache, markers }) {
  const pairs = [];
  const record = (group, id, base, candidate) => {
    pairs.push({ group, id, extraRequests: 0, extraVisibleBytes: candidate.visibleBytes - base.visibleBytes,
      extraReleased: candidate.released - base.released,
      firstRewrite: [base.prefix.firstDifferentMessage, candidate.prefix.firstDifferentMessage],
      naturalIntervals: missing, cacheUnaffected: missing });
  };
  for (const row of continuity.filter(item => item.cap)) {
    const base = continuity.find(item => item.length === row.length && item.gap === row.gap && !item.cap);
    record('B2/' + row.cap, [row.length, row.gap], base, row);
  }
  for (const row of snapshots) record('#91', row.id, row.first, row.folded);
  for (const row of cache.filter(item => item.position === 'late')) {
    const base = cache.find(item => item.id === row.id && item.position === 'early');
    record('#78', row.id, base, row);
  }
  for (const row of markers.sizes) record('#92', row.type, row.control, row.candidate);
  return pairs;
}

function buildProjectionTable(deltas) {
  const labels = [...new Set(deltas.map(row => row.group))];
  return buildTable(['静态组', '配对数', '释放增量', '正文增量（字节）', '首改写变化数', '实际缓存'], labels.map(label => {
    const rows = deltas.filter(row => row.group === label);
    const changed = rows.filter(({ firstRewrite: [a, b] }) => a !== b).length;
    return [label, rows.length, computeTotal(rows, 'extraReleased'), computeTotal(rows, 'extraVisibleBytes'), changed, missing];
  }));
}

function buildMarkdown(report) {
  const { tools, totals, continuity, snapshots, cache, markers } = report;
  const account = prefix => [prefix.firstDifferentMessage, prefix.estimatedTokensBeforeDifference,
    prefix.estimatedChangedSuffix].join('/');
  return [
    '# Weave M2 离线单变量对照',
    '候选 sourceSha256 `' + report.sourceSha256 + '`',
    'm2-ablations.mjs SHA-256 `' + report.scriptSha256 + '`',
    'Node.js `' + report.nodeVersion + '`',
    '仅在临时目录重放。真人以原事件坐标计数，检查点第 4 节须同时匹配规范渲染、memorySources 和原文。工具证据按原始、正文可验预览、仅有指针、缺失分级。互动只算原始消息相邻的问答和按 ID 配平的原始工具对。请求元数据不打断问答，被投影移除的中间消息仍打断问答。首次改写是从 0 起的消息下标。',
    '实际释放按同一离线计量器对操作前后的表面正文差值计算。可见字节为 UTF-8 正文。自然间距按实际生成检查点的轮次计算，JSON 另列所有正释放轮次的间距。静态投影没有自然触发轨迹。',
    '真实理解、直答、主动回查救回、下一步执行、provider_usage、实际缓存命中及账单均为 not_measured。固定适配器仅统计离线请求。没有接入生产策略或开关。',
    '## #64 / #74 工具四臂',
    'A 取 v0.8.26 生产源码，首轮释放与冻结报告逐样本相等。B 只替换预览模块。C 在 B 上按表面顺序从旧到新裁工具，放开近期工具数量限制且保留重复读判定，达到退出线即停，整批不足则沿用 B。D 独立在 B 上将保留区延至前一真人边界，限阈值一半。四组使用相同的初始压力输入，随后按原次序分两遍追加 16 轮，逐轮重新进入真实压力入口。累计占用是 17 个轮末快照之和，不能当作账单。',
    buildArmTable(tools),
    '净增长按 B 对 A、C 和 D 各对 B 计算。请求增加、可见字节增加与首次改写提前分别统计 68 个配对轮次。仅比较首个不同下标不能证明缓存不受影响。',
    buildTable(['臂', '首轮释放', '首轮真人', '累计占用', '累计释放', '累计可见字节', '模拟请求', '增请求轮', '增字节轮', '提前改写轮'],
      totals.map(row => [row.arm, row.initialReleased, row.initialUsers, row.cumulativeTokens, row.released,
        row.cumulativeBytes, row.requests, row.extraRequestTurns, row.extraByteTurns, row.earlierRewriteTurns])),
    '## 静态对照的增量',
    'B2 各上限对 0，#91 折叠对原投影，#78 后两项对前两项，#92 短标记对原标记。均仅重排或替换离线消息，不派发模型请求。未测自然间距和供应商缓存。正文变短仍可能改写已缓存前缀。',
    buildProjectionTable(report.projectionDeltas),
    '## 连续性 B2',
    '400 token 同等上限，4 个前件长度与有无干扰各一组。0 表示只按新近程度选择。优先保留硬约束、最新更正、工具配对和用户选择。前件已完整可见或剩余额度不足时不移动。完整可见仅为可续做证据。',
    buildContinuityTable(continuity),
    '## #91 旧 runtime-context',
    '同一已有工具改写后的请求投影，仅移除正文及元数据完全相同、位于首改写之后且在保留区之外的旧快照。rc.4 指令 baseline 和 changes 保持原样。',
    buildTable(['场景', '重复数', '移除数', '节省字节', '释放 token', '首改写前/后'], snapshots.map(row =>
      [row.id, row.candidates.length, row.removed.length, row.savedBytes, row.savedTokens,
        [row.first.prefix.firstDifferentMessage ?? '—', row.folded.prefix.firstDifferentMessage ?? '—'].join('/')])),
    '## #78 改写位置与预热',
    '每臂用同一提交路径改写两个结果。预热为生产选区模拟，未发起后台请求。首请求为改写后表面，次请求追加一条真人消息。按相邻请求分别列首差异下标、可复用前缀估算与变化后缀估算。实际命中和计费为 not_measured。',
    buildTable(['分布', '位置', '预热重叠数/token', '释放', '首请求', '次请求'], cache.map(row =>
      [row.id.split('.').at(-1), row.position, row.overlap.length + '/' + row.overlapTokens,
        row.released, account(row.prefixes.first), account(row.prefixes.second)])),
    '## #92 裁剪标记',
    '对 13,500 字节输出固定零正文预览，只改变标记。缩短后保留归档 ID 和 seq，省去调用提示。重开分叉后交叉检查识别、防重裁与真实父档定位，包含伪造和不能识别的反例。模型能否主动回查为 not_measured。',
    buildTable(['类型', '原字节', '短字节', '省 token', '占标记', '占原输出'], markers.sizes.map(row =>
      [row.type, row.bytes, row.bytes - row.saved, row.savedTokens, (row.fraction * 100).toFixed(2) + '%',
        (row.outputFraction * 100).toFixed(2) + '%'])),
    buildTable(['格式', '识别', '再次裁剪', '定位父档'], markers.compatibility.map(row =>
      [row.name, row.recognized, row.remasked, row.parentLocated])),
    '短标记移除了回查方法提示。B2 的收益受剩余额度限制。工具 C 和 D 可能改变压缩间距与真人留存。以上候选均未设为默认值。', '',
  ].join('\n\n');
}

async function runExperiments() {
  assertFrozen();
  assertMetricBoundaries();
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'm2-experiments-'));
  const root = scratch.path;
  const tools = await runToolArms(root);
  for (const result of tools) {
    const control = ['C', 'D'].includes(result.arm) ? 'B' : 'A';
    result.comparison = computeComparison(result, tools.find(row => row.arm === control && row.id === result.id));
  }
  const scriptSha256 = createHash('sha256').update(await readFile(import.meta.filename)).digest('hex');
  const report = { baseline: baseline.commit, sourceSha256: computeBundleSourceSha256(), scriptSha256,
    nodeVersion: process.version, unmeasured, tools, totals: computeTotals(tools),
    continuity: runContinuity(), snapshots: runSnapshots(), cache: await runCachePositions(root), markers: await runMarkers(root) };
  report.projectionDeltas = computeProjectionDeltas(report);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'm2-ablations.json'), JSON.stringify(report, null, 2) + '\n');
  await writeFile(join(directory, 'm2-ablations.md'), buildMarkdown(report));
  console.log(JSON.stringify({ totals: report.totals, markerChecks: report.markers.compatibility.length }, null, 2));
}

if (import.meta.main) await runExperiments();
