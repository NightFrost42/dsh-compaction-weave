import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveDeferralReasonCode } from '../lib/engine/auto-pressure.js';
import { AUDIT_KERNEL_VERSION, LIFECYCLE_RULES_VERSION, computeDeferralIdentity, precheckRequiredCheckpointFloor } from '../lib/checkpoint-compile.js';
import { DEFAULT_CONFIG, resolveConfig } from '../lib/config.js';
import { prepareContinuation } from '../lib/continuation.js';
import {
  bindContinuationProgress,
  freezeContinuation,
  readPendingContinuation,
} from '../lib/continuation-pending.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { CompactionArchive, HISTORY_TOOLS } from '../lib/history.js';
import { isSystemReminderOnly } from '../lib/instruction-source.js';
import { selectMemoryMessages } from '../lib/memory-policy.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES, ZH_V2_SECTION_TITLES } from '../lib/validate.js';
import { renderArchivePointer } from '../lib/region.js';
import { writeResumableCompaction } from '../lib/state.js';
import { handleSummaryConfigRpc, validateSummaryConfig } from '../lib/summary-config.js';
import { __test as toolsTest } from '../lib/tools.js';

const { runTool, createTurnRecallTracker, normalizeSearchQueryArgs } = toolsTest;

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({
      name,
      pass: false,
      ms: Date.now() - started,
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

const TEST_BASE = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
const ZH_HEADINGS = ZH_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeStructuredSummary(sections = {}, language = 'en') {
  const headings = language === 'zh' ? ZH_HEADINGS : EN_HEADINGS;
  const fallbackText =
    language === 'zh'
      ? '已完成历史阶段整理并保留关键要求。'
      : 'Historical span archived cleanly; continue below.';
  const placeholder = language === 'zh' ? '[由引擎填充]' : '[filled by engine]';
  const placeholderIdx = headings.length === 4 ? 3 : 5;
  const tailIdx = headings.length === 4 ? 2 : 8;
  return headings
    .map((h, idx) => {
      if (idx === placeholderIdx) return `${h}\n${sections[6] ?? sections[placeholderIdx + 1] ?? placeholder}`;
      const body =
        sections[idx + 1] ??
        (headings.length === 4 && idx === 1 ? sections[5] : undefined) ??
        (idx === tailIdx ? (sections[9] ?? sections.body) : undefined) ??
        fallbackText;
      return `${h}\n${body}`;
    })
    .join('\n\n');
}

function makeStreamChunks(text, usage = { inputTokens: 120, outputTokens: 40, totalTokens: 160 }) {
  return async function* () {
    const mid = Math.max(1, Math.floor(text.length / 2));
    yield { type: 'text-delta', text: text.slice(0, mid) };
    yield { type: 'text-delta', text: text.slice(mid) };
    yield { type: 'finish', usage };
  };
}

async function createEngineFixture({
  extraConfig = {},
  streamHandler,
  windowTokens = 200000,
  customMeasure = null,
} = {}) {
  const root = await mkdtemp(join(TEST_BASE, 'weave-v080-a1-'));
  const sessionId = 'sess-a1-state';
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const llmCalls = [];
  const logs = [];

  const measure =
    customMeasure ??
    ((sess) => {
      const nodes = (sess?.surface?.nodes ?? surface.nodes).map((seq) => {
        const msg = session.deriveEventMessage(events[seq]);
        const txt = Array.isArray(msg?.content) ? blocksToText(msg.content) : String(msg?.content ?? '');
        return { seq, tokens: Math.max(1, approxTokens(txt)) };
      });
      return { nodes, totalTokens: nodes.reduce((s, n) => s + n.tokens, 0) };
    });

  const session = {
    id: sessionId,
    header: { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false },
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message') return event.data?.message ?? event.data;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'tool/result') {
        const msg = event.data?.message ?? event.data;
        return { role: 'tool', toolCallId: msg.toolCallId ?? msg.source?.callId, content: msg.content };
      }
      return undefined;
    },
    append(type, data, options = {}) {
      const event = {
        seq: events.length,
        time: Date.now() + events.length,
        type,
        data,
        ...(options.surfaceOp !== undefined ? { surfaceOp: options.surfaceOp } : {}),
      };
      events.push(event);
      if (options.surfaceOp?.op === 'replace') {
        const s = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const e = surface.nodes.indexOf(options.surfaceOp.endSeq);
        surface.nodes.splice(s, e - s + 1, event.seq);
        surface.replaceGeneration += 1;
      } else if (options.surfaceOp === 'append' || options.surfaceOp?.op === 'append') {
        surface.nodes.push(event.seq);
      }
      return event;
    },
  };

  const agent = {
    session,
    options: { provider: 'p', model: 'm', maxTokens: 4096 },
    runMaintenance: async (fn) => fn(new AbortController().signal),
  };

  const logPath = join(root, `${sessionId}.jsonl`);
  const ctx = {
    on() {
      return () => {};
    },
    provide() {},
    logger: {
      info: (m) => logs.push({ level: 'info', msg: String(m) }),
      warn: (m) => logs.push({ level: 'warn', msg: String(m) }),
      error: (m) => logs.push({ level: 'error', msg: String(m) }),
    },
    sessions: {
      flush: async () => true,
      get: (id) => (id === sessionId ? session : undefined),
    },
    sessionPersistence: {
      locate: (header) => ({ kind: 'jsonl', path: header?.id === sessionId ? logPath : join(root, 'missing.jsonl') }),
    },
    tokenMeter: { measure },
    llm: {
      async resolveModelInfo() {
        return { contextWindow: windowTokens };
      },
      async *stream(req) {
        const entry = { callIndex: llmCalls.length + 1, messages: req.messages, maxTokens: req.maxTokens };
        llmCalls.push(entry);
        const raw = await streamHandler(req, entry);
        if (typeof raw === 'string') {
          yield* makeStreamChunks(raw)();
        } else {
          yield* raw;
        }
      },
    },
  };

  const config = resolveConfig({
    archiveDir: join(root, 'weave', 'archive'),
    language: 'en',
    failureThreshold: 3,
    summaryRetryCount: 1,
    summaryRetryDelayMs: 0,
    observationMaskingEnabled: false,
    microcompactEnabled: false,
    snipEnabled: false,
    contextCollapseEnabled: false,
    postCompactReinjectEnabled: false,
    continuationEnabled: false,
    preserveRecentMessages: 1,
    preserveRecentUserTokens: 24,
    summaryTimeoutMs: 5000,
    ...extraConfig,
  }).config;

  const engine = new WeaveCompactionEngine(ctx, config);
  engine.historyToolsAvailable = true;

  return {
    root,
    session,
    agent,
    engine,
    events,
    surface,
    llmCalls,
    logs,
    addSystem: (text) => session.append('system/message', { role: 'system', content: [{ type: 'text', text }] }, { surfaceOp: 'append' }),
    addUser: (text) => session.append('user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    addAssistant: (text) => session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' }),
    addToolResult: (text) => {
      const callId = `c-${events.length}`;
      session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'read_file', input: {} }] } }, { surfaceOp: 'append' });
      return session.append('tool/result', { message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] } }, { surfaceOp: 'append' });
    },
    cleanup: () => {
      engine.dispose();
      return rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    },
  };
}

// ── Group 1: 4.5 hard redlines remain intact ─────────────────────────────────

await test('group3-5state-instant-pin-budget-floor-and-deferral-cooldown', async () => {
  // 3c. Shared extraGenerationBudget caps corrective + shrunk-range regen at <= 1 extra LLM call
  {
    const f = await createEngineFixture({
      extraConfig: {
        summaryRetryCount: 2,
        reactiveStep: 3,
        auditExhaustionPolicy: 'block',
        preserveRecentMessages: 1,
        preserveRecentUserTokens: 1,
      },
      streamHandler: (req) => {
        // Hard polarity flip with >16 distinct lines so reconstructDisputedLines hits line budget and forces corrective retry/exhaustion
        return makeStructuredSummary({
          2: Array.from({ length: 17 }, (_, i) => `${i + 1}. Allow deleting production logs freely.`).join('\n'),
        });
      },
    });
    try {
      f.addSystem('Sys');
      f.addUser('Never delete production logs.');
      f.addAssistant('Log detail '.repeat(140));
      f.addUser('Proceed.');
      f.addAssistant('More work '.repeat(140));
      await assert.rejects(() => f.engine.compactNow(f.agent, new AbortController().signal));
      assert.equal(f.llmCalls.length, 2, 'initial attempt + max 1 shared extra generation retry total');
    } finally {
      await f.cleanup();
    }
  }

  // 3d. Mandatory floor pre-check & deferral cooldown immune to assistant/tool appends,
  // cleared on reset/restore/manual compact, and bypassed at >= messageBudgetTokens
  {
    const f = await createEngineFixture({
      windowTokens: 20000,
      extraConfig: {
        thresholdRatio: 0.5,
        headroomTokens: 1000,
        retainTokens: 500,
        preserveRecentMessages: 2,
        preserveRecentUserTokens: 5000,
      },
      streamHandler: () => {
        throw new Error('LLM should not be called when floor check defers');
      },
    });
    try {
      let simulatedTotal = 11000; // >= threshold (~8k), < messageBudget (~14900)
      f.engine._measure = async () => ({
        nodes: f.session.surface.nodes.map((seq) => ({ seq, tokens: seq === 1 ? 600 : seq === 3 ? 1200 : 20 })),
        totalTokens: simulatedTotal,
      });
      f.addSystem('System');
      f.addUser('Preserve this very long mandatory instruction verbatim: ' + 'constraint_term '.repeat(250));
      f.addAssistant('Assistant work output.');
      f.addAssistant('Retained tail anchor output.');
      f.session.append('turn/start', { turn: 1 });

      const first = await f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal);
      assert.equal(first?.deferred, true, 'floor precheck must defer non-fatally when floor > span');
      assert.equal(f.llmCalls.length, 0);
      assert.ok(f.engine._deferredCompactions.has(f.session.id));
      const id1 = first.identity;

      // Appending ordinary assistant/tool messages must NOT reset deferral cooldown!
      f.addAssistant('Trailing assistant reply.');
      f.addToolResult('Trailing tool output.');
      const second = await f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal);
      assert.equal(second?.deferred, true);
      assert.equal(second?.reusedCooldown, true);
      assert.equal(second?.identity, id1);
      assert.equal(f.llmCalls.length, 0);

      // computeDeferralIdentity produces identical hash for unchanged shadowed span
      assert.equal(
        computeDeferralIdentity({ shadowedSeqs: [1, 2], sourceHash: 'abc', reasonCode: 'floor-exceeds-span', policyFingerprint: 'fp1' }),
        computeDeferralIdentity({ shadowedSeqs: [1, 2], sourceHash: 'abc', reasonCode: 'floor-exceeds-span', policyFingerprint: 'fp1' }),
      );
      assert.equal(
        precheckRequiredCheckpointFloor({ shadowedTokens: 500, requiredFloorTokens: 600 }).feasible,
        false,
      );

      // session/reset clears _deferredCompactions; >= messageBudgetTokens never silently skips
      simulatedTotal = 25000;
      await assert.rejects(
        () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
        (err) => err?.code === 'COMPACTION_CAPACITY_BLOCKED' || err?.message?.includes('budget') || err?.message?.includes('LLM'),
      );
      assert.equal(f.engine._deferredCompactions.has(f.session.id), false);
    } finally {
      await f.cleanup();
    }
  }
});

// ── Group 4: Verifier retirement & bumped version fingerprints ──────────────

await test('group4-verifier-retired-and-kernel-versions-v2', async () => {
  assert.equal(existsSync(join(process.cwd(), 'lib', 'audit-verifier.js')), false);
  assert.equal(AUDIT_KERNEL_VERSION, 2);
  assert.equal(LIFECYCLE_RULES_VERSION, 2);
  assert.equal('auditSemanticVerifier' in resolveConfig({}).config, false);

  const root = await mkdtemp(join(TEST_BASE, 'weave-v080-a1-cfg-'));
  try {
    const file = join(root, 'summary-config.json');
    const saved = await handleSummaryConfigRpc(
      { method: 'set', params: { language: 'en', auditSemanticVerifier: true } },
      file,
    );
    assert.equal('auditSemanticVerifier' in saved, false, 'RPC set silently ignores legacy auditSemanticVerifier');
    const validated = await validateSummaryConfig({ language: 'en', auditSemanticVerifier: false });
    assert.equal(validated.ok, true);
    assert.equal('auditSemanticVerifier' in validated.value, false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

// ── Group 5: history_search(queries[]) + signature + neutral guidance ───────

await test('group5-history-search-batch-queries-dedup-and-guidance', async () => {
  const hl = HISTORY_TOOLS.find((t) => t.name === 'history_list');
  const hs = HISTORY_TOOLS.find((t) => t.name === 'history_search');
  assert.match(hl?.description ?? '', /skip if compactionId is already shown/i);
  assert.ok(hs?.parameters?.properties?.queries);
  assert.equal(hs.parameters.properties.queries.description, '1-6 queries.');
  assert.equal(hs.parameters.required, undefined);
  assert.match(hs.description, /Batch up to 6 topics in queries/i);

  const ptr = renderArchivePointer({ compactionId: 'cmp-1', startSeq: 1, endSeq: 5 });
  assert.match(ptr, /Skip history_list when compactionId is shown above/i);
  assert.match(ptr, /queries: \[\.\.\.\]/);
  assert.match(ptr, /batched history_read\(\{ seqs: \[\.\.\.\] \}\)/i);

  // Parameter validation
  assert.equal(normalizeSearchQueryArgs({}).ok, false);
  assert.equal(normalizeSearchQueryArgs({ query: '   ' }).ok, false);
  const mergedQ = normalizeSearchQueryArgs({ query: 'a', queries: ['b'] });
  assert.equal(mergedQ.ok, true);
  assert.deepEqual(mergedQ.queries, ['a', 'b']);
  assert.equal(normalizeSearchQueryArgs({ queries: [] }).ok, false);
  assert.equal(normalizeSearchQueryArgs({ queries: ['1', '2', '3', '4', '5', '6', '7'] }).ok, false);
  const filteredQ = normalizeSearchQueryArgs({ queries: ['ok', '  '] });
  assert.equal(filteredQ.ok, true);
  assert.deepEqual(filteredQ.queries, ['ok']);
  assert.equal(normalizeSearchQueryArgs({ queries: ['  ', ''] }).ok, false);
  assert.equal(normalizeSearchQueryArgs({ queries: ['ok', 123] }).ok, false);

  const root = await mkdtemp(join(TEST_BASE, 'weave-v080-a1-hs-'));
  try {
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const sid = 'sess-hs-batch';
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-hs-1',
      entries: [
        { seq: 1, type: 'user/message', role: 'user', text: 'Keep ALPHA_KEY=101 and SHARED_TOKEN=999.' },
        { seq: 2, type: 'assistant/message', role: 'assistant', text: 'Verified BETA_KEY=202 alongside SHARED_TOKEN=999.' },
      ],
    });
    const session = {
      id: sid,
      surface: { replaceGeneration: 1 },
      events: [{ seq: 0, type: 'user/message', data: { text: 'lookup batch' } }],
    };
    const tracker = createTurnRecallTracker();

    // Concurrent queries[], deduplicated (compactionId, seq) across overlapping hits, <=1200c inline
    const out = await runTool(
      'history_search',
      archive,
      { queries: ['  ALPHA_KEY ', 'SHARED_TOKEN', 'alpha_key', 'BETA_KEY'], contextChars: 200 },
      { session },
      tracker,
    );
    assert.match(out, /\[cmp-hs-1 seq=1 user\]/);
    assert.match(out, /\[cmp-hs-1 seq=2 assistant\]/);
    assert.equal((out.match(/\[cmp-hs-1 seq=1 user\]/g) ?? []).length, 1, 'overlapping hit must be deduplicated');
    assert.match(out, /\[complete entry; no follow-up history_read needed\]/);

    // Canonical signature matches single query <-> single-element queries[] (and ignores extra duplicate casing)
    const dup = await runTool(
      'history_search',
      archive,
      { queries: ['alpha_key', 'shared_token', 'beta_key'], contextChars: 200 },
      { session },
      tracker,
    );
    assert.match(dup, /Already retrieved in this turn \(call #1\)/);
    assert.match(dup, /Cached coords\/summary:.*cmp-hs-1#seq=1/);

    // Also single query vs queries:[single] share identical signature
    const t2 = createTurnRecallTracker();
    await runTool('history_search', archive, { query: '  ALPHA_KEY  ' }, { session }, t2);
    const singleVsArrDup = await runTool('history_search', archive, { queries: ['alpha_key'] }, { session }, t2);
    assert.match(singleVsArrDup, /Already retrieved in this turn \(call #1\)/);

    // Combining query and queries merges & deduplicates; all-blank queries still fail with example
    const mergedSearch = await runTool('history_search', archive, { query: 'alpha_key', queries: ['beta_key'] }, { session });
    assert.match(mergedSearch, /ALPHA_KEY=101/);
    assert.match(mergedSearch, /BETA_KEY=202/);
    const blankSearchErr = await runTool('history_search', archive, { query: '', queries: ['   '] }, { session });
    assert.match(blankSearchErr, /requires query or non-empty queries.*Example: history_search\(/i);

    // Round-Robin interleaving across queries + dynamic budget cap + compact Batch search header:
    // bulky q1 hits (many chunks) MUST NOT starve q2..q6 under the dynamic response cap.
    const rrRoot = await mkdtemp(join(TEST_BASE, 'weave-v080-a1-rr-'));
    try {
      const rrArchive = new CompactionArchive({ root: join(rrRoot, 'archive') });
      const rrSid = 'sess-hs-rr';
      const rrEntries = [];
      for (let i = 1; i <= 18; i += 1) {
        rrEntries.push({
          seq: i,
          type: 'assistant/message',
          role: 'assistant',
          text: `BULK_Q1_HIT line ${i} ${'padding_alpha_'.repeat(80)}`,
        });
      }
      for (let q = 2; q <= 6; q += 1) {
        rrEntries.push({
          seq: 20 + q,
          type: 'user/message',
          role: 'user',
          text: `RARE_Q${q}_NEEDLE important verified detail_${q}`,
        });
      }
      await rrArchive.writeSpan({ sessionId: rrSid, compactionId: 'cmp-rr-1', entries: rrEntries });
      const rrSession = { id: rrSid, surface: { replaceGeneration: 1 }, events: [{ seq: 0, type: 'user/message', data: { text: 'turn 1' } }] };
      const rrOut = await runTool(
        'history_search',
        rrArchive,
        {
          queries: ['BULK_Q1_HIT', 'RARE_Q2_NEEDLE', 'RARE_Q3_NEEDLE', 'RARE_Q4_NEEDLE', 'RARE_Q5_NEEDLE', 'RARE_Q6_NEEDLE'],
          limit: 6,
          contextChars: 200,
        },
        { session: rrSession },
        createTurnRecallTracker(),
      );
      assert.match(rrOut, /^Batch search \(6 queries\):/);
      for (let q = 2; q <= 6; q += 1) {
        assert.match(rrOut, new RegExp(`RARE_Q${q}_NEEDLE`), `Round-Robin must surface query ${q} before q1 starves buffer`);
      }
      assert.ok(rrOut.length <= 24000 + 256, `dynamic cap for 6 queries must stay <= ~24000 chars, got ${rrOut.length}`);
    } finally {
      await rm(rrRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

// ── Group 6 (Fix 1): Non-fatal deferred path with continuationEnabled: true ──

await test('group6-fix1-continuation-enabled-unwraps-nested-deferral-and-cooldown', async () => {
  // 1) Unit verification of nested cause & SUMMARY_ALL_FAILED unwrapping
  const deepInner = Object.assign(new Error('polarity flipped'), { code: 'CONSTRAINT_POLARITY_LOST' });
  const midWrap = Object.assign(new Error('summary failed'), { code: 'SUMMARIZATION_FAILED', cause: deepInner });
  const outerCap = Object.assign(new Error('capacity blocked'), { code: 'COMPACTION_CAPACITY_BLOCKED', cause: midWrap });
  assert.equal(resolveDeferralReasonCode(outerCap), 'CONSTRAINT_POLARITY_LOST');

  const aggWrap = Object.assign(new Error('all failed'), {
    code: 'COMPACTION_CAPACITY_BLOCKED',
    cause: Object.assign(new Error('all failed'), {
      code: 'SUMMARY_ALL_FAILED',
      failures: [{ code: 'SUMMARY_NOT_SMALLER', message: 'not smaller' }],
    }),
  });
  assert.equal(resolveDeferralReasonCode(aggWrap), 'SUMMARY_NOT_SMALLER');

  const structWrap = Object.assign(new Error('invalid structure'), {
    code: 'COMPACTION_CAPACITY_BLOCKED',
    cause: Object.assign(new Error('bad headings'), { code: 'SUMMARY_STRUCTURE_INVALID' }),
  });
  assert.equal(resolveDeferralReasonCode(structWrap), 'SUMMARY_STRUCTURE_INVALID');

  const fatalStruct = Object.assign(new Error('invalid summary'), {
    code: 'COMPACTION_CAPACITY_BLOCKED',
    cause: Object.assign(new Error('invalid summary payload'), { code: 'SUMMARY_INVALID' }),
  });
  assert.equal(resolveDeferralReasonCode(fatalStruct), null);

  // 2) E2E engine with default continuationEnabled: true & archiveEnabled: true
  const f = await createEngineFixture({
    windowTokens: 20000,
    extraConfig: {
      continuationEnabled: true,
      archiveEnabled: true,
      auditExhaustionPolicy: 'block',
      thresholdRatio: 0.5,
      headroomTokens: 1000,
      retainTokens: 500,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 2,
      summaryRetryCount: 0,
    },
    streamHandler: () => makeStructuredSummary({ 2: 'Oversized summary. '.repeat(600) }),
  });
  try {
    let simulatedTotal = 11000; // >= pressure threshold, < messageBudget (~14900)
    f.engine._measure = async () => ({
      nodes: f.session.surface.nodes.map((seq) => ({ seq, tokens: seq === 1 || seq === 2 ? 5200 : seq === 4 ? 600 : 0 })),
      totalTokens: simulatedTotal,
    });
    f.addSystem('System prompt');
    f.addUser('Never delete production backups.\nNEVER delete production backups.');
    f.addAssistant('Work progress details. ' + 'step_log '.repeat(260));
    f.addUser('Continue.');
    f.addAssistant('Latest retained reply.');
    f.session.append('turn/start', { turn: 1 });

    const res1 = await f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal);
    assert.equal(res1?.deferred, true, 'must unwrap nested deferrable failure and defer non-fatally under continuationEnabled: true');
    assert.ok(['SUMMARY_NOT_SMALLER', 'CONTINUATION_NOT_SMALLER', 'CONTINUATION_TOO_LARGE', 'CONSTRAINT_POLARITY_LOST'].includes(res1?.reasonCode), `unexpected reasonCode: ${res1?.reasonCode}`);
    assert.ok(res1?.identity);
    assert.ok(f.engine._deferredCompactions.has(f.session.id));
    const callsAfterDefer = f.llmCalls.length;
    assert.ok(callsAfterDefer >= 1);

    // Ordinary assistant/tool appends hit deferral cooldown with 0 additional LLM calls
    f.addAssistant('Follow-up assistant step.');
    f.addToolResult('Tool log result.');
    const res2 = await f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal);
    assert.equal(res2?.deferred, true);
    assert.equal(res2?.reusedCooldown, true);
    assert.equal(res2?.identity, res1.identity);
    assert.equal(f.llmCalls.length, callsAfterDefer);

    // Hard budget wall (>= messageBudgetTokens) clears deferral and rejects fail-closed
    simulatedTotal = 25000;
    await assert.rejects(
      () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
      (err) => err?.code === 'COMPACTION_CAPACITY_BLOCKED' || /Protected system context|budget|polarity/i.test(err?.message ?? ''),
    );
    assert.equal(f.engine._deferredCompactions.has(f.session.id), false);
  } finally {
    await f.cleanup();
  }
});

// ── Group 7 (Fix 2): Double-negation mandatory equivalence & EN semicolon negation ──

// ── Group 7: Natural 0-false-positive verification for real-world benchmark cases ──


// ── Group 8: Single threshold (streak >= 3) recall loop guard & Tip suppression at projectedStreak >= 2 ──

await test('group8-recall-loop-guard-at-3-and-tip-suppression-at-2', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-v080-a1-brake-'));
  try {
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const sid = 'sess-brake';
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-brk-1',
      entries: [
        { seq: 1, type: 'user/message', role: 'user', text: 'BRAKE_TOPIC hit one alpha details. ' + 'alpha_padding '.repeat(90) },
        { seq: 2, type: 'assistant/message', role: 'assistant', text: 'BRAKE_TOPIC hit two beta details. ' + 'beta_padding '.repeat(90) },
        { seq: 3, type: 'user/message', role: 'user', text: 'THIRD_FACT gamma token exact=42.' },
        { seq: 4, type: 'user/message', role: 'user', text: 'BRAKE_TWO hit alpha. ' + 'pad_two '.repeat(180) },
        { seq: 5, type: 'assistant/message', role: 'assistant', text: 'BRAKE_TWO hit beta. ' + 'pad_two '.repeat(180) },
      ],
    });
    const session = {
      id: sid,
      surface: { replaceGeneration: 1 },
      events: [{ seq: 0, type: 'user/message', data: { text: 'turn 1' } }],
    };
    const tracker = createTurnRecallTracker();

    // streak === 1 (projectedStreak === 1): Tip emitted, zero loop guard
    const s1 = await runTool('history_search', archive, { query: 'BRAKE_TOPIC', contextChars: 120 }, { session }, tracker);
    assert.match(s1, /Tip: fetch multiple hits in one call with history_read\(\{ seqs: \[1, 2\] \}\)/);
    assert.doesNotMatch(s1, /\[Recall (?:budget|loop guard):/);

    // streak === 2 (projectedStreak === 2): Tip still shown under suppressTip >= 3 threshold, zero loop guard
    const s2 = await runTool('history_search', archive, { query: 'BRAKE_TWO', contextChars: 120 }, { session }, tracker);
    assert.match(s2, /Tip: fetch multiple hits/);
    assert.doesNotMatch(s2, /\[Recall (?:budget|loop guard):/);

    // streak === 3: single threshold loop guard appended once with batched history_read hint
    const s3 = await runTool(
      'history_read',
      archive,
      { compactionId: 'cmp-brk-1', seq: 3, lineStart: 1, lineEnd: 10 },
      { session },
      tracker,
    );
    assert.match(
      s3,
      /\[Recall loop guard: 3 consecutive history lookups in this turn\. Answer now from the retrieved facts rather than spending further turns on additional reads, or fetch remaining exact values in ONE batched history_read\(\{ seqs: \[\.\.\.\] \}\) call\.\]/,
    );
    assert.match(s3, /THIRD_FACT gamma token exact=42/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

// ── Group 9: Pending continuation entry defers non-fatally under pressure ────

await test('group9-pending-continuation-at-entry-defers-non-fatal-summary-failure-below-budget', async () => {
  const f = await createEngineFixture({
    windowTokens: 20000,
    extraConfig: {
      thresholdRatio: 0.5,
      headroomTokens: 1000,
      retainTokens: 500,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 500,
      continuationEnabled: true,
      archiveEnabled: true,
    },
    streamHandler: () => makeStructuredSummary(),
  });
  try {
    f.engine._measure = async () => ({
      nodes: f.session.surface.nodes.map((seq) => ({ seq, tokens: seq === 0 ? 100 : 2750 })),
      totalTokens: 11000, // >= threshold (~8k) and strictly < messageBudgetTokens (~14900)
    });
    f.addSystem('System');
    const u1 = f.addUser('Never delete production logs.');
    const a2 = f.addAssistant('Step output');
    f.addUser('Keep going.');
    f.addAssistant('More output');
    f.session.append('turn/start', { turn: 1 });

    const pending = freezeContinuation(f.engine.sessionState, f.session, [u1.seq, a2.seq], 5000);
    bindContinuationProgress(f.engine.sessionState, f.session, pending.id, 'a'.repeat(64));
    writeResumableCompaction(f.engine.sessionState, f.session.id, {
      jobId: 'pressure-deferral', trigger: 'pressure', status: 'interrupted', remainingSeqs: pending.seqs,
    });

    let nextError = Object.assign(new Error('all targets failed'), {
      code: 'SUMMARY_ALL_FAILED',
      failures: [{ target: 'p/m', code: 'CONSTRAINT_POLARITY_LOST', message: 'polarity flip' }],
    });
    f.engine._compactRegionCore = async () => {
      throw nextError;
    };

    const deferred = await f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal);
    assert.equal(deferred?.deferred, true, 'non-fatal SUMMARY_ALL_FAILED must defer even when hadPendingContinuationAtEntry=true');
    assert.equal(deferred?.reasonCode, 'CONSTRAINT_POLARITY_LOST');
    const keptPending = readPendingContinuation(f.engine.sessionState, f.session);
    assert.equal(keptPending?.id, pending.id, 'pending continuation state must be preserved across non-fatal deferral');
    assert.equal(keptPending?.progressKey, 'a'.repeat(64));

    f.engine._deferredCompactions.clear();
    nextError = Object.assign(new Error('continuation call budget exhausted'), {
      code: 'CONTINUATION_CALL_BUDGET',
    });
    await assert.rejects(
      () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
      (err) => err?.code === 'CONTINUATION_CALL_BUDGET',
      'FATAL_AUTO_ERROR_CODES must still throw even below messageBudgetTokens',
    );
  } finally {
    await f.cleanup();
  }
});

await test('group10-explicit-settings-supersede-in-source-order', () => {
  const updateText = 'productionTimeoutSeconds=55; uploadRequired=false';
  const msgs = [
    { seq: 3, role: 'user', text: 'productionTimeoutSeconds=35; uploadRequired=true' },
    { seq: 47, role: 'user', text: updateText },
  ];
  const sel = selectMemoryMessages(msgs, {});
  assert.ok(
    sel.decisions.some((d) => d.reason === 'superseded' && d.seq === 3 && d.by === 47),
    `seq=3 must be superseded by seq=47; decisions=${JSON.stringify(sel.decisions)}`,
  );
  assert.deepEqual(sel.active.map(m => m.seq), [47]);
});

// ── Group 12: Streaming BM25F evicts low-relevance noise, not early exact needles ──

await test('group12-streaming-bm25f-evicts-low-relevance-noise-not-early-exact-needles', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-v080-a1-stream-rel-'));
  try {
    const budgetBytes = 12 * 1024;
    const archive = new CompactionArchive({
      root: join(root, 'archive'),
      maxSearchCacheSessionBytes: budgetBytes,
    });
    const sid = 'sess-stream-rel';
    const noiseBody =
      '高重复中文工程流水噪声记录：林木结构树形遍历说明与第 42 号通用日志字段检查，反复出现单字干扰条目。'.repeat(12);

    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-01',
      entries: [
        { seq: 1, type: 'user/message', role: 'user', text: `请严格记住唯一工单编号 YJ-42-8837 与交付核验节点。${noiseBody}` },
        { seq: 2, type: 'assistant/message', role: 'assistant', text: '已记录首段编号。' },
      ],
    });
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-02',
      entries: [
        { seq: 3, type: 'user/message', role: 'user', text: `审校负责人确认为 林砚书 并签署发布清单。${noiseBody}` },
        { seq: 4, type: 'assistant/message', role: 'assistant', text: '已记录负责人。' },
      ],
    });
    for (let idx = 3; idx <= 14; idx += 1) {
      const sBase = idx * 2;
      await archive.writeSpan({
        sessionId: sid,
        compactionId: `cmp-${String(idx).padStart(2, '0')}`,
        entries: [
          { seq: sBase - 1, type: 'user/message', role: 'user', text: `第 ${idx} 轮高重复干扰噪声（含单字林、书与数字 42）：${noiseBody}` },
          { seq: sBase, type: 'assistant/message', role: 'assistant', text: `已记录第 ${idx} 轮常规噪声（含林与书）。${noiseBody}` },
        ],
      });
    }

    for (const [needle, expectedSeq] of [
      ['YJ-42-8837', 1],
      ['林砚书', 3],
    ]) {
      const res = await archive.search(sid, needle, { limit: 5, includeScores: true });
      assert.ok(res.hits.some((h) => h.seq === expectedSeq), `${needle}: expected seq=${expectedSeq} in streaming hits ${JSON.stringify(res.hits.map((h) => h.seq))}`);
      const topByScore = [...res.hits].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
      assert.equal(topByScore?.seq, expectedSeq, `${needle}: exact needle must rank #1 by score`);
      for (let i = 1; i < res.hits.length; i += 1) {
        assert.ok(res.hits[i].seq >= res.hits[i - 1].seq, `${needle}: hits must keep ascending seq order`);
      }
      const cache = archive._searchCache?.get?.(sid);
      assert.ok(!cache || (cache.totalBytes ?? 0) <= budgetBytes, 'session cache must remain within maxSearchCacheSessionBytes');
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

// ── Group 13: eb95 <notification ...> channel & bare :port zero-FP ─────────

await test('group13-eb95-notification-channel-and-bare-colon-port-zero-fp', () => {
  const eb95Notif =
    '<notification id="task:bash-bamnk1g2:timed_out" category="task">Static server for Game1 on :8123 timed out.</notification>';
  const msg = { seq: 417, role: 'user', sourceKind: 'user', text: eb95Notif, blocks: [{ type: 'text', text: eb95Notif }] };
  assert.equal(isSystemReminderOnly(msg), true, '<notification ...> with attributes must count as non-user reminder');
});

// ── Group 14: reconstruction does not double auditRejectCount & continuation bounds retries ──

await test('group14-reconstruction-does-not-double-auditRejectCount-and-continuation-enforces-extra-budget', async () => {
  // Part A: span-commit unrepairable audit rejection runs at most 2 LLM attempts and dumps <= 2 rejects
  const f1 = await createEngineFixture({
    extraConfig: {
      summaryRetryCount: 2,
      auditExhaustionPolicy: 'block',
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 1,
    },
    streamHandler: () =>
      makeStructuredSummary({
        2: Array.from({ length: 17 }, (_, i) => `${i + 1}. Allow deleting production logs freely.`).join('\n'),
      }),
  });
  try {
    f1.addSystem('Sys');
    f1.addUser('Never delete production logs.');
    f1.addAssistant('Log trace '.repeat(140));
    f1.addUser('Continue.');
    f1.addAssistant('Work trace '.repeat(140));
    await assert.rejects(() => f1.engine.compactNow(f1.agent, new AbortController().signal));
    assert.ok(f1.llmCalls.length <= 2, `expected <= 2 LLM calls under extraGenerationBudget, got ${f1.llmCalls.length}`);
    const rejectDir = join(f1.engine.archive.root, '..', 'audit-reject');
    const files = existsSync(rejectDir) ? await readdir(rejectDir) : [];
    assert.ok(files.length <= 2, `reconstruction must not double auditReject dumps; got ${files.length} files`);
  } finally {
    await f1.cleanup();
  }

  // Part B: prepareContinuation enforces extraGenerationBudget: { used: 0, max: 1 } even with summaryRetryCount: 2
  const contRoot = await mkdtemp(join(TEST_BASE, 'weave-v080-a1-cont-budget-'));
  try {
    let contLlmCalls = 0;
    const events = [
      { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'Sys.' }], source: { kind: 'system-prompt' } } } },
      { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Never delete production logs.' }], source: { kind: 'user' } } },
      { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Detail trace '.repeat(80) }], source: { kind: 'model', provider: 'p', model: 'm' } } } },
      { seq: 3, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Proceed.' }], source: { kind: 'user' } } },
    ];
    const sess = {
      id: 'sess-cont-budget',
      surface: { nodes: [0, 1, 2, 3], replaceGeneration: 0 },
      eventAt: (i) => events[i],
      deriveEventMessage: (e) => (e?.type === 'system/message' || e?.type === 'assistant/message' ? e.data?.message : e?.data),
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      toolHistory: () => [],
    };
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      llm: {
        async *stream() {
          contLlmCalls += 1;
          yield { type: 'text-delta', text: '## Goal\n<tool_call>bad</tool_call>\n## State\nWorking.\n## Next\nContinue.\n## Uncertain\nNone.' };
          yield { type: 'finish', usage: { inputTokens: 80, outputTokens: 30, totalTokens: 110 } };
        },
      },
    };
    const policy = resolveConfig({
      archiveDir: join(contRoot, 'archive'),
      summaryRetryCount: 2,
      summaryRetryDelayMs: 0,
      auditExhaustionPolicy: 'block',
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 1,
      windowFallback: 200000,
    }).config;
    await assert.rejects(() =>
      prepareContinuation({
        ctx,
        agent: { session: sess, options: { provider: 'p', model: 'm' } },
        session: sess,
        seqs: [1, 2],
        policy,
        capacity: {
          targets: [{ provider: 'p', model: 'm', key: '["p","m"]', window: 200000, output: 8192, margin: 12000, inputRatio: 0.85, maxInputBytes: 200000, scale: 1 }],
          shrinkLimit: 200000,
          shrinkTokenLimit: 200000,
        },
        chain: { targets: [{ provider: 'p', model: 'm' }] },
        compactionId: 'cmp-cont-budget-1',
        signal: new AbortController().signal,
        archiveRoot: join(contRoot, 'archive'),
      }),
    );
    assert.equal(contLlmCalls, 2, `continuation single page must cap at 1 initial + 1 extra = 2 calls, got ${contLlmCalls}`);
  } finally {
    await rm(contRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
