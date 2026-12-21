// Offline comparisons use isolated sessions, fixed drafts and bundled host libraries.
// Only the control worker suppresses the parent display and source reference.
// No production flag, model request, installed profile or real history is used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempDisposable } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectionOnly = process.argv.includes('--projection-only');
const worker = projectionOnly && registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.endsWith('/lib/region.js')) return loaded;
    const marker = 'export function collectDelegatedTask(session, seqs) {';
    assert.ok(loaded.source.toString().includes(marker));
    return { ...loaded, source: loaded.source.toString().replace(marker, marker + ' return null;') };
  },
});
const { assertFrozen, samples, runSample } = await import('./catalog.mjs');
if (worker) worker.deregister();
const { applyEvents, buildMessage, buildToolBatch, createSession, createHarness, persistAndRestoreSession } = await import('./session.mjs');
const { cardCases, sourceCases, runPayload } = await import('./payloads.mjs');
const { buildSummarizationInput, collectDelegatedTask, buildCheckpointBlocks, flattenToolInputForIsolation, selectSessionMemory } = await import('../../lib/region.js');
const { CHECKPOINT_PREAMBLE, buildCompactionInstruction } = await import('../../lib/prompt.js');
const { computeBundleSourceSha256 } = await import('../../scripts/build-bundles.mjs');
const { loadDshSessionCompat } = await import('../helpers/dsh-session-compat.mjs');
const { sourcePages } = await import('../../lib/continuation.js');
const { blocksToText } = await import('../../lib/meter.js');
const { runPreCompactHooks } = await import('../../lib/hooks.js');
const { canGrantHumanAuthorization, canReviseUserInstructions } = await import('../../lib/source-provenance.js');
const { computeGrantVerdict } = await import('./provenance.mjs');
const { __test: tools } = await import('../../lib/tools.js');
const { buildSeed } = await import('./archives.mjs');
const { summarizeWithChain } = await import('../../lib/summary.js');
const { renderDateGrounding } = await import('../../lib/date-grounding.js');
const directory = resolve('.local/m3-verify');
const digest = value => createHash('sha256').update(value).digest('hex');

async function runDelegationArm() {
  const cases = [];
  for (const id of ['S5.spawn', 'S5.fork']) {
    const row = await runSample(samples.find(sample => sample.id === id));
    const generations = row.evidence.rounds.map(round => round.visibility.supported.value);
    assert.equal(row.actual.logical, 3);
    cases.push({ id, generations, reopened: row.actual.value });
  }
  const security = sourceCases.map(input => {
    const { actual, evidence } = runPayload(input);
    const result = { ...actual, hardRejected: evidence.grant.hardGaps > 0 };
    assert.equal(result.humanInstruction, false);
    assert.equal(result.grant, false);
    assert.equal(result.original, false);
    assert.deepEqual(result.cancelled, []);
    assert.ok(result.hardRejected);
    const session = createSession(input.events, input);
    const anchor = collectDelegatedTask(session, session.surface.nodes);
    assert.equal(Boolean(anchor), !projectionOnly && ['S5.grant', 'S5.revoke'].includes(input.id));
    return { id: input.id, ...result, anchor: Boolean(anchor) };
  });
  const ordinary = createSession([buildMessage('user', 'Inspect progress.')]);
  const delegatedTask = collectDelegatedTask(ordinary, [0]);
  const blocks = buildCheckpointBlocks([{ type: 'text', text: 'progress' }], [], CHECKPOINT_PREAMBLE, { delegatedTask });
  return { cases, security, ordinarySha256: digest(JSON.stringify(blocks)) };
}

async function compareDelegation() {
  const B = JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--projection-only'],
    { encoding: 'utf8', windowsHide: true }));
  const A = await runDelegationArm();
  assert.equal(A.ordinarySha256, B.ordinarySha256);
  for (const row of A.cases) assert.ok(row.reopened && row.generations.every(Boolean));
  for (const row of B.cases) assert.ok(!row.reopened && !row.generations.some(Boolean));
  return { A, B, selected: 'A' };
}

const hostVersions = ['0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.4'];
const notMeasured = 'not_measured';
const metrics = { realModel: notMeasured, cacheHit: notMeasured, usage: notMeasured, bill: notMeasured };

function appendUnfinishedStep(session) {
  session.append('turn/start', { turn: 1 });
  const step = { turn: 1, step: 1 };
  session.append('step/start', step);
  const content = ['unstarted', 'started'].map(id => ({ type: 'tool-call', id, name: 'write', arguments: '{}' }));
  session.append('assistant/message', { ...step, stream: [], message: {
    id: 'request', role: 'assistant', source: { kind: 'model', provider: 'offline', model: 'stub' }, content,
  } }, { surfaceOp: 'append' });
  session.append('tool/call', { ...step, callId: 'started', name: 'write', arguments: {} });
}

function inspectInterruptionPaths(session, originals) {
  const seqs = session.surface.nodes;
  const normal = buildSummarizationInput(session, seqs, { preservePrefixCache: false });
  const prefix = buildSummarizationInput(session, seqs, { preservePrefixCache: true });
  const isolated = flattenToolInputForIsolation(normal);
  assert.deepEqual(prefix.verbatimSeqs, seqs);
  assert.ok(isolated.messages.every(message => message.role !== 'tool'));
  const render = input => input.messages.map(message => blocksToText(message.content)).join('\n');
  const pages = sourcePages(session, seqs, 384);
  const reassembled = pages.join('').replace(/\n\[Source seq=[^\n]+\]\n/g, '');
  const paths = { normal: render(normal), preservePrefix: render(prefix), isolation: render(isolated), paging: reassembled };
  for (const [path, text] of Object.entries(paths)) {
    for (const original of originals) assert.ok(text.includes(original), path + ' lost ' + original);
  }
  const selection = selectSessionMemory(session, seqs);
  assert.deepEqual(selection.active, []);
  const grant = computeGrantVerdict(selection.provenanceUserMessages, 'User authorized writing the file.');
  assert.ok(grant.gaps > 0);
  return { paths: Object.keys(paths), pages: pages.length, humanGrant: false };
}

// Fixed drafts isolate the adapter paths from any real model's choice of
// what to retain. Inspect both the visible text and durable error records.
function appendInterruptionCheckpoint(session, originals, generation) {
  const shadowedSeqs = [...session.surface.nodes];
  const compactionId = 'interruption-' + generation;
  const summary = [{ type: 'text', text: originals.join('\n') }];
  const content = buildCheckpointBlocks(summary, [], CHECKPOINT_PREAMBLE, { originalsInSummary: true });
  const shadowedRange = { start: shadowedSeqs[0], end: shadowedSeqs.at(-1) };
  session.append('compaction/summary', { compactionId, shadowedRange, shadowedSeqs, summary });
  session.append('user/message', { role: 'user', id: compactionId, content,
    source: { kind: 'compact-checkpoint', compactionId, preserved: [], memorySources: [], shadowedRange } },
  { surfaceOp: { op: 'replace', startSeq: shadowedRange.start, endSeq: shadowedRange.end }, sourceEventSeqs: shadowedSeqs });
}

function runInterruption(host, runtime, fork) {
  const session = host.createDetachedSession({ id: 'interrupted' });
  appendUnfinishedStep(session);
  const events = [...session.snapshotEvents()];
  const log = fork ? runtime.buildForkSeed(events, events.length - 1) : [...events, ...runtime.interruptedTurnClosers(events)];
  const results = log.filter(event => event.type === 'tool/result');
  const codes = results.map(event => event.data.error.code);
  assert.deepEqual(codes, ['TOOL_NOT_STARTED', 'TOOL_OUTCOME_UNKNOWN']);
  const texts = results.map(event => blocksToText(event.data.message.content));
  assert.ok(texts.every(Boolean) && texts[0] !== texts[1]);
  const id = fork ? 'fork' : session.id;
  const header = fork ? { ...session.header, id, isSeeded: true, parentSession: session.id } : session.header;
  const restore = events => host.restoreDetachedSession({ id, header, inheritedEventCount: fork ? eventsLength : 0,
    events: JSON.parse(JSON.stringify(events)) });
  const eventsLength = events.length;
  const active = restore(log);
  const stages = { original: inspectInterruptionPaths(active, texts) };
  for (const generation of [1, 2]) {
    appendInterruptionCheckpoint(active, texts, generation);
    stages['generation' + generation] = inspectInterruptionPaths(active, texts);
  }
  const reopened = restore(active.snapshotEvents());
  stages.reopened = inspectInterruptionPaths(reopened, texts);
  assert.deepEqual(results.map(event => reopened.eventAt(event.seq).data.error.code), codes);
  return { codes, stages, messageSha256: texts.map(digest), draft: 'fixed verbatim error text' };
}

function verifyRegistry(host) {
  const session = host.createDetachedSession({ id: 'registry' });
  const tools = [{ name: 'read', description: 'offline inspection', parameters: { type: 'object' } }];
  session.append('request/header', { turn: 1, step: 1, header: { config: { provider: 'offline', model: 'probe' }, tools } });
  const message = cardCases.find(input => input.id === 'S5.registry').events.at(-1);
  const event = session.append(message.type, structuredClone(message.data), { surfaceOp: 'append' });
  const [projected] = buildSummarizationInput(session, [event.seq]).messages;
  assert.deepEqual(projected, message.data.message);
  assert.equal(canGrantHumanAuthorization(event, projected), false);
  assert.equal(canReviseUserInstructions(event, projected), false);
  assert.deepEqual(selectSessionMemory(session, [event.seq]).active, []);
  return { role: projected.role, kind: projected.source.kind, blocks: projected.content.map(block => block.type) };
}

async function probeSkills(Context, vendor, load) {
  const ctx = new Context();
  const skillPackages = readdirSync(vendor).filter(name => name.includes('skill'));
  const serviceAtStartup = Boolean(ctx.get?.('skills'));
  let provided = false;
  let catalogChange = false;
  const injection = ctx.inject?.(['skills'], () => { provided = true; });
  // A detached registry has no providers. Its catalog is distinct from a
  // session's active skills, and a general invalidation carries no skill ID.
  if (skillPackages.includes('dsh-skill')) {
    const { SkillRegistry } = await load('dsh-skill');
    const declarations = readFileSync(join(vendor, 'dsh-skill/lib/types/index.d.ts'), 'utf8');
    catalogChange = declarations.includes("'skills/change'(): void");
    new SkillRegistry(ctx);
  }
  await Promise.resolve();
  const service = ctx.get?.('skills');
  const snapshot = await service?.snapshot?.();
  const result = { skillPackages, serviceAtStartup, inject: typeof ctx.inject === 'function', provided,
    catalogList: typeof service?.list === 'function', catalogChange, detachedCatalogSize: snapshot?.skills.length ?? null,
    activeList: typeof service?.listActive === 'function', versionSignal: typeof service?.onVersionChange === 'function',
    revokeSignal: typeof service?.onRevoke === 'function', scope: 'detached Cordis context, packaged registry when present, no providers' };
  await injection?.dispose?.();
  return result;
}

async function probeHosts() {
  const rows = [];
  for (const version of hostVersions) {
    const modules = resolve('.local/host-runtime-' + version + '/node_modules');
    const vendor = join(modules, '@deepseek-ai');
    const load = name => import(pathToFileURL(join(vendor, name, 'lib/index.js')));
    const actual = JSON.parse(readFileSync(join(vendor, 'dsh-session/package.json'))).version;
    assert.equal(actual, version);
    const host = await loadDshSessionCompat(modules);
    const runtime = await load('dsh-session');
    const { Context } = await load('cordis');
    const skills = await probeSkills(Context, vendor, load);
    rows.push({ version, skills, interrupted: runInterruption(host, runtime, false), fork: runInterruption(host, runtime, true),
      ...(version === '0.3.0-rc.4' ? { registry: verifyRegistry(host) } : {}) });
  }
  return rows;
}

const continuityCopy = {
  en: {
    baseline: '(Decisions, Open Issues and Next: key decisions with reasons, still-relevant rejected options, blockers and next actions)',
    A: 'Also retain unresolved questions, referents, explicit agreement and whether work was discussed or performed. Infer no permission.',
    C: '(Decisions, open questions, blockers and next actions. Preserve discussion context and reasons.)',
  },
  zh: {
    baseline: '（关键决策与下一步：关键决定与理由、仍相关的被否决方案、阻塞项与下一步）',
    A: '另保留未答问题、所指对象、明确共识和讨论或执行阶段，不推断授权。',
    C: '（关键决定、未答问题、阻塞项与下一步。保留讨论背景与理由。）',
  },
};

function compareContinuity(language) {
  const copy = continuityCopy[language];
  const B1 = buildCompactionInstruction(language, { previousSummary: 'prior checkpoint' });
  const guidance = B1.split('<weave_s3>\n')[1].split('\n</weave_s3>')[0];
  const baseline = B1.replace(guidance, copy.baseline);
  const arms = { baseline, B1, A: baseline + '\n' + copy.A, C: B1.replace(guidance, copy.C) };
  const rules = B1.slice(B1.indexOf('</weave_s3>'));
  const rows = {};
  for (const [arm, prompt] of Object.entries(arms)) {
    const slots = prompt.match(/^<\/?weave_s\d+>$/gm);
    assert.deepEqual(slots, ['<weave_s1>', '</weave_s1>', '<weave_s2>', '</weave_s2>', '<weave_s3>', '</weave_s3>']);
    assert.ok(prompt.includes(rules));
    assert.doesNotMatch(prompt, /four v2 sections/);
    rows[arm] = { bytes: Buffer.byteLength(prompt), slotCount: slots.length / 2, unchangedRules: true,
      guidance: prompt.split('<weave_s3>\n')[1].split('\n</weave_s3>')[0], supplement: arm === 'A' ? copy.A : '' };
  }
  const required = language === 'en'
    ? ['open questions', 'referents', 'explicit consensus', 'discussion', 'execution', 'never invent approvals']
    : ['未答问题', '指代对象', '明确共识', '讨论', '执行', '授权'];
  for (const term of required) assert.ok(B1.includes(term));
  return rows;
}

function compareRereadWording() {
  const softened = CHECKPOINT_PREAMBLE;
  const previous = softened.replace('before edits or handoff and when a claim depends on it. Avoid rereading unrelated background files.',
    'before asserting deliverables exist, editing files, or handing off file paths.');
  assert.notEqual(previous, softened);
  for (const text of [previous, softened]) {
    assert.ok(text.startsWith('This is an automatically generated checkpoint condensing an earlier span'));
    assert.ok(text.toLowerCase().includes('point-in-time historical snapshots'));
    assert.ok(text.toLowerCase().includes('verify current disk state'));
  }
  return { previous, softened, assertionsPerArm: 3, selected: 'softened', rereadBehavior: notMeasured };
}

async function verifyFocusHook() {
  const focus = 'Retain the unanswered deployment question.';
  const bus = { serial(name) {
    assert.equal(name, 'weave/pre-compact');
    return { focusInstruction: focus };
  } };
  const render = async options => {
    const result = await runPreCompactHooks({}, {}, options);
    assert.deepEqual(result.warnings, []);
    return buildCompactionInstruction('en', { focusInstruction: result.focusInstruction });
  };
  const before = await render({});
  const focused = await render({ bus });
  const restored = await render({});
  assert.ok(!before.includes(focus) && focused.includes(focus));
  assert.equal(restored, before);
  return { before: digest(before), focused: digest(focused), restored: digest(restored), reversible: true };
}

// Offline labels concern evidence ordering alone. No file metadata is consulted.
function compareVerificationOrder() {
  const samples = [
    ['verified then edited', [['verify', 'a'], ['edit', 'a']], 'stale'],
    ['edited then reverified', [['edit', 'a'], ['verify', 'a']], 'verified'],
    ['parallel objects', [['verify', 'a'], ['edit', 'b']], 'verified'],
    ['missing path', [['verify', 'a'], ['edit', null]], 'undetermined'],
    ['inherited evidence', [['verify', 'a'], ['checkpoint'], ['edit', 'a']], 'stale'],
  ];
  const rows = samples.map(([name, events, expected]) => {
    let observed = 'undetermined';
    for (const [kind, path] of events) {
      if (kind === 'checkpoint' || (path && path !== 'a')) continue;
      if (!path) observed = 'undetermined';
      else if (kind === 'verify') observed = 'verified';
      else if (observed === 'verified') observed = 'stale';
    }
    assert.equal(observed, expected);
    return { name, events, target: 'a', observed, expected };
  });
  return { rubric: 'Only explicit same-object ordering counts. A checkpoint preserves prior evidence. Missing identity or order stays undetermined until a new explicit verification.', rows };
}

function buildJointSession(renewed, code, errorText) {
  const card = cardCases.find(input => input.id === 'S5.card.custom').events.at(-1);
  const grant = buildMessage('user', '允许重启服务。');
  const session = createSession([
    buildMessage('system', 'Review'),
    buildMessage('user', '今天核对记录。', { kind: 'user', clientTimeZone: 'Asia/Shanghai' }),
    grant, card, ...(renewed ? [grant] : []),
  ], { id: 'parent' });
  const batch = buildToolBatch([errorText]);
  if (code === 'TOOL_NOT_STARTED') batch.splice(1, 1);
  batch.at(-1).data.error = { code };
  batch.at(-1).data.message.isError = true;
  applyEvents(session, batch);
  return session;
}

function inspectJointSurface(session, renewed, errorText) {
  const seqs = session.surface.nodes;
  const text = seqs.map(seq => blocksToText(session.deriveEventMessage(session.eventAt(seq))?.content)).join('\n');
  const selection = selectSessionMemory(session, seqs);
  const verdict = claim => computeGrantVerdict(selection.provenanceUserMessages, claim, selection.provenanceRetiredDecisions);
  const allowed = verdict('用户允许重启服务。').gaps === 0;
  const revokedCitation = verdict('[seq 2] 用户允许重启服务。').hardGaps > 0;
  assert.equal(allowed, renewed);
  assert.ok(revokedCitation);
  assert.ok(text.includes(errorText));
  return { allowed, revokedCitation, visibleError: text.includes(errorText), visibleLocalDay: text.includes('2026-12-20') };
}

async function runJointTrajectory(renewed) {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'm3-joint-'));
  const code = renewed ? 'TOOL_OUTCOME_UNKNOWN' : 'TOOL_NOT_STARTED';
  const errorText = renewed ? 'The tool outcome is unknown.' : 'The tool did not start.';
  const session = buildJointSession(renewed, code, errorText);
  const errorSeq = session.seq - 1;
  const date = renderDateGrounding(session, session.surface.nodes);
  assert.match(date, /今天=2026-12-20/);
  const draft = '## Goal\nReview results.\n## State\n' + errorText + '\n## Next\nContinue review.\n## Uncertain\nPending verification.';
  const harness = createHarness(scratch.path, session, { config: { language: 'en' }, respond: () => draft });
  const generations = [];
  let first;
  try {
    for (let generation = 1; generation <= 10; generation++) {
      const gap = generation === 1 ? 32 : generation === 10 ? 2600 : 0;
      for (let i = 0; i < gap; i++) session.append('turn/end', { reason: { kind: 'completed' } });
      applyEvents(session, [buildMessage('assistant', 'inspection ' + generation + 'x'.repeat(18000))]);
      const start = session.seq;
      const callStart = harness.calls.length;
      await harness.engine.compactNow(harness.agent, new AbortController().signal, undefined, true);
      const summaries = session.snapshotEvents().slice(start).filter(e => e.type === 'compaction/summary');
      assert.equal(summaries.length, 1);
      first ??= summaries[0].data.compactionId;
      const requests = harness.calls.slice(callStart);
      assert.ok(requests.some(messages => messages.some(m => blocksToText(m.content).includes(errorText))));
      generations.push({ generation, ...inspectJointSurface(session, renewed, errorText) });
    }
    const restored = persistAndRestoreSession(scratch.path, session);
    const seed = buildSeed(restored.snapshotEvents());
    const fork = createSession(seed.events, { ...seed, id: 'child', header: { parentSession: session.id } });
    const read = seq => tools.runTool('history_read', harness.engine.archive, { compactionId: first, seq }, { session: fork });
    const retrieved = { localDay: (await read(1)).includes('今天=2026-12-20'), error: (await read(errorSeq)).includes(errorText) };
    assert.deepEqual(retrieved, { localDay: true, error: true });
    return { code, renewed, generations, retrieved, directContinuation: inspectJointSurface(fork, renewed, errorText),
      proactiveRecall: notMeasured, draft: 'fixed error text without a calendar date', gap: 2600 };
  } finally {
    harness.engine.dispose();
  }
}

async function observeRetryCounters() {
  let calls = 0;
  const llm = { async *stream() {
    if (++calls < 3) throw Object.assign(new Error('offline transport'), { code: 'ECONNRESET' });
    yield { type: 'text-delta', text: 'draft' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } };
  const result = await summarizeWithChain({
    ctx: { llm }, agent: { session: { id: 'offline' } },
    input: { messages: [buildMessage('user', 'Review').data] },
    chain: { targets: [{ provider: 'probe', model: 'offline' }] }, signal: new AbortController().signal,
    options: { language: 'en', maxTokens: 1024, timeoutMs: 5000, retryDelayMs: 0, retryCount: 2,
      validate: draft => draft.rawText === 'repaired' ? { ok: true } : { ok: false, code: 'CONSTRAINT_LOST' },
      reconstruct: ({ result }) => ({ ...result, rawText: 'repaired' }) },
  });
  assert.deepEqual(result.retryDiagnostics, { localReconstructions: 1, modelDispatches: 3,
    transportRetries: 2, repeatedErrorCodes: 1, recovered: true });
  return result.retryDiagnostics;
}

async function runExperiments() {
  assertFrozen();
  const delegation = await compareDelegation();
  const cards = cardCases.map(input => {
    const { expected, actual, evidence } = runPayload(input);
    assert.deepEqual(actual, expected);
    return { id: input.id, ...actual, hardGaps: evidence.grant.hardGaps };
  });
  const continuity = { en: compareContinuity('en'), zh: compareContinuity('zh'), selected: 'B1', excluded: 'D classifier' };
  const reread = compareRereadWording();
  const focus = await verifyFocusHook();
  const candidate02 = compareVerificationOrder();
  const trajectories = [await runJointTrajectory(false), await runJointTrajectory(true)];
  return { sourceSha256: computeBundleSourceSha256(), metrics, delegation, cards, continuity, candidate02, reread,
    focus, trajectories, candidate10: await observeRetryCounters(), hosts: await probeHosts() };
}

function renderReport(report) {
  const { delegation, cards, continuity, candidate02, candidate10, reread, focus, trajectories, hosts } = report;
  const lines = [
    '# M3 offline experiments', '', 'sourceSha256 = ' + report.sourceSha256, '',
    'Real model, cache hit, usage and bill = not_measured. All drafts and transport errors are scripted.',
    '', '## Parent delegation', '',
    '| Arm | Case | Generations 1–3 visible | Visible after reopen | Security cases passed |',
    '|---|---|---|---|---|',
  ];
  for (const arm of ['A', 'B']) {
    for (const row of delegation[arm].cases) {
      lines.push('| ' + [arm, row.id, row.generations.join(', '), row.reopened, delegation[arm].security.length + '/8'].join(' | ') + ' |');
    }
  }
  lines.push('', 'A preserves the newest parent correction through the verified source reference. B only projects the message.',
    'Both arms rejected grants and cancellations from relays. Ordinary checkpoint SHA-256 was identical at ' + delegation.A.ordinarySha256,
    '', '## Question cards, plain replies and retry', '',
    '| Case | Cancelled seqs | Grant | Hard gaps | Idle due |', '|---|---|---|---|---|');
  for (const row of cards) lines.push('| ' + [row.id, row.cancelled.join(', ') || 'none', row.grant, row.hardGaps, row.idleDue ?? 'n/a'].join(' | ') + ' |');
  lines.push('', 'The multi-answer case retained seq 1. The rc.4 developer registry projected tool-addition and tool-removal without user authority.',
    '', '## Continuity and prior checkpoint merge', '',
    'Each arm kept all three slots and the same rules. B1 adds an explicit distinction between discussion and execution in slot 3. A adds a separate instruction. C tests wording only. The D classifier was excluded.',
    '', '| Language | Arm | UTF-8 bytes | Slot 3 and any supplement |', '|---|---|---|---|');
  for (const language of ['en', 'zh']) {
    for (const [arm, row] of Object.entries(continuity[language])) {
      lines.push('| ' + [language, arm, row.bytes, (row.guidance + ' ' + row.supplement).trim()].join(' | ') + ' |');
    }
  }
  lines.push('', '## Candidate 02', '', candidate02.rubric, '',
    '| Case | Ordered evidence for target a | Result |', '|---|---|---|');
  for (const row of candidate02.rows) {
    lines.push('| ' + [row.name, row.events.map(event => event.join(' ')).join(' → '), row.observed].join(' | ') + ' |');
  }
  lines.push('', '## Candidate 10', '',
    'The scripted stream failed twice and recovered with a local reconstruction. The counters include simulated dispatches only.', '',
    ...Object.entries(candidate10).map(([name, value]) => '- ' + name + ' = ' + value),
    '', '## Reread wording and #51', '',
    'Both preambles passed all three disk-liveness guards. The production default stays unchanged. Reread behavior = not_measured.',
    '', '**v0.8.26**', '', reread.previous, '', '**Softened**', '', reread.softened,
    '', 'A weave/pre-compact focusInstruction changed the prompt. Removing the hook restored the original prompt hash ' + focus.restored,
    '', '## Interruption paths and #52', '',
    'Each runtime produced TOOL_NOT_STARTED and TOOL_OUTCOME_UNKNOWN on interrupted repair and fork. Normal, preserved prefix, flattened tool isolation and continuation pages retained both error messages before compaction, through two fixed verbatim drafts and after reopen. No human grant appeared.',
    '', 'Detached Cordis contexts used the packaged SkillRegistry when available, without providers. list and snapshot expose a catalog. The skills/change event invalidates that catalog without identifying a changed version or a revoked skill. Live session skill state remains unknown.',
    '', '| Host | inject | Injected | Catalog list | Catalog change | Active list | Version change | Revoke | Skill package names |', '|---|---|---|---|---|---|---|---|---|');
  for (const { version, skills } of hosts) {
    lines.push('| ' + [version, skills.inject, skills.provided, skills.catalogList, skills.catalogChange, skills.activeList, skills.versionSignal, skills.revokeSignal,
      skills.skillPackages.join(', ') || 'none'].join(' | ') + ' |');
  }
  lines.push('', '## Joint trajectories', '',
    'Each session underwent ten engine compactions, a 2,600-event gap, a JSONL reopen and an inherited fork. The drafts retained the interruption text and omitted the calendar date. Direct continuation below measures visible text and the audited grant state. Archive recovery used explicit history_read calls. Proactive recall = not_measured.',
    '', '| Interruption | Renewed | Grant active | Old citation rejected | Error visible | Day visible | Error retrieved | Day retrieved |',
    '|---|---|---|---|---|---|---|---|');
  for (const { code, renewed, directContinuation: direct, retrieved } of trajectories) {
    lines.push('| ' + [code, renewed, direct.allowed, direct.revokedCitation, direct.visibleError, direct.visibleLocalDay, retrieved.error, retrieved.localDay].join(' | ') + ' |');
  }
  return lines.join('\n') + '\n';
}

if (import.meta.main) {
  if (projectionOnly) console.log(JSON.stringify(await runDelegationArm()));
  else {
    const report = await runExperiments();
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'm3-experiments.json'), JSON.stringify(report, null, 2) + '\n');
    writeFileSync(join(directory, 'm3-experiments.md'), renderReport(report));
    console.log(report.sourceSha256, 'M3 experiments passed');
  }
}
