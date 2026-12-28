// Wave 8. All model responses are fixed locally. Count real stream dispatches.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDraft, buildMessage, buildToolBatch, createHarness, createSession, persistAndRestoreSession } from './m0-bench/session.mjs';
import { cardCases, runPayload, sourceCases } from './m0-bench/payloads.mjs';
import { checkCheckpointSizeReduction, compileAndValidateCheckpoint } from '../lib/checkpoint-compile.js';
import { resolveConfig } from '../lib/config.js';
import { collectReferenceMessages } from '../lib/constraint-scope.js';
import { snapshotFromDshSession } from '../lib/dsh-snapshot.js';
import { memoryDecisionsForSource, removeConsumedCancellations, restoreRetiredDecisions,
  restoreRetiredDecisionsBatch, selectMemoryMessages } from '../lib/memory-policy.js';
import { sourceLayout } from '../lib/source-refs.js';
import { collectInstructionMessages, selectSessionMemory } from '../lib/region.js';
import { getExternalFoldClassifier, setExternalFoldClassifier, canGrantHumanAuthorization } from '../lib/source-provenance.js';
import { validateSummaryConfig } from '../lib/summary-config.js';
import { validateUserMessageSection } from '../lib/validate.js';
import { redactCredentials } from '../lib/redact.js';
import { sourceEvidenceSentences, stripPinnedSourceRules } from '../lib/core/text-structure.js';

const results = [];
async function test(name, run) {
  try {
    await run();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

// Serialized by 084a0a5 selectMemoryMessages + memoryDecisionsForSource
// for the two original user events below. No current selector builds this input.
const historical = [{
  reason: 'cancelled', seq: 1, by: 2,
  fragmentHash: 'a8d062d38fde25d157a1d20dece034fe1327f03c2dec8467d3269de53ec15405',
  sourcePart: { block: 0, start: 0, end: 5 },
  byFragmentHash: '324101fbac0d021aa24679226cb3f8720f029c42558a6d273ad417245e005d4e',
  sourceSha256: '03deccf474ea0d4d27cf3593e2a8835e759ccea402b4e304b155ec4860fa036e',
  bySha256: '0380f16552dc5e028869785a13f81261fedcb0d2646a4b00b7f61fdc8c9b1d7c',
}, {
  reason: 'cancellation-applied', seq: 2,
  fragmentHash: '324101fbac0d021aa24679226cb3f8720f029c42558a6d273ad417245e005d4e',
}];

function carry(events, memorySources = [], memoryDecisions = []) {
  const checkpoint = buildMessage('user', 'Prior summary.', {
    kind: 'compact-checkpoint', preserved: [], memorySources, memoryDecisions,
  });
  checkpoint.surfaceOp = { op: 'replace', startSeq: 1, endSeq: events.length };
  checkpoint.sourceEventSeqs = events.map((_, i) => i + 1);
  return [...events, checkpoint];
}

function reopenFixture() {
  return createSession([buildMessage('system', 'System.'), ...carry([
    buildMessage('user', '生成地图。'), buildMessage('user', '取消生成地图。'),
  ], [], historical), buildMessage('assistant', 'More evidence. '.repeat(1300))]);
}

async function compactOnce(root, session, continuation) {
  const { engine, agent, calls } = createHarness(root, session, {
    config: { language: 'en' },
    respond: () => continuation
      ? '## Goal\nReview.\n## State\nUpdated.\n## Next\nVerify.\n## Uncertain\nUnknown.'
      : buildDraft(['Review.', 'Updated.', 'Verify.']),
  });
  try {
    const result = await engine._compactRegionCore(session.surface.nodes[1], session.surface.nodes.at(-1),
      agent, new AbortController().signal, { policy: engine.config, manual: true, continuation });
    assert.ok(result.compactionId);
    assert.equal(Boolean(result.continuation), continuation);
    assert.equal(calls.length, 1);
    return session.eventAt(session.surface.nodes.at(-1)).data.source;
  } finally {
    engine.dispose();
  }
}

await test('084a0a5 cancellation survives disk reopen, snapshot replay and the next compaction', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'weave-reopen-'));
  const session = persistAndRestoreSession(root.path, reopenFixture());
  for (const selection of [selectSessionMemory(session, session.surface.nodes),
    selectMemoryMessages(snapshotFromDshSession(session))]) {
    assert.deepEqual(selection.active, []);
    assert.equal(selection.decisions[0].text, '生成地图。');
    assert.deepEqual(memoryDecisionsForSource(selection.decisions, session)[0], historical[0]);
  }
  const next = await compactOnce(root.path, session, false);
  assert.deepEqual(next.memoryDecisions, [historical[0]]);
  for (const selection of [selectSessionMemory(session, session.surface.nodes),
    selectMemoryMessages(snapshotFromDshSession(session))]) {
    assert.deepEqual(selection.active, []);
    assert.equal(selection.decisions[0].text, '生成地图。');
  }
});

const replayMismatch = { code: 'MEMORY_SOURCE_UNAVAILABLE', memorySourceReason: 'decision_replay_mismatch' };

async function assertRejectedBeforeDispatch(session) {
  const { nodes } = session.surface;
  assert.throws(() => collectInstructionMessages(session, nodes), replayMismatch);
  assert.throws(() => selectSessionMemory(session, nodes), replayMismatch);
  assert.throws(() => selectMemoryMessages(snapshotFromDshSession(session)), replayMismatch);
  await using root = await mkdtempDisposable(join(tmpdir(), 'weave-reject-'));
  const { engine, agent, calls } = createHarness(root.path, session, { respond: () => assert.fail('unexpected dispatch') });
  const before = structuredClone(session.surface);
  try {
    await assert.rejects(engine._compactRegionCore(nodes[1], nodes.at(-1), agent, new AbortController().signal,
      { policy: engine.config, manual: true }), replayMismatch);
    assert.equal(calls.length, 0);
    assert.deepEqual(session.surface, before);
  } finally {
    engine.dispose();
  }
}

for (const [name, corrupt] of [
  ['wrong actor', decisions => { decisions[1].seq = 1; }],
  ['negative seq', decisions => { decisions[1].seq = -1; }],
  ['missing seq', decisions => { delete decisions[1].seq; }],
  ['missing fragment hash', decisions => { delete decisions[1].fragmentHash; }],
  ['orphan', decisions => { decisions.shift(); }],
]) {
  await test('reject cancellation marker before dispatch / ' + name, async () => {
    const session = reopenFixture();
    const decisions = session.eventAt(3).data.source.memoryDecisions;
    corrupt(decisions);
    assert.throws(() => restoreRetiredDecisions(decisions, session, 3), replayMismatch);
    await assertRejectedBeforeDispatch(session);
  });
}

await test('a marker may match another checkpoint but must follow its own actor', () => {
  const session = reopenFixture();
  const decision = { checkpointSeq: 3, decisions: [historical[0]] };
  const marker = { checkpointSeq: 4, decisions: [historical[1]] };
  const restored = restoreRetiredDecisionsBatch([marker, decision], session);
  assert.deepEqual(restored, [{ ...historical[0], text: '生成地图。' }]);
  assert.deepEqual(memoryDecisionsForSource(restored, session), [historical[0]]);
  const actor = [{ seq: 2, text: '取消生成地图。' }];
  assert.deepEqual(removeConsumedCancellations(actor, restored), []);
  assert.deepEqual(removeConsumedCancellations(actor, JSON.parse(JSON.stringify(restored))), actor);
  assert.throws(() => restoreRetiredDecisionsBatch([{ ...marker, checkpointSeq: 2 }, decision], session), replayMismatch);
});

for (const marked of [false, true]) {
  await test('visible historical actor is consumed only with a verified marker / ' + marked, () => {
    const events = reopenFixture().snapshotEvents();
    events[3].surfaceOp.endSeq = 1;
    events[3].sourceEventSeqs = [1];
    if (!marked) events[3].data.source.memoryDecisions.pop();
    const session = createSession(events);
    const { nodes } = session.surface;
    assert.deepEqual(nodes, [0, 3, 2, 4]);
    const live = selectSessionMemory(session, nodes);
    const snapshot = selectMemoryMessages(snapshotFromDshSession(session));
    for (const messages of [collectInstructionMessages(session, nodes), live.active, snapshot.active]) {
      assert.deepEqual(messages.map(m => m.seq), marked ? [] : [2]);
    }
    const carried = selectSessionMemory(session, [3]).decisions;
    assert.deepEqual(memoryDecisionsForSource(carried, session), marked ? historical : [historical[0]]);
  });
}

await test('a structured supersession cannot be relabelled as a cancellation', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'weave-revision-'));
  const session = createSession([buildMessage('system', 'System.'), buildMessage('user', 'map=true'),
    buildMessage('assistant', 'Evidence. '.repeat(1500)), buildMessage('user', 'map=false')]);
  const { engine, agent, calls } = createHarness(root.path, session, {
    config: { language: 'en' }, respond: () => buildDraft(['Review.', 'Updated.', 'Verify.']),
  });
  try {
    await engine._compactRegionCore(1, 2, agent, new AbortController().signal, { policy: engine.config, manual: true });
    assert.equal(calls.length, 1);
    const { nodes } = session.surface;
    const decisions = session.eventAt(nodes[1]).data.source.memoryDecisions;
    const revision = decisions.find(d => d.seq === 1 && d.by === 3);
    assert.equal(revision.reason, 'superseded');
    assert.deepEqual(selectSessionMemory(session, nodes).active.map(m => m.seq), [3]);
    assert.deepEqual(selectMemoryMessages(snapshotFromDshSession(session)).active.map(m => m.seq), [3]);
    revision.reason = 'cancelled';
  } finally {
    engine.dispose();
  }
  session.append('assistant/message', buildMessage('assistant', 'More evidence. '.repeat(1300)).data, { surfaceOp: 'append' });
  await assertRejectedBeforeDispatch(session);
});

await test('mixed cancellation and structured supersession sharing the same event pair replay cleanly', async () => {
  const sha = (v) => createHash('sha256').update(v).digest('hex');
  const frag = (v) => sha(v.normalize('NFC').trim().replace(/\s+/g, ' '));
  const cases = [
    {
      name: 'separate-blocks',
      srcBlocks: ['生成地图。', 'map=true'],
      byBlocks: ['取消生成地图。', 'map=false'],
      cancelPart: { block: 0, start: 0, end: 5 },
      supPart: { block: 1, start: 0, end: 8 },
    },
    {
      name: 'separate-lines',
      srcBlocks: ['生成地图。\nmap=true'],
      byBlocks: ['取消生成地图。\nmap=false'],
      cancelPart: { block: 0, start: 0, end: 5 },
      supPart: { block: 0, start: 6, end: 14 },
    },
  ];
  for (const tc of cases) {
    for (const continuation of [false, true]) {
      await using root = await mkdtempDisposable(join(tmpdir(), `weave-mixed-${tc.name}-`));
      const srcMsg = buildMessage('user', tc.srcBlocks[0]);
      srcMsg.data.content = tc.srcBlocks.map(text => ({ type: 'text', text }));
      const byMsg = buildMessage('user', tc.byBlocks[0]);
      byMsg.data.content = tc.byBlocks.map(text => ({ type: 'text', text }));
      const cancelFrag = frag('生成地图。');
      const cancelByFrag = frag('取消生成地图。');
      const supFrag = frag('map=true');
      const supByFrag = frag('map=false');
      const srcSha = sha(JSON.stringify(tc.srcBlocks));
      const bySha = sha(JSON.stringify(tc.byBlocks));
      const mixed = [
        {
          reason: 'cancelled', seq: 1, by: 2,
          fragmentHash: cancelFrag, sourcePart: tc.cancelPart,
          byFragmentHash: cancelByFrag, sourceSha256: srcSha, bySha256: bySha,
        },
        { reason: 'cancellation-applied', seq: 2, fragmentHash: cancelByFrag },
        {
          reason: 'superseded', seq: 1, by: 2,
          fragmentHash: supFrag, sourcePart: tc.supPart,
          byFragmentHash: supByFrag, sourceSha256: srcSha, bySha256: bySha,
        },
      ];
      const checkpoint = buildMessage('user', 'Prior summary.', {
        kind: 'compact-checkpoint', preserved: [], memorySources: [], memoryDecisions: mixed,
      });
      checkpoint.surfaceOp = { op: 'replace', startSeq: 1, endSeq: 1 };
      checkpoint.sourceEventSeqs = [1];
      const session = persistAndRestoreSession(root.path, createSession([
        buildMessage('system', 'System.'),
        srcMsg, byMsg, checkpoint,
        buildMessage('assistant', 'More evidence. '.repeat(1300)),
      ]));
      const nodes = session.surface.nodes;
      for (const msgs of [
        collectInstructionMessages(session, nodes),
        selectSessionMemory(session, nodes).active,
        selectMemoryMessages(snapshotFromDshSession(session)).active,
      ]) {
        assert.deepEqual(msgs.map(m => m.seq), [2], `${tc.name}/${continuation}`);
        assert.deepEqual(msgs[0].blocks.map(b => b.text.trim()), ['map=false'], `${tc.name}/${continuation}`);
      }
      const next = await compactOnce(root.path, session, continuation);
      assert.ok(next.memoryDecisions.some(d => d.reason === 'cancelled' && d.seq === 1 && d.by === 2 && d.byFragmentHash === cancelByFrag));
      assert.ok(next.memoryDecisions.some(d => d.reason === 'superseded' && d.seq === 1 && d.by === 2 && d.byFragmentHash === supByFrag));
    }
  }
});

await test('historical evidence rejects damaged hashes, coordinates, events and actors', () => {
  const corruptions = [
    ...['fragmentHash', 'byFragmentHash', 'sourceSha256', 'bySha256'].flatMap(key => [
      d => { delete d[key]; }, d => { d[key] = '0'.repeat(64); }, d => { d[key] = 'invalid'; },
    ]),
    (_, s) => { s.eventAt(3).data.source.memoryDecisions[1].fragmentHash = '1'.repeat(64); },
    d => { delete d.sourcePart; }, d => { d.sourcePart.start++; }, d => { d.sourcePart.end++; },
    d => { d.sourcePart.block = 1; }, d => { d.sourcePart.start = -1; }, d => { d.by = 3; },
    (_, s) => { s.eventAt(1).data.content[0].text += '!'; },
    (_, s) => { s.eventAt(2).data.content[0].text += '!'; },
    ...['agent-message', 'subagent-report', 'plugin:billion-context-dsh', 'runtime-context'].map(kind =>
      (_, s) => { s.eventAt(2).data.source.kind = kind; }),
    (_, s) => { s.eventAt(2).type = 'assistant/message'; },
  ];
  for (const corrupt of corruptions) {
    const session = reopenFixture();
    selectSessionMemory(session, session.surface.nodes);
    corrupt(session.eventAt(3).data.source.memoryDecisions[0], session);
    assert.throws(() => selectSessionMemory(session, session.surface.nodes), { code: 'MEMORY_SOURCE_UNAVAILABLE' });
    assert.throws(() => selectMemoryMessages(snapshotFromDshSession(session)), { code: 'MEMORY_SOURCE_UNAVAILABLE' });
  }
});

const card = cardCases.find(c => c.id === 'S5.card.unselected').events.at(-1);
const fold = buildMessage('user', 'Foreign original.', { kind: 'plugin:billion-context-dsh' });
const original = { seq: 1, blocks: fold.data.content };
for (const [name, events, expected] of [
  ['plain card', [buildMessage('user', card.data.content[0].text)], []],
  ['verified reply', [card], ['待定']],
  ['carried foreign fold', carry([fold], [{ seq: 1, layout: sourceLayout(original, original) }]), []],
  ['inline comment', [buildMessage('user', 'CFG=A<!-- B -->C')], []],
  ['multiline comment', [buildMessage('user', 'AA\nCFG=A<!--\nB\n-->C\nZZ')], ['AA\nZZ']],
]) {
  await test('continuation source.preserved / ' + name, async () => {
    await using root = await mkdtempDisposable(join(tmpdir(), 'weave-channel-'));
    const session = createSession([buildMessage('system', 'System.'), ...events,
      buildMessage('assistant', 'Additional evidence. '.repeat(900))]);
    const source = await compactOnce(root.path, session, true);
    for (const records of [source.preserved, source.memoryRequirements]) {
      const texts = records.map(m => m.blocks.map(b => b.text).join('\n'));
      assert.deepEqual(texts, expected);
      for (const line of texts.flatMap(text => text.split('\n'))) assert.ok(events[0].data.content[0].text.includes(line));
    }
  });
}

const legacy = {
  auditEnabled: true, auditBlockOnLoss: true, auditProvenanceBlock: true,
  auditCoverageThreshold: 0.9, auditCoverageScope: 'all', auditExhaustionPolicy: 'block',
};

for (const [source, output] of [
  ['audit: false', 'audit: true'],
  ['allowRedactNonNull: false', 'resolvable: true'],
  ['@skip', '0 host_calls'],
  ['VM_JSON_DEPTH_EXCEEDED', 'ok: true'],
]) {
  for (const continuation of [false, true]) {
    await test((continuation ? 'continuation ' : 'span ') + source + ' / ' + output, async () => {
      await using root = await mkdtempDisposable(join(tmpdir(), 'weave-wave8-'));
      const session = createSession([
        buildMessage('system', 'Review the configuration.'),
        buildMessage('user', source),
        buildMessage('assistant', 'Independent execution evidence. '.repeat(400)),
      ]);
      const draft = continuation
        ? '## Goal\nReview.\n## State\n' + output + '\n## Next\nCheck results.\n## Uncertain\nUnknown.'
        : buildDraft(['Review.', output, 'Check results.']);
      const { engine, agent, calls } = createHarness(root.path, session, {
        config: { ...legacy, language: 'en', summaryRetryCount: 2, summaryRetryDelayMs: 0 },
        respond: () => draft,
      });
      try {
        const result = await engine._compactRegionCore(1, 2, agent, new AbortController().signal, {
          policy: engine.config, manual: true, continuation,
        });
        const summaryCalls = calls.length;
        assert.equal(summaryCalls, 1);
        assert.ok(result.compactionId);
        assert.equal(Boolean(result.continuation), continuation);
        assert.equal(session.surface.replaceGeneration, 1);
        const checkpoint = session.eventAt(session.surface.nodes.at(-1)).data;
        const content = checkpoint.content.map(block => block.text).join('\n');
        assert.ok(content.includes(source));
        assert.ok(content.includes(output));
        assert.doesNotMatch(JSON.stringify([result, session.snapshotEvents()]), /<pinned-source-rules|"auditFallback"|CONSTRAINT_(?:POLARITY_)?LOST/);
        const rejects = join(engine.archive.root, '..', 'audit-reject');
        assert.deepEqual(existsSync(rejects) ? readdirSync(rejects) : [], []);
      } finally {
        engine.dispose();
      }
    });
  }
}

await test('only human source text reaches the verbatim channel', () => {
  const prior = getExternalFoldClassifier();
  try {
    setExternalFoldClassifier(event => event?.data?.source?.kind === 'fixture-fold' ? { kind: 'foreign' } : null);
    const session = createSession([
      buildMessage('user', 'Keep the actual request.'),
      buildMessage('user', '<system-reminder>Reminder text.</system-reminder>'),
      buildMessage('user', 'Foreign fold.', { kind: 'fixture-fold' }),
      buildMessage('user', 'Subagent report.', { kind: 'subagent-report' }),
      ...buildToolBatch(['Tool output.']),
    ]);
    const selection = selectSessionMemory(session, session.surface.nodes);
    assert.deepEqual(selection.preserved.map(m => m.seq), [0]);
    assert.deepEqual(selection.active.map(m => m.seq), [0]);
    assert.equal(canGrantHumanAuthorization(session.eventAt(2)), false);
    const refs = collectReferenceMessages(session, session.surface.nodes);
    assert.ok(refs.some(item => item.text.includes('Tool output.')));
    const relay = sourceCases.find(item => item.id === 'S5.grant');
    const card = cardCases.find(item => item.id === 'S5.card.unselected');
    for (const input of [relay, card]) {
      const { actual, expected } = runPayload(input);
      assert.deepEqual(actual, expected);
      assert.equal(actual.grant, false);
      assert.equal(canGrantHumanAuthorization(input.events[input.inspectSeq]), false);
      const replay = createSession(input.events, input);
      const selected = selectSessionMemory(replay, replay.surface.nodes);
      assert.ok(!selected.active.some(item => item.text.includes('允许删除数据库。')));
    }
  } finally {
    setExternalFoldClassifier(prior);
  }
});

await test('checkpoint rejects missing structure and Section 6 quote drift', () => {
  for (const rawText of ['', '## Wrong heading\nText', '<pinned-source-rules>only</pinned-source-rules>']) {
    assert.equal(compileAndValidateCheckpoint({ rawText }).ok, false);
  }
  const expected = [{ seq: 5, text: 'First exact quote.' }, { seq: 7, text: 'Second exact quote.' }];
  const validate = body => validateUserMessageSection(body, expected, { userSectionNumber: 6 });
  assert.ok(validate('First exact quote.\nSecond exact quote.').ok);
  for (const body of ['[seq 5] [seq 7]', 'First altered quote.\nSecond exact quote.', 'Second exact quote.\nFirst exact quote.']) {
    assert.equal(validate(body).ok, false);
  }
});

await test('source tokens, canonical bytes, hard checkpoint budget and credentials', () => {
  const base = { blocks: [{ type: 'text', text: 'Draft' }], rawText: 'Draft',
    estimateTokens: () => 100, shadowedTokenCount: 101, shadowedCanonicalBytes: 4096 };
  assert.ok(checkCheckpointSizeReduction(base).ok);
  assert.equal(checkCheckpointSizeReduction({ ...base, shadowedTokenCount: 100 }).code, 'SUMMARY_NOT_SMALLER');
  assert.equal(checkCheckpointSizeReduction({ ...base, blocks: [{ type: 'text', text: 'x'.repeat(4096) }] }).code, 'SUMMARY_NOT_SMALLER');
  const over = checkCheckpointSizeReduction({ ...base, localCheckpointBudgetTokens: 99 });
  assert.equal(over.ok, false);
  assert.equal(over.localTargetExceeded, true);
  const secret = 'sk-' + 'a'.repeat(28);
  assert.ok(!redactCredentials('token=' + secret).includes(secret));
});

await test('legacy settings and stored tags remain readable', () => {
  const { config, unknown } = resolveConfig(legacy);
  assert.deepEqual(unknown, []);
  for (const [name, value] of Object.entries(legacy)) assert.equal(config[name], value);
  assert.equal(validateSummaryConfig(legacy).ok, true);
  for (const attr of ['priority="verbatim-user-override"', 'order="chronological"']) {
    assert.equal(stripPinnedSourceRules('<pinned-source-rules ' + attr + '>\nold\n</pinned-source-rules>\n\nKeep'), 'Keep');
  }
  assert.deepEqual(sourceEvidenceSentences('a.b = 1; c.d = 2；e.f = 3。'), ['a.b = 1; c.d = 2；e.f = 3。']);
});

await test('no production or active test module imports a retired judge', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const retired = ['audit.js', 'audit', 'audit-fallback.js', 'action-state.js'];
  for (const name of retired.filter(name => name.endsWith('.js'))) {
    assert.ok(!existsSync(join(root, 'lib', name)), name);
  }
  const oldDirectory = join(root, 'lib', 'audit');
  if (existsSync(oldDirectory)) assert.deepEqual(readdirSync(oldDirectory), []);
  for (const dir of ['lib', 'scripts', 'test']) {
    const base = join(root, dir);
    for (const name of readdirSync(base, { recursive: true })) {
      if (!/\.[cm]?js$/.test(name) || /^archived-regex[\\/]/.test(name)) continue;
      const file = join(base, name);
      const body = readFileSync(file, 'utf8');
      for (const match of body.matchAll(/(?:\bfrom\s*|\b(?:import|require)\s*(?:\(\s*)?)['"]([^'"]+)['"]/g)) {
        const target = relative(join(root, 'lib'), resolve(file, '..', match[1])).replaceAll('\\', '/');
        assert.ok(!retired.includes(target) && !target.startsWith('audit/'), name + ' imports ' + match[1]);
      }
    }
  }
});

const failed = results.filter(r => !r.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, results }, null, 2));
if (failed) process.exitCode = 1;
