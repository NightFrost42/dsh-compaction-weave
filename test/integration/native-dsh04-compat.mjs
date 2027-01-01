import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { StockTransactionAdapter } from '../../lib/transaction.js';
import { createWeaveRuntime } from '../../lib/index-runtime.js';
import { runPreCompactHooks, PRE_COMPACT_EVENT } from '../../lib/hooks.js';
import { hasNonOfficialCompactionEngine, renameOfficialRows } from '../../lib/index-config-patch.js';
import { apply as applyCompactCommand } from '../../lib/command-compact.js';

const modules = process.env.DSH_TEST_NODE_MODULES;
const load = (file) => import(pathToFileURL(path.join(modules, file)));
const pkgInfo = JSON.parse(fs.readFileSync(path.join(modules, '@deepseek-ai/dsh-session/package.json'), 'utf8'));
const hostVersion = pkgInfo.version;
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../..');

function isAtLeast040(version) {
  if (typeof version !== 'string') return false;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return false;
  const maj = Number(m[1]);
  const min = Number(m[2]);
  return maj > 0 || min >= 4;
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
    process.exitCode = 1;
  }
}

const supports040 =
  isAtLeast040(hostVersion) &&
  fs.existsSync(path.join(modules, '@deepseek-ai/dsh-agent-loop/lib/index.js')) &&
  fs.existsSync(path.join(modules, '@deepseek-ai/dsh-tool-registry-native/lib/index.js'));

if (!supports040) {
  await test('dsh04-compat-skipped-on-pre-040-host', async () => {
    assert.equal(isAtLeast040(hostVersion), false);
  });
} else {
  const { Context } = await load('@deepseek-ai/cordis/lib/index.js');
  const {
    default: LlmRuntime,
    LlmAdapter,
    LlmError,
    CONTEXT_WINDOW_EXCEEDED_CODE,
    createSystemMessage,
    createAssistantMessage,
    createUserMessage,
  } = await load('@deepseek-ai/dsh-llm/lib/index.js');
  const { SessionStore } = await load('@deepseek-ai/dsh-session-store/lib/index.js');
  const { PersistedSessionDataService } = await load('@deepseek-ai/dsh-session-data-persisted/lib/index.js');
  const jsonlP = await load('@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js');
  const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection/lib/index.js');
  const { TokenMeter } = await load('@deepseek-ai/dsh-token-meter/lib/index.js');
  const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt/lib/index.js');
  const { ToolsService, ToolRegistryUnavailableError } = await load('@deepseek-ai/dsh-tools/lib/index.js');
  const toolRegistryNative = await load('@deepseek-ai/dsh-tool-registry-native/lib/index.js');
  const { AgentRegistry } = await load('@deepseek-ai/dsh-agent/lib/index.js');
  const { AgentLoop } = await load('@deepseek-ai/dsh-agent-loop/lib/index.js');
  const gatePlugin = await import(pathToFileURL(path.join(repoRoot, 'lib/index.js')).href);
  const enginePlugin = await import(pathToFileURL(path.join(repoRoot, 'lib/engine-entry.js')).href);

  const summaryPayload = (tag) =>
    [
      '<weave_s1>',
      `Keep port=8443 and timeout=42s (${tag}).`,
      '</weave_s1>',
      '<weave_s2>',
      `Verified historical baseline (${tag}).`,
      '</weave_s2>',
      '<weave_s3>',
      'Next: answer user directly after compaction.',
      '</weave_s3>',
    ].join('\n');

  async function* emitFinishStream(text, finishReason = { kind: 'stop' }) {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 80 } };
    yield { type: 'finish', reason: finishReason };
  }

  async function bootDsh04Runtime({ workDir, adapter, mountNativeRegistry = true, engineConfig = {} }) {
    const ctx = new Context();
    await ctx.plugin(SessionStore).await();
    await ctx.plugin(PersistedSessionDataService).await();
    await ctx.plugin(jsonlP, { root: path.join(workDir, 'sessions'), compression: 'none' }).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(TokenMeter).await();
    await ctx.plugin(SystemPrompt).await();
    await ctx.plugin(ToolsService).await();
    if (mountNativeRegistry) {
      await ctx.plugin(toolRegistryNative, {}).await();
    }
    await ctx.plugin(AgentRegistry).await();
    await ctx.plugin(LlmRuntime).await();
    ctx.llm.registerAdapter(['p'], adapter);
    await ctx.plugin({
      name: 'dsh04-test-sys',
      inject: ['systemPrompt'],
      apply(h) {
        h.systemPrompt.section({ name: 'base', order: 10, text: () => 'Engineering assistant.' });
      },
    }).await();
    await ctx.plugin(AgentLoop, {}).await();
    await ctx.plugin(gatePlugin, { mode: 'replace', engine: {}, storageDir: path.join(workDir, 'weave-state') }).await();
    await ctx.plugin(enginePlugin, {
      auto: true,
      thresholdRatio: 0.99,
      retainTokens: 512,
      preserveRecentMessages: 2,
      preserveRecentUserTokens: 800,
      archiveDir: path.join(workDir, 'weave-archive'),
      stateDir: path.join(workDir, 'weave-state'),
      language: 'en',
      sessionMemoryMode: 'off',
      observationMaskingEnabled: false,
      diskLivenessCheck: false,
      auditEnabled: false,
      summaryRetryCount: 0,
      summaryRetryDelayMs: 0,
      ...engineConfig,
    }).await();
    return ctx;
  }

  await test('dsh04-request-finish-error-context-window-exceeded-e2e', async () => {
    const baseTmp = process.env.WEAVE_TEST_ROOT ?? os.tmpdir();
    const workDir = fs.mkdtempSync(path.join(baseTmp, 'weave-dsh04-err-'));
    const prevHome = process.env.DSH_HOME;
    process.env.DSH_HOME = path.join(workDir, 'dsh-home');
    let ctx;
    try {
      let mainCalls = 0;
      let summaryCalls = 0;
      class OverflowAdapter extends LlmAdapter {
        async resolveModel(provider, model) {
          return { provider, id: model, name: model, context: { contextWindow: 64000 }, defaultMaxTokens: 4096 };
        }
        async *stream(req) {
          const lastText = JSON.stringify(req.messages?.at(-1)?.content ?? '');
          if (lastText.includes('Active Constraints and Parameters') || lastText.includes('<weave_s1>')) {
            summaryCalls += 1;
            yield* emitFinishStream(summaryPayload('overflow-error'));
            return;
          }
          mainCalls += 1;
          if (mainCalls === 3) {
            throw new LlmError('maximum context length exceeded', CONTEXT_WINDOW_EXCEEDED_CODE);
          }
          yield* emitFinishStream(`Main reply #${mainCalls}: ` + 'verified_record '.repeat(260));
        }
      }
      ctx = await bootDsh04Runtime({ workDir, adapter: new OverflowAdapter() });
      const handle = await ctx.agents.create({
        sessionId: 'dsh04-err-' + randomUUID(),
        agentOptions: { provider: 'p', model: 'm' },
      });
      const agent = handle.agent;
      for (let i = 1; i <= 3; i += 1) {
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: `Turn ${i}: keep port=8443 and timeout=42s. ` + 'context_block '.repeat(220) }],
          source: { kind: 'user' },
        }));
        await agent.whenIdle();
      }
      assert.equal(mainCalls, 4, '3rd request overflows and retries as 4th call after compaction');
      assert.ok(summaryCalls >= 1, 'compaction summary must run during request-finish error recovery');
      const events = agent.session.snapshotEvents();
      assert.ok(events.some((e) => e.type === 'compaction/summary'), 'compaction/summary committed');
      assert.ok(events.some((e) => e.type === 'assistant/attempt'), 'failed attempt recorded');
      const lastMsg = agent.session.deriveEventMessage(agent.session.eventAt(agent.session.surface.nodes.at(-1)));
      assert.ok(JSON.stringify(lastMsg?.content ?? '').includes('Main reply #4'), 'retried reply landed');
    } finally {
      if (ctx) await ctx.fiber.dispose();
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  await test('dsh04-request-finish-lowered-max-tokens-beforeResend-ordering-and-plain-max-tokens-passthrough', async () => {
    const baseTmp = process.env.WEAVE_TEST_ROOT ?? os.tmpdir();
    const workDir = fs.mkdtempSync(path.join(baseTmp, 'weave-dsh04-maxtok-'));
    const prevHome = process.env.DSH_HOME;
    process.env.DSH_HOME = path.join(workDir, 'dsh-home');
    let ctx1;
    let ctx2;
    try {
      // (a) Lowered maxTokens (reason: { kind: 'max-tokens', maxTokens: 1024 }) -> assistant/attempt MUST precede compaction/*
      let mainCalls = 0;
      let summaryCalls = 0;
      class LoweredMaxTokensAdapter extends LlmAdapter {
        async resolveModel(provider, model) {
          return { provider, id: model, name: model, context: { contextWindow: 64000 }, defaultMaxTokens: 4096 };
        }
        async *stream(req) {
          const lastText = JSON.stringify(req.messages?.at(-1)?.content ?? '');
          if (lastText.includes('Active Constraints and Parameters') || lastText.includes('<weave_s1>')) {
            summaryCalls += 1;
            yield* emitFinishStream(summaryPayload('lowered-max-tokens'));
            return;
          }
          mainCalls += 1;
          if (mainCalls === 3) {
            yield* emitFinishStream('Truncated partial reply...', { kind: 'max-tokens', maxTokens: 1024 });
            return;
          }
          yield* emitFinishStream(`Recovered reply #${mainCalls}: ` + 'analysis_body '.repeat(260));
        }
      }
      ctx1 = await bootDsh04Runtime({ workDir: path.join(workDir, 'lowered'), adapter: new LoweredMaxTokensAdapter() });
      const h1 = await ctx1.agents.create({
        sessionId: 'dsh04-maxtok-' + randomUUID(),
        agentOptions: { provider: 'p', model: 'm' },
      });
      const agent1 = h1.agent;
      for (let i = 1; i <= 3; i += 1) {
        agent1.followup(createUserMessage({
          content: [{ type: 'text', text: `Turn ${i}: keep port=8443 and timeout=42s. ` + 'payload_segment '.repeat(220) }],
          source: { kind: 'user' },
        }));
        await agent1.whenIdle();
      }
      assert.equal(mainCalls, 4, 'lowered max-tokens must trigger compaction in beforeResend and retry as 4th call');
      assert.ok(summaryCalls >= 1, 'compaction summary must execute during beforeResend');
      const events = agent1.session.snapshotEvents();
      const attemptEv = events.find((e) => e.type === 'assistant/attempt');
      const cmpStart = events.find((e) => e.type === 'compaction/start');
      const cmpSummary = events.find((e) => e.type === 'compaction/summary');
      const cmpEnd = events.find((e) => e.type === 'compaction/end');
      assert.ok(attemptEv && cmpStart && cmpSummary && cmpEnd, 'expected assistant/attempt and full compaction/* triple');
      assert.ok(
        attemptEv.seq < cmpStart.seq && cmpStart.seq < cmpSummary.seq && cmpSummary.seq < cmpEnd.seq,
        `assistant/attempt (seq=${attemptEv.seq}) must strictly precede compaction/* (start=${cmpStart.seq}, summary=${cmpSummary.seq}, end=${cmpEnd.seq})`,
      );
      const lastMsg = agent1.session.deriveEventMessage(agent1.session.eventAt(agent1.session.surface.nodes.at(-1)));
      assert.ok(JSON.stringify(lastMsg?.content ?? '').includes('Recovered reply #4'), 'retried response succeeded');

      // (b) Plain max-tokens WITHOUT numeric reason.maxTokens must pass through without retry or compaction
      let plainCalls = 0;
      let plainSummaryCalls = 0;
      class PlainMaxTokensAdapter extends LlmAdapter {
        async resolveModel(provider, model) {
          return { provider, id: model, name: model, context: { contextWindow: 64000 }, defaultMaxTokens: 4096 };
        }
        async *stream(req) {
          const lastText = JSON.stringify(req.messages?.at(-1)?.content ?? '');
          if (lastText.includes('Active Constraints and Parameters') || lastText.includes('<weave_s1>')) {
            plainSummaryCalls += 1;
            yield* emitFinishStream(summaryPayload('unexpected'));
            return;
          }
          plainCalls += 1;
          if (plainCalls === 2) {
            yield* emitFinishStream('Plain max-tokens output without lowered cap.', { kind: 'max-tokens' });
            return;
          }
          yield* emitFinishStream('Initial turn output. '.repeat(220));
        }
      }
      ctx2 = await bootDsh04Runtime({ workDir: path.join(workDir, 'plain'), adapter: new PlainMaxTokensAdapter() });
      const h2 = await ctx2.agents.create({
        sessionId: 'dsh04-plain-' + randomUUID(),
        agentOptions: { provider: 'p', model: 'm' },
      });
      const agent2 = h2.agent;
      for (let i = 1; i <= 2; i += 1) {
        agent2.followup(createUserMessage({
          content: [{ type: 'text', text: `Plain turn ${i}: ` + 'work_item '.repeat(200) }],
          source: { kind: 'user' },
        }));
        await agent2.whenIdle();
      }
      assert.equal(plainCalls, 2, 'plain max-tokens without numeric maxTokens must not retry');
      assert.equal(plainSummaryCalls, 0, 'plain max-tokens must not trigger compaction');
      assert.equal(agent2.session.snapshotEvents().some((e) => e.type === 'compaction/summary'), false);
    } finally {
      if (ctx1) await ctx1.fiber.dispose();
      if (ctx2) await ctx2.fiber.dispose();
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  await test('dsh04-cordis43-native-registry-rootless-degradation-and-flush-notification', async () => {
    const baseTmp = process.env.WEAVE_TEST_ROOT ?? os.tmpdir();
    const workDir = fs.mkdtempSync(path.join(baseTmp, 'weave-dsh04-tools-'));
    const prevHome = process.env.DSH_HOME;
    process.env.DSH_HOME = path.join(workDir, 'dsh-home');
    let ctxNative;
    let ctxRootless;
    try {
      class SimpleAdapter extends LlmAdapter {
        async resolveModel(provider, model) {
          return { provider, id: model, name: model, context: { contextWindow: 64000 }, defaultMaxTokens: 4096 };
        }
        async *stream(req) {
          const lastText = JSON.stringify(req.messages?.at(-1)?.content ?? '');
          if (lastText.includes('Active Constraints and Parameters') || lastText.includes('<weave_s1>')) {
            yield* emitFinishStream(summaryPayload('tools-check'));
            return;
          }
          yield* emitFinishStream('Turn reply. '.repeat(200));
        }
      }

      // (a) NativeToolRegistry mounted + session-persistence/flush listener on atomic StockTransactionAdapter commit
      ctxNative = await bootDsh04Runtime({
        workDir: path.join(workDir, 'native'),
        adapter: new SimpleAdapter(),
        mountNativeRegistry: true,
        engineConfig: { manualRetainTokens: 0 },
      });
      const flushedIds = [];
      ctxNative.on('session-persistence/flush', (ids) => {
        if (Array.isArray(ids)) flushedIds.push(...ids);
        else if (typeof ids === 'string') flushedIds.push(ids);
      });
      const txAdapter = new StockTransactionAdapter(ctxNative.sessionPersistence, ctxNative.sessions, ctxNative.logger);
      ctxNative.compaction.transactionAdapter = txAdapter;

      const nativeHandle = await ctxNative.agents.create({
        sessionId: 'dsh04-native-' + randomUUID(),
        agentOptions: { provider: 'p', model: 'm' },
      });
      assert.equal(ctxNative.compaction.historyToolsAvailableFor(nativeHandle.agent), true);
      for (let i = 1; i <= 2; i += 1) {
        nativeHandle.agent.followup(createUserMessage({
          content: [{ type: 'text', text: `Native turn ${i}: keep port=8443. ` + 'detail_line '.repeat(220) }],
          source: { kind: 'user' },
        }));
        await nativeHandle.agent.whenIdle();
      }
      flushedIds.length = 0;
      const cmpRes = await ctxNative.compaction.compactNow(nativeHandle.agent, new AbortController().signal);
      assert.ok(cmpRes?.compactionId, 'compactNow with StockTransactionAdapter on 0.4.0-rc.1 must commit');
      const deadline = Date.now() + 500;
      while (!flushedIds.includes(nativeHandle.agent.session.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(
        flushedIds.includes(nativeHandle.agent.session.id),
        'atomic commit must notify session-persistence/flush subscribers via backend.notifyFlushed',
      );
      txAdapter.dispose();

      // (b) ToolsService mounted WITHOUT NativeToolRegistry -> ToolRegistryUnavailableError degrades gracefully
      ctxRootless = await bootDsh04Runtime({
        workDir: path.join(workDir, 'rootless'),
        adapter: new SimpleAdapter(),
        mountNativeRegistry: false,
        engineConfig: { manualRetainTokens: 0, proactiveEnabled: true },
      });
      const rootlessHandle = await ctxRootless.agents.create({
        sessionId: 'dsh04-rootless-' + randomUUID(),
        agentOptions: { provider: 'p', model: 'm' },
      });
      assert.throws(
        () => ctxRootless.tools.getAll(rootlessHandle.agent),
        (err) => err instanceof ToolRegistryUnavailableError || err?.name === 'ToolRegistryUnavailableError',
        'sanity: rootless dsh-tools@0.4 throws ToolRegistryUnavailableError',
      );
      assert.equal(
        ctxRootless.compaction.historyToolsAvailableFor(rootlessHandle.agent),
        false,
        'historyToolsAvailableFor must catch ToolRegistryUnavailableError and return false',
      );
      // Seed compactable turns directly on session (without AgentLoop calling ctx.tools.getAll)
      const rootlessSession = rootlessHandle.agent.session;
      rootlessSession.append(
        'system/message',
        { turn: 1, step: 1, message: createSystemMessage('System.') },
        { surfaceOp: 'append' },
      );
      for (let i = 1; i <= 3; i += 1) {
        rootlessSession.append(
          'user/message',
          createUserMessage({ content: [{ type: 'text', text: `Rootless turn ${i}: keep port=8443.` }], source: { kind: 'user' } }),
          { surfaceOp: 'append' },
        );
        rootlessSession.append('step/start', { turn: i, step: 1 });
        rootlessSession.append(
          'assistant/message',
          {
            turn: i,
            step: 1,
            stream: [],
            message: createAssistantMessage({
              content: [{ type: 'text', text: `Assistant analysis turn ${i}. `.repeat(600) }],
              source: { provider: 'p', model: 'm' },
            }),
          },
          { surfaceOp: 'append' },
        );
        rootlessSession.append('step/end', { turn: i, step: 1 });
      }
      const rootlessCmp = await ctxRootless.compaction.compactNow(rootlessHandle.agent, new AbortController().signal);
      assert.ok(rootlessCmp?.compactionId, `compaction must succeed cleanly when tool registry is unavailable (got ${JSON.stringify(rootlessCmp)})`);
    } finally {
      if (ctxNative) await ctxNative.fiber.dispose();
      if (ctxRootless) await ctxRootless.fiber.dispose();
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  const hasCordisUse = (() => {
    try { return typeof new Context().use === 'function'; } catch { return false; }
  })();

  if (!hasCordisUse) {
    await test('dsh041-cordis431-compat-skipped-on-pre-041-host', async () => {
      assert.equal(hasCordisUse, false);
    });
  } else {
    await test('dsh041-cordis431-ctx-use-hooks-command-and-patch-compat', async () => {
      const baseTmp = process.env.WEAVE_TEST_ROOT ?? os.tmpdir();
      const workDir = fs.mkdtempSync(path.join(baseTmp, 'weave-dsh041-'));
      const prevHome = process.env.DSH_HOME;
      process.env.DSH_HOME = workDir;
      let ctx = null;
      let hookCtx = null;
      let cmdCtx = null;
      let rt = null;
      try {
        // (a) Mount gate + engine via Cordis 4.3.1+ ctx.use and verify fiber lifecycle without FiberError.
        ctx = new Context();
        await ctx.use(SessionStore).await();
        await ctx.use(PersistedSessionDataService).await();
        await ctx.use(jsonlP, { root: path.join(workDir, 'sessions'), compression: 'none' }).await();
        await ctx.use(SessionProjectionRegistry).await();
        await ctx.use(TokenMeter).await();
        await ctx.use(SystemPrompt).await();
        await ctx.use(ToolsService).await();
        await ctx.use(AgentRegistry).await();
        await ctx.use(LlmRuntime).await();
        const gateFiber = ctx.use(gatePlugin, {
          mode: 'replace',
          engine: {},
          storageDir: path.join(workDir, 'weave-state'),
        });
        await gateFiber.await();
        const engineFiber = ctx.use(enginePlugin, {
          storageDir: path.join(workDir, 'weave-state'),
          auto: true,
        });
        await engineFiber.await();
        assert.equal(gateFiber.isLive, true);
        assert.equal(gateFiber.isReady, true);
        assert.equal(gateFiber.isDisposed, false);
        assert.equal(engineFiber.isLive, true);
        assert.equal(engineFiber.isReady, true);
        assert.equal(engineFiber.isDisposed, false);
        await engineFiber.dispose();
        assert.equal(engineFiber.isDisposed, true);
        assert.equal(engineFiber.isLive, false);
        await gateFiber.dispose();
        assert.equal(gateFiber.isDisposed, true);
        assert.equal(gateFiber.isLive, false);

        // (b) Cordis 4.3.1+ ctx.serial bails on false; Weave's events.dispatch hook bus must still run later listeners.
        hookCtx = new Context();
        hookCtx.on(PRE_COMPACT_EVENT, () => false);
        hookCtx.on(PRE_COMPACT_EVENT, () => ({ additionalContext: 'keep-second-listener' }));
        assert.equal(await hookCtx.serial(PRE_COMPACT_EVENT, {}), false);
        rt = createWeaveRuntime(hookCtx, {
          progressTracker: {},
          backupStore: null,
          getSessions: () => null,
          getLlm: () => null,
          services: {},
          summaryConfigPath: path.join(workDir, 'summary-config.json'),
        });
        const hookOutcome = await runPreCompactHooks(hookCtx, {}, { bus: rt.runtime.hookBus });
        assert.equal(hookOutcome.cancelled, false);
        assert.equal(hookOutcome.additionalContext, 'keep-second-listener');

        // (c) Real Cordis 4.3.1+ fiber disposed while dsh-command-compact import is pending must not throw FiberError.
        cmdCtx = new Context();
        const hostCmdMod = await load('@deepseek-ai/dsh-command-compact/lib/index.js');
        let resolveImport;
        let effectCalls = 0;
        let applyPromise;
        const cmdFiber = cmdCtx.use({
          name: 'weave-cmd-dispose-test',
          apply(inner) {
            const proxy = {
              fiber: inner.fiber,
              loader: {
                import: () => new Promise((resolve) => {
                  resolveImport = () => resolve(hostCmdMod);
                }),
              },
              commands: { register() { throw new Error('must not register after dispose'); } },
              effect() { effectCalls += 1; },
            };
            applyPromise = applyCompactCommand(proxy);
          },
        });
        await cmdFiber;
        assert.equal(cmdFiber.isDisposed, false);
        await cmdFiber.dispose();
        assert.equal(cmdFiber.isDisposed, true);
        assert.equal(cmdFiber.isLive, false);
        resolveImport();
        assert.equal(await applyPromise, undefined);
        assert.equal(effectCalls, 0);

        // (d) Manifest compatibility + cordis.patch.yml against 0.4.1-alpha.1 preset list (no preset-cordis) + @cordisjs/group.
        const includeModPath = path.join(modules, '@deepseek-ai/cordis-plugin-include/lib/index.js');
        const bootModPath = path.join(modules, '@deepseek-ai/dsh-app-boot/lib/index.js');
        if (fs.existsSync(includeModPath) && fs.existsSync(bootModPath)) {
          const { applyEntryPatches, parseEntryYaml } = await load('@deepseek-ai/cordis-plugin-include/lib/index.js');
          const { evaluatePluginCompatibility } = await load('@deepseek-ai/dsh-app-boot/lib/index.js');
          const weavePkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
          assert.equal(evaluatePluginCompatibility(weavePkg, {}, hostVersion), undefined);
          const weavePatches = parseEntryYaml(fs.readFileSync(path.join(repoRoot, 'cordis.patch.yml'), 'utf8'));
          const baseEntries = [
            { id: 'preset-ptc', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'ptc', plugins: [] } },
            { id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', availability: 'legacy', plugins: [] } },
            { id: 'preset-chat', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'chat', plugins: [] } },
            { id: 'preset-minimal', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'minimal', availability: 'hidden', plugins: [] } },
          ];
          const patched = applyEntryPatches(baseEntries, weavePatches).data;
          assert.ok(patched.some((r) => r.id === 'compaction-weave-gate'));
          assert.ok(!patched.some((r) => r.id === 'preset-cordis'));
          assert.deepEqual(patched.find((r) => r.id === 'preset-ptc')?.inject, ['compactionWeaveGate']);
        }
        const aliasedGroup = {
          id: 'compaction',
          name: '@cordisjs/group',
          config: [{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' }],
        };
        assert.equal(hasNonOfficialCompactionEngine([aliasedGroup]), false);
        const rewritten = renameOfficialRows([aliasedGroup], { auto: true });
        assert.equal(rewritten?.plugins[0].config[0].name, 'dsh-compaction-weave/engine');
      } finally {
        rt?.dispose();
        if (cmdCtx) await cmdCtx.fiber.dispose();
        if (hookCtx) await hookCtx.fiber.dispose();
        if (ctx) await ctx.fiber.dispose();
        if (prevHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prevHome;
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });
  }

  const hasAdmitAppend = await (async () => {
    try {
      const storeMod = await load('@deepseek-ai/dsh-session-store/lib/index.js');
      return typeof storeMod.Session?.prototype?.admitAppend === 'function';
    } catch {
      return false;
    }
  })();

  if (!hasAdmitAppend) {
    await test('dsh041a2-session-before-append-skipped-on-pre-alpha2-host', async () => {
      assert.equal(hasAdmitAppend, false);
    });
  } else {
    await test('dsh041a2-session-before-append-admission-and-atomic-commit-guard', async () => {
      const baseTmp = process.env.WEAVE_TEST_ROOT ?? os.tmpdir();
      const workDir = fs.mkdtempSync(path.join(baseTmp, 'weave-dsh041a2-admit-'));
      const prevHome = process.env.DSH_HOME;
      process.env.DSH_HOME = path.join(workDir, 'dsh-home');
      let ctx = null;
      let txAdapter = null;
      try {
        class AdmitAdapter extends LlmAdapter {
          async resolveModel(provider, model) {
            return { provider, id: model, name: model, context: { contextWindow: 64000 }, defaultMaxTokens: 4096 };
          }
          async *stream(req) {
            const lastText = JSON.stringify(req.messages?.at(-1)?.content ?? '');
            if (lastText.includes('Active Constraints and Parameters') || lastText.includes('<weave_s1>')) {
              yield* emitFinishStream(summaryPayload('admit-check'));
              return;
            }
            yield* emitFinishStream('Admission reply. '.repeat(200));
          }
        }

        ctx = await bootDsh04Runtime({
          workDir,
          adapter: new AdmitAdapter(),
          mountNativeRegistry: true,
          engineConfig: { manualRetainTokens: 0 },
        });
        txAdapter = new StockTransactionAdapter(ctx.sessionPersistence, ctx.sessions, ctx.logger);
        txAdapter.register(
          ctx.compaction.journal,
          ctx.compaction.sessionState,
          ctx.compaction.config.failureThreshold,
          ctx.compaction.backupStore,
        );
        ctx.compaction.transactionAdapter = txAdapter;
        ctx.compaction.requireTransactionAdapter = true;

        // (a) Verify session/before-append sees each staged atomic commit event exactly once.
        const handleOk = await ctx.agents.create({
          sessionId: 'dsh041a2-admit-ok-' + randomUUID(),
          agentOptions: { provider: 'p', model: 'm' },
        });
        for (let i = 1; i <= 2; i += 1) {
          handleOk.agent.followup(createUserMessage({
            content: [{ type: 'text', text: `Admit ok turn ${i}: keep port=8443. ` + 'detail_line '.repeat(220) }],
            source: { kind: 'user' },
          }));
          await handleOk.agent.whenIdle();
        }
        const okSession = handleOk.agent.session;
        await ctx.sessions.flush(okSession);
        const seen = [];
        const offCount = ctx.on('session/before-append', (sess, event) => {
          if (sess === okSession) seen.push({ seq: event.seq, type: event.type, sourceKind: event.data?.source?.kind ?? null });
        });
        const okRes = await ctx.compaction.compactNow(handleOk.agent, new AbortController().signal);
        offCount();
        assert.ok(okRes?.compactionId, 'compactNow must commit cleanly when session/before-append admits all events');
        assert.equal(Object.prototype.hasOwnProperty.call(okSession, 'admitAppend'), false);
        const bySeq = new Map();
        for (const item of seen) bySeq.set(item.seq, (bySeq.get(item.seq) ?? 0) + 1);
        for (const [seq, count] of bySeq.entries()) {
          assert.equal(count, 1, `session/before-append must fire exactly once for seq ${seq}`);
        }
        assert.equal(seen.filter((item) => item.type === 'compaction/summary').length, 1);
        assert.equal(seen.filter((item) => item.type === 'user/message' && item.sourceKind === 'compact-checkpoint').length, 1);
        assert.equal(seen.filter((item) => item.type === 'compaction/end').length, 1);

        // (b) Rejecting the compact-checkpoint must abort before disk write without quarantine.
        const handleReject = await ctx.agents.create({
          sessionId: 'dsh041a2-admit-reject-' + randomUUID(),
          agentOptions: { provider: 'p', model: 'm' },
        });
        for (let i = 1; i <= 2; i += 1) {
          handleReject.agent.followup(createUserMessage({
            content: [{ type: 'text', text: `Admit reject turn ${i}: keep port=8443. ` + 'detail_line '.repeat(220) }],
            source: { kind: 'user' },
          }));
          await handleReject.agent.whenIdle();
        }
        const rejectSession = handleReject.agent.session;
        await ctx.sessions.flush(rejectSession);
        const nodesBefore = [...rejectSession.surface.nodes];
        const offReject = ctx.on('session/before-append', (sess, event) => {
          if (sess === rejectSession && event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint') {
            return new Error('policy blocked compact-checkpoint');
          }
          return undefined;
        });
        let rejectErr = null;
        try {
          await ctx.compaction.compactNow(handleReject.agent, new AbortController().signal);
        } catch (err) {
          rejectErr = err;
        } finally {
          offReject();
        }
        assert.ok(rejectErr, 'compactNow must fail when session/before-append rejects compact-checkpoint');
        assert.match(String(rejectErr.message ?? ''), /policy blocked compact-checkpoint/);
        assert.notEqual(rejectErr.code, 'RECOVERY_REQUIRED');
        assert.equal(txAdapter.blocked.has(rejectSession.id), false);
        assert.equal(Object.prototype.hasOwnProperty.call(rejectSession, 'admitAppend'), false);
        assert.deepEqual([...rejectSession.surface.nodes], nodesBefore);
        assert.equal(rejectSession.snapshotEvents().some((e) => e.type === 'compaction/summary'), false);
        assert.equal(rejectSession.snapshotEvents().some((e) => e.type === 'user/message' && e.data?.source?.kind === 'compact-checkpoint'), false);
        const storedAfterReject = await ctx.sessionPersistence.readStoredLog(
          ctx.sessionPersistence.locate(rejectSession.header).path,
          rejectSession.id,
        );
        assert.equal(storedAfterReject.events.some((e) => e.type === 'compaction/summary'), false);
        assert.equal(storedAfterReject.events.some((e) => e.type === 'user/message' && e.data?.source?.kind === 'compact-checkpoint'), false);

        // Removing the rejecting listener lets the same live session compact cleanly.
        const retryRes = await ctx.compaction.compactNow(handleReject.agent, new AbortController().signal);
        assert.ok(retryRes?.compactionId, 'same live session must compact cleanly once rejection listener is removed');
        assert.equal(txAdapter.blocked.has(rejectSession.id), false);
        await ctx.sessions.flush(rejectSession);
        const storedAfterRetry = await ctx.sessionPersistence.readStoredLog(
          ctx.sessionPersistence.locate(rejectSession.header).path,
          rejectSession.id,
        );
        assert.deepEqual(storedAfterRetry.events, rejectSession.snapshotEvents());
      } finally {
        txAdapter?.dispose();
        if (ctx) await ctx.fiber.dispose();
        if (prevHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prevHome;
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });
  }
}

console.log(JSON.stringify(results, null, 2));
