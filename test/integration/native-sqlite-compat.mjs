import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { apply as applyWeavePlugin } from '../../lib/index.js';
import { apply as mountEngine } from '../../lib/engine-entry.js';
import { createSessionBackup, restoreSessionBackup, sessionRestoreTarget, verifySessionBackup } from '../../lib/session-backup.js';
import { approxTokens, blocksToText } from '../../lib/meter.js';
import { loadDshSessionCompat } from '../helpers/dsh-session-compat.mjs';

const modules = process.env.DSH_TEST_NODE_MODULES;
const sqliteEntry = path.join(modules, '@deepseek-ai/dsh-session-persistence-sqlite/lib/index.js');
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

if (!fs.existsSync(sqliteEntry)) {
  await test('sqlite-persistence-skipped-on-pre-030-host', async () => {
    assert.equal(fs.existsSync(sqliteEntry), false);
  });
} else {
  const load = (file) => import(pathToFileURL(path.join(modules, file)));
  const { Context } = await load('@deepseek-ai/cordis/lib/index.js');
  const sqlitePersistence = await import(pathToFileURL(sqliteEntry).href);
  const { mountSessionServices, createPersistedLiveSession, dshSession, Session } =
    await loadDshSessionCompat(modules);

  await test('legacy JSONL backup cannot restore after the native SQLite provider imports the session', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.WEAVE_TEST_ROOT, 'test-tmp', 'sqlite-import-'));
    const store = { root: path.join(dir, 'backups') };
    const sessionId = 'legacy-' + randomUUID();
    const persistenceConfig = { root: path.join(dir, 'sessions'), compression: 'none', listConcurrency: 3 };
    async function mount(persistencePlugin) {
      const ctx = new Context();
      const plugin = ctx.plugin({
        name: 'legacy-import-fixture',
        apply: c => mountSessionServices(c, { persistencePlugin, persistenceConfig }),
      });
      await plugin.await();
      return { ctx, plugin };
    }
    const legacy = await mount(await load('@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js'));
    let backup;
    try {
      const { session, handle, detach } = await createPersistedLiveSession(legacy.ctx, { id: sessionId, cwd: dir });
      try {
        session.append('user/message', {
          id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Preserve this.' }],
        }, { surfaceOp: 'append' });
        backup = await createSessionBackup(store, {
          session, sessions: legacy.ctx.sessions, sessionPersistence: legacy.ctx.sessionPersistence,
        });
        assert.equal(backup.manifest.source.kind, 'jsonl');
      } finally {
        detach?.();
        await handle.close();
      }
    } finally {
      await legacy.plugin.dispose();
    }

    const { ctx, plugin } = await mount(sqlitePersistence);
    try {
      const persistence = ctx.sessionPersistence;
      assert.equal((await sessionRestoreTarget(persistence, sessionId)).kind, 'jsonl');
      const data = await ctx.sessionData.open(sessionId, { mode: 'write' });
      try {
        assert.equal(data.eventAt(0).data.content[0].text, 'Preserve this.');
      } finally {
        await data.close();
      }
      assert.equal((await sessionRestoreTarget(persistence, sessionId)).kind, 'sqlite');
      const log = backup.manifest.source.logPath;
      const before = fs.existsSync(log) ? fs.readFileSync(log) : null;
      await assert.rejects(restoreSessionBackup(store, {
        sessionId, backupId: backup.backupId, sessionPersistence: persistence, backend: persistence,
      }), { code: 'SQLITE_RESTORE_UNSUPPORTED', backupPath: backup.backupPath });
      assert.deepEqual(fs.existsSync(log) ? fs.readFileSync(log) : null, before);
      assert.equal(verifySessionBackup(store, sessionId, backup.backupId).ok, true);
    } finally {
      await plugin.dispose();
    }
  });

  await test('weave-mounts-compacts-reopens-and-snapshots-native-sqlite-session', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.WEAVE_TEST_ROOT, 'test-tmp', 'sqlite-compat-'));
    const hostRoot = path.join(dir, 'host-sessions');
    const storageDir = path.join(dir, 'weave-storage');
    const archiveDir = path.join(dir, 'weave-archive');
    const infos = [];
    const warns = [];

    const root = new Context();
    root.logger.exporter({
      export(message) {
        const text = JSON.stringify(message);
        if (message?.type === 'info') infos.push(text);
        else if (message?.type === 'warn' || message?.type === 'error') warns.push(text);
      },
    });

    const sqliteConfig = {
      root: hostRoot,
      compression: 'none',
      listConcurrency: 3,
      recovery: 'replace',
      coldAfterDays: 30,
    };
    const mounting = root.plugin({
      name: 'weave-sqlite-host-fixture',
      async apply(ctx) {
        await mountSessionServices(ctx, {
          persistencePlugin: sqlitePersistence,
          persistenceConfig: sqliteConfig,
        });
      },
    });
    await mounting.await();

    const weaveIndexPlugin = root.plugin({
      name: 'weave-index-under-sqlite-test',
      apply(ctx) {
        applyWeavePlugin(ctx, {
          storageDir,
          archiveDir,
          language: 'en',
          backupEnabled: true,
        });
      },
    });
    await weaveIndexPlugin.await();

    assert.equal(warns.some((m) => m.includes('stock transaction support unavailable')), false);
    assert.equal(
      infos.some((m) => m.includes('stock JSONL transaction adapter skipped on SQLite persistence')),
      true,
    );
    assert.equal(root.compactionWeaveTransactions, undefined);

    const summaryText = [
      '## 1. Active Constraints and Parameters',
      '- Keep SQLite persistence compatible.',
      '',
      '## 2. Verified State and Artifacts',
      '- Session compacted cleanly.',
      '',
      '## 3. Decisions, Open Issues and Next',
      '(none)',
      '',
      '## 4. Verbatim User Anchors',
      '[filled by engine]',
    ].join('\n');

    let registeredCompaction = null;
    const engineCtx = {
      on() {},
      provide(serviceName, impl) {
        if (serviceName === 'compaction') registeredCompaction = impl;
      },
      logger: { info() {}, warn() {} },
      sessions: {
        flush: (s) => root.sessions.flush(s),
        get: (id) => root.sessions.get(id),
      },
      sessionPersistence: root.sessionPersistence,
      tokenMeter: {
        measure(s) {
          const nodes = s.surface.nodes.map((seq) => ({
            seq,
            tokens: approxTokens(blocksToText(s.deriveEventMessage(s.eventAt(seq))?.content)),
          }));
          return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
        },
      },
      llm: {
        async resolveModelInfo() {
          return { contextWindow: 100000 };
        },
        async *stream() {
          yield { type: 'text-delta', text: summaryText };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    mountEngine(engineCtx, {
      storageDir,
      archiveDir,
      language: 'en',
      backupEnabled: true,
    });
    assert.ok(registeredCompaction, 'expected compaction engine to register');

    const sessionId = `sqlite-compat-${randomUUID()}`;
    const { session, handle, detach } = await createPersistedLiveSession(root, {
      id: sessionId,
      cwd: process.env.WEAVE_TEST_ROOT,
    });

    const add = (role, text, turn = 1, step = 1) =>
      session.append(
        `${role}/message`,
        role === 'user'
          ? { id: randomUUID(), role, content: [{ type: 'text', text }], source: { kind: 'user' } }
          : {
              turn,
              step,
              ...(role === 'assistant' ? { stream: [], usage: { inputTokens: 0, outputTokens: 0 } } : {}),
              message: {
                id: randomUUID(),
                role,
                content: [{ type: 'text', text }],
                source: role === 'system' ? { kind: 'system-prompt' } : { kind: 'model', provider: 'p', model: 'm' },
              },
            },
        { surfaceOp: 'append' },
      );

    session.append('turn/start', { turn: 1 });
    session.append('request/header', {
      header: { config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 4096 } },
      reason: 'initial',
    });
    session.append('step/start', { turn: 1, step: 1 });
    add('system', 'System rules stay intact.');
    add('user', 'Keep SQLite persistence working without regression.');
    add('assistant', 'Detailed analysis notes for compaction. '.repeat(3500));
    add('user', 'Verify reopen and backup snapshots.');
    session.append('step/end', { turn: 1, step: 1 });
    session.append('turn/end', { turn: 1 });
    await root.sessions.flush(session);

    assert.equal(session.requestHeader()?.config?.provider, 'deepseek');

    const seqs = session.surface.nodes.slice(1);
    const compacted = await registeredCompaction._compactRegionCore(
      seqs[0],
      seqs.at(-1),
      {
        session,
        options: { provider: 'deepseek', model: 'deepseek-chat' },
        runMaintenance: (fn) => fn(new AbortController().signal),
      },
      new AbortController().signal,
      { manual: true, policy: registeredCompaction.config },
    );
    assert.ok(compacted, 'expected manual compaction to run');
    assert.ok(session.surface.nodes.length < 5);

    await root.sessions.flush(session);
    const backupDir = path.join(storageDir, 'backups');
    const backupStore = { root: backupDir };
    const backupResult = await createSessionBackup(backupStore, {
      session,
      sessions: root.sessions,
      sessionPersistence: root.sessionPersistence,
      reason: 'manual',
      reuseIdentical: true,
    });
    assert.equal(backupResult.ok, true);
    assert.equal(backupResult.manifest.source.kind, 'sqlite-snapshot');
    assert.ok(backupResult.backupPath.startsWith(backupDir + path.sep));
    assert.equal(verifySessionBackup(backupStore, sessionId, backupResult.backupId).ok, true);

    const snapshotLines = zstdDecompressSync(fs.readFileSync(backupResult.backupPath))
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(snapshotLines[0].id, sessionId);
    assert.ok(snapshotLines.slice(1).some((ev) => ev.type === 'compaction/summary'));

    await assert.rejects(
      restoreSessionBackup(backupStore, {
        sessionId,
        backupId: backupResult.backupId,
        sessionPersistence: root.sessionPersistence,
      }),
      (err) => {
        assert.equal(err.code, 'SQLITE_RESTORE_UNSUPPORTED');
        assert.equal(err.backupPath, backupResult.backupPath);
        return true;
      },
    );

    detach?.();
    await handle.close();

    // Cold reopen from SQLite persistence and confirm compacted state persists.
    const reopenedData = await root.sessionData.open(sessionId, { mode: 'write' });
    const reopenedSession = root.sessions.prepare(reopenedData, { mode: 'restore' });
    const reopenedDetach = root.sessions.enter(reopenedSession);
    try {
      assert.ok(
        reopenedSession.surface.nodes.some(
          (seq) => reopenedSession.eventAt(seq)?.data?.source?.kind === 'compact-checkpoint',
        ),
      );
      assert.ok(
        reopenedSession.snapshotEvents().some((ev) => ev.type === 'compaction/summary'),
      );
      assert.equal(reopenedSession.requestHeader()?.config?.model, 'deepseek-chat');
    } finally {
      reopenedDetach?.();
      await reopenedSession.close?.();
      await reopenedData.close?.();
    }

    assert.equal(typeof dshSession.buildSessionHeader, 'function');
    assert.equal(typeof Session.fromData, 'function');

    registeredCompaction.dispose();
    await weaveIndexPlugin.dispose();
    await mounting.dispose();
  });
}

console.log(
  JSON.stringify(
    {
      passed: results.filter((r) => r.pass).length,
      failed: results.filter((r) => !r.pass).length,
      results,
    },
    null,
    2,
  ),
);
if (results.some((r) => !r.pass)) process.exitCode = 1;
