import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';
import {
  SessionBackupStore,
  createSessionBackup,
  verifySessionBackup,
  listSessionBackups,
  summarizeBackups,
  restoreSessionBackup,
  readPendingRestore,
  applyPendingRestoreBeforeOpen,
} from '../lib/session-backup.js';
import { SessionStateStore } from '../lib/state.js';
import { CompactionJournal } from '../lib/journal.js';
import { ContinuationProgressStore } from '../lib/continuation-progress.js';
import { StockTransactionAdapter } from '../lib/transaction.js';
import { safeSessionRequestHeader, safeSessionToolHistory } from '../lib/meter.js';
import { apply as applyWeavePlugin } from '../lib/index.js';
import { decorateCompactCommand } from '../lib/command-compact.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempWorkspace(tag) {
  const root = mkdtempSync(join(tmpdir(), `weave-backup-${tag}-`));
  const dshSessionDir = join(root, 'dsh-sessions', '_no-cwd', 'sess-1');
  const weaveStorage = join(root, 'weave-storage');
  fs.mkdirSync(dshSessionDir, { recursive: true });
  fs.mkdirSync(weaveStorage, { recursive: true });
  return {
    root,
    dshSessionDir,
    weaveStorage,
    backupStore: new SessionBackupStore({ root: join(weaveStorage, 'backups') }),
    stateStore: new SessionStateStore(join(weaveStorage, 'state')),
    journal: new CompactionJournal({ root: join(weaveStorage, 'journal') }),
    contRoot: join(weaveStorage, 'continuation-progress'),
  };
}

function makeFakeZstdBytes(label) {
  // Real Zstandard frame magic (0x28 0xB5 0x2F 0xFD) plus non-UTF8 binary payload bytes
  // so any accidental UTF-8 decoding/re-encoding would immediately corrupt the bytes.
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x58, 0xff, 0xfe, 0x80, 0x81, 0x00]);
  const body = Buffer.from(`frame:${label}:end\n`, 'utf8');
  return Buffer.concat([magic, body, Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff])]);
}

function makeMockBackend(sessionId, targetPath, { liveWriter = false } = {}) {
  const writers = new Map();
  let claimed = false;
  let leaseReleased = 0;
  let leaseAcquired = 0;
  const coldLogMemo = new Map([[sessionId, { stale: true }]]);

  const writerHandle = {
    id: sessionId,
    access: 'write',
    closing: false,
    lease: { active: true },
    state: { materialized: true, cursor: 5 },
    buffered: [],
    quarantined: false,
    run(_label, fn) {
      return fn();
    },
    async persistContiguous() {},
  };
  if (liveWriter) writers.set(sessionId, writerHandle);

  const backend = {
    tracker: {
      writers,
      claimWrite(id) {
        if (claimed) throw new Error(`already claimed ${id}`);
        claimed = true;
      },
      releaseClaim() {
        claimed = false;
      },
    },
    coldLogMemo,
    locate() {
      return { kind: 'jsonl', path: targetPath };
    },
    async findLog() {
      return { sourcePath: targetPath, sourceVersion: 4, currentPath: targetPath };
    },
    async acquireLease() {
      leaseAcquired += 1;
      return {
        async release() {
          leaseReleased += 1;
        },
      };
    },
  };

  return {
    backend,
    writerHandle,
    stats: () => ({ claimed, leaseAcquired, leaseReleased, memoHas: coldLogMemo.has(sessionId) }),
  };
}

await test('old JSONL backup cannot overwrite stale files or arm a restore after SQLite migration', async () => {
  const ws = makeTempWorkspace('sqlite-route');
  const sessionId = 'migrated';
  const logPath = join(ws.dshSessionDir, 'session.v4.jsonl');
  fs.writeFileSync(logPath, 'old JSONL');
  const { backupId, backupPath } = await ws.backupStore.create({ sessionId, logPath });
  fs.writeFileSync(logPath, 'stale log left by migration');
  ws.stateStore.update(sessionId, () => ({ failures: 2, stopped: false }));
  const snapshot = { header: { id: sessionId }, eventCount: 9, revision: 'head:9' };
  const sqlite = {
    async selected() { return snapshot; },
    async stat(id) { return await this.selected(id) ?? { location: { kind: 'jsonl', path: logPath } }; },
  };
  for (const live of [false, true]) {
    for (const persistence of [sqlite, { stat: async () => snapshot }, { selected: sqlite.selected }]) {
      await assert.rejects(ws.backupStore.restore({
        sessionId, backupId, sessionPersistence: persistence, stateStore: ws.stateStore,
        sessions: { get: () => live ? { id: sessionId } : null },
        ...(live ? { logPath, stockAdapter: { quarantine: assert.fail } } : {}),
      }), { code: 'SQLITE_RESTORE_UNSUPPORTED', backupId, backupPath });
      assert.equal(fs.readFileSync(logPath, 'utf8'), 'stale log left by migration');
      assert.equal(ws.stateStore.read(sessionId).failures, 2);
      assert.equal(readPendingRestore(ws.backupStore, sessionId), null);
      assert.equal(ws.backupStore.verify(sessionId, backupId).ok, true);
    }
  }
});

await test('routed JSONL restore honors the current path and fails closed on a missing route', async () => {
  const ws = makeTempWorkspace('legacy-route');
  const sessionId = 'legacy';
  const logPath = join(ws.dshSessionDir, 'session.v4.jsonl');
  fs.writeFileSync(logPath, 'saved');
  const { backupId } = await ws.backupStore.create({ sessionId, logPath });
  fs.writeFileSync(logPath, 'stale');
  const options = { sessionId, backupId };
  const missing = { async selected() {}, async stat() {} };
  await assert.rejects(ws.backupStore.restore({ ...options, sessionPersistence: missing }),
    { code: 'BACKUP_RESTORE_UNAVAILABLE' });
  const otherPath = join(ws.root, 'session.v4.jsonl');
  fs.writeFileSync(otherPath, 'live');
  const jsonl = {
    async selected() {},
    async stat(id) { return await this.selected(id) ?? { location: { kind: 'jsonl', path: otherPath } }; },
  };
  const restored = await ws.backupStore.restore({ ...options, sessionPersistence: jsonl });
  assert.equal(restored.status, 'restored');
  assert.equal(fs.readFileSync(otherPath, 'utf8'), 'saved');
  assert.equal(fs.readFileSync(logPath, 'utf8'), 'stale');
  assert.equal((await ws.backupStore.restore({ ...options, logPath })).status, 'restored');
  assert.equal(fs.readFileSync(logPath, 'utf8'), 'saved');
});

await test('zstd-raw-byte-fidelity-and-zero-foreign-files-in-dsh-session-dir', async () => {
  const ws = makeTempWorkspace('zstd');
  const sessionId = 'sess-zstd-1';
  const zstdPath = join(ws.dshSessionDir, 'session.v4.jsonl.zstd');
  const originalBytes = makeFakeZstdBytes('before-migration');
  fs.writeFileSync(zstdPath, originalBytes);

  ws.stateStore.update(sessionId, () => ({ failures: 1, stopped: false }));
  const mock = makeMockBackend(sessionId, zstdPath, { liveWriter: true });
  const session = {
    id: sessionId,
    seq: 5,
    header: { version: 4, id: sessionId, createdAt: 1700000000000, isSeeded: false, delegationDepth: 0 },
    surface: { nodes: [0, 1, 2], replaceGeneration: 0 },
  };
  let flushed = 0;
  const sessions = {
    get: () => null,
    async flush() {
      flushed += 1;
    },
  };

  await assert.rejects(createSessionBackup(ws.backupStore, {
    session, sessions: { flush: async () => false }, logPath: zstdPath,
  }), { code: 'BILI_BACKUP_FAILED' });
  const created = await createSessionBackup(ws.backupStore, {
    session,
    sessions,
    backend: mock.backend,
    stateStore: ws.stateStore,
    reason: 'bili-migration',
  });

  assert.equal(flushed, 1);
  assert.equal(created.ok, true);
  assert.equal(created.manifest.source.encoding, 'zstd');
  assert.equal(created.manifest.source.rawLogFilename, 'session.v4.jsonl.zstd');
  assert.equal(created.manifest.source.formatVersion, 4);
  assert.deepEqual(fs.readFileSync(created.backupPath), originalBytes);
  // Zero foreign files in DSH's session directory after backup!
  assert.deepEqual(fs.readdirSync(ws.dshSessionDir), ['session.v4.jsonl.zstd']);

  // Simulate post-migration mutations: log overwritten, state mutated, stale journal & continuation progress written.
  const mutatedBytes = makeFakeZstdBytes('after-migration-mutated');
  fs.writeFileSync(zstdPath, mutatedBytes);
  ws.stateStore.update(sessionId, () => ({ failures: 3, stopped: true }));
  await ws.journal.record({ sessionId, compactionId: 'weave-post-1', phase: 'committing' });
  const contStore = new ContinuationProgressStore(ws.contRoot, sessionId, 'a'.repeat(64));
  contStore.write({ segments: [] }, 0);

  // Detach writer -> Path A cold restore.
  mock.backend.tracker.writers.delete(sessionId);
  const restored = await restoreSessionBackup(ws.backupStore, {
    sessionId,
    backupId: created.backupId,
    sessions,
    backend: mock.backend,
    stateStore: ws.stateStore,
    journal: ws.journal,
    continuationProgressRoot: ws.contRoot,
  });

  assert.equal(restored.status, 'restored');
  assert.equal(restored.requiresReopen, false);
  // Bit-for-bit identical Zstandard binary restoration!
  assert.deepEqual(fs.readFileSync(zstdPath), originalBytes);
  assert.equal(sha256(fs.readFileSync(zstdPath)), sha256(originalBytes));
  // Pre-restore safety copy lives strictly inside Weave's backup dir, NEVER DSH's session dir!
  assert.ok(restored.safetyCopyPath.startsWith(ws.backupStore.dirFor(sessionId)));
  assert.deepEqual(fs.readFileSync(restored.safetyCopyPath), mutatedBytes);
  assert.deepEqual(fs.readdirSync(ws.dshSessionDir), ['session.v4.jsonl.zstd']);
  // Aux Weave stores synced cleanly (v0.4.3 clears breaker state on restore):
  assert.deepEqual(ws.stateStore.read(sessionId), {
    failures: 0,
    stopped: false,
    breakerBypassed: false,
    lastFailureCode: null,
    lastDiagnosticId: null,
    lastDiagnosticPath: null,
  });
  assert.equal((await ws.journal.pending(sessionId)).length, 0);
  assert.equal(contStore.read(), null);
  assert.equal(mock.stats().memoHas, false);
  assert.equal(mock.stats().claimed, false);
  assert.equal(mock.stats().leaseAcquired, 1);
  assert.equal(mock.stats().leaseReleased, 1);
});

await test('plaintext-jsonl-backup-and-absent-state-removal-on-restore', async () => {
  const ws = makeTempWorkspace('jsonl');
  const sessionId = 'sess-plain-1';
  const jsonlPath = join(ws.dshSessionDir, 'session.v4.jsonl');
  const rawText = '{"type":"session","version":4,"id":"sess-plain-1","createdAt":1,"isSeeded":false,"delegationDepth":0}\n';
  fs.writeFileSync(jsonlPath, rawText, 'utf8');

  const created = await createSessionBackup(ws.backupStore, {
    sessionId,
    logPath: jsonlPath,
    stateStore: ws.stateStore,
    reason: 'manual',
  });
  assert.equal(created.manifest.source.encoding, 'none');
  assert.equal(created.manifest.files.weaveState, null);

  // Create state file AFTER backup, then restore -> state file must be deleted.
  ws.stateStore.update(sessionId, () => ({ failures: 2, stopped: true }));
  fs.writeFileSync(jsonlPath, rawText + '{"seq":0,"type":"turn/start","time":2,"data":{"turn":1}}\n', 'utf8');

  const restored = await restoreSessionBackup(ws.backupStore, {
    sessionId,
    backupId: created.backupId,
    logPath: jsonlPath,
    stateStore: ws.stateStore,
    journal: ws.journal,
    continuationProgressRoot: ws.contRoot,
  });
  assert.equal(restored.status, 'restored');
  assert.equal(fs.readFileSync(jsonlPath, 'utf8'), rawText);
  assert.equal(fs.existsSync(ws.stateStore.file(sessionId)), false);
  assert.deepEqual(fs.readdirSync(ws.dshSessionDir), ['session.v4.jsonl']);
});

await test('sha256-tamper-and-encoding-mismatch-rejected-before-mutation', async () => {
  const ws = makeTempWorkspace('tamper');
  const sessionId = 'sess-tamper-1';
  const zstdPath = join(ws.dshSessionDir, 'session.v4.jsonl.zstd');
  const original = makeFakeZstdBytes('intact');
  fs.writeFileSync(zstdPath, original);

  const created = await createSessionBackup(ws.backupStore, {
    sessionId,
    logPath: zstdPath,
    reason: 'bili-migration',
  });

  // 1. Cross-encoding mismatch (.zstd backup vs plain .jsonl target) refused without touching target.
  const plainTarget = join(ws.root, 'other-dir', 'session.v4.jsonl');
  fs.mkdirSync(dirname(plainTarget), { recursive: true });
  fs.writeFileSync(plainTarget, 'untouched');
  await assert.rejects(
    restoreSessionBackup(ws.backupStore, {
      sessionId,
      backupId: created.backupId,
      logPath: plainTarget,
    }),
    (err) => err.code === 'BACKUP_ENCODING_MISMATCH',
  );
  assert.equal(fs.readFileSync(plainTarget, 'utf8'), 'untouched');

  // 2. Flip 1 byte in backed-up raw log -> verify fails & restore refuses without touching target.
  const tamperedRaw = Buffer.from(fs.readFileSync(created.backupPath));
  tamperedRaw[0] ^= 0xff;
  fs.writeFileSync(created.backupPath, tamperedRaw);

  const checkRaw = verifySessionBackup(ws.backupStore, sessionId, created.backupId);
  assert.equal(checkRaw.ok, false);
  assert.equal(checkRaw.code, 'BACKUP_CHECKSUM_MISMATCH');

  const currentLive = makeFakeZstdBytes('live-untouched');
  fs.writeFileSync(zstdPath, currentLive);
  await assert.rejects(
    restoreSessionBackup(ws.backupStore, {
      sessionId,
      backupId: created.backupId,
      logPath: zstdPath,
    }),
    (err) => err.code === 'BACKUP_VERIFICATION_FAILED',
  );
  assert.deepEqual(fs.readFileSync(zstdPath), currentLive);

  // 3. Restore raw bytes, tamper manifest -> verify rejects with BACKUP_MANIFEST_TAMPERED.
  fs.writeFileSync(created.backupPath, original);
  const manifest = JSON.parse(fs.readFileSync(created.manifestPath, 'utf8'));
  manifest.reason = 'tampered-reason';
  fs.writeFileSync(created.manifestPath, JSON.stringify(manifest));
  const checkManifest = verifySessionBackup(ws.backupStore, sessionId, created.backupId);
  assert.equal(checkManifest.ok, false);
  assert.equal(checkManifest.code, 'BACKUP_MANIFEST_TAMPERED');
});

await test('path-b-live-restore-arms-quarantines-and-applies-via-recoverBeforeOpen', async () => {
  const ws = makeTempWorkspace('pathb');
  const sessionId = 'sess-live-1';
  const zstdPath = join(ws.dshSessionDir, 'session.v4.jsonl.zstd');
  const preMigrationBytes = makeFakeZstdBytes('pre-migration-v1');
  fs.writeFileSync(zstdPath, preMigrationBytes);

  const mock = makeMockBackend(sessionId, zstdPath, { liveWriter: true });
  let liveSession = {
    id: sessionId,
    seq: 5,
    header: { version: 4, id: sessionId, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    surface: { nodes: [0, 1], replaceGeneration: 0 },
  };
  const sessions = {
    get: (id) => (liveSession && id === sessionId ? liveSession : null),
    async flush() {},
  };

  const created = await createSessionBackup(ws.backupStore, {
    session: liveSession,
    sessions,
    backend: mock.backend,
    stateStore: ws.stateStore,
    reason: 'bili-migration',
  });

  // Simulate post-migration disk change while session is still live.
  const migratedBytes = makeFakeZstdBytes('post-migration-v2');
  fs.writeFileSync(zstdPath, migratedBytes);

  // Build a minimal StockTransactionAdapter instance (skipping host prototype fingerprint check by
  // constructing via prototype to exercise the exact recoverBeforeOpen + quarantine code paths).
  const adapter = Object.create(StockTransactionAdapter.prototype);
  adapter.backend = mock.backend;
  adapter.sessions = sessions;
  adapter.logger = { warn() {} };
  adapter.roots = new Map();
  adapter.backupStores = new Map();
  adapter.blocked = new Set();
  adapter.register(ws.journal, ws.stateStore, 3, ws.backupStore);

  // Request restore while session is LIVE -> Path B arms pending-restore.json and quarantines writer!
  const armed = await restoreSessionBackup(ws.backupStore, {
    sessionId,
    backupId: created.backupId,
    sessions,
    backend: mock.backend,
    stockAdapter: adapter,
  });

  assert.equal(armed.status, 'armed');
  assert.equal(armed.requiresReopen, true);
  assert.equal(adapter.blocked.has(sessionId), true);
  await assert.rejects(mock.writerHandle.persistContiguous(), /writer quarantined/);
  // Disk log NOT mutated yet while live!
  assert.deepEqual(fs.readFileSync(zstdPath), migratedBytes);
  // Pending restore record exists strictly inside Weave's backup dir, zero foreign files in DSH dir!
  const pending = readPendingRestore(ws.backupStore, sessionId);
  assert.ok(pending);
  assert.equal(pending.backupId, created.backupId);
  assert.equal(pending.encoding, 'zstd');
  assert.deepEqual(fs.readdirSync(ws.dshSessionDir), ['session.v4.jsonl.zstd']);

  // Calling recoverBeforeOpen while still live must refuse!
  await assert.rejects(adapter.recoverBeforeOpen(sessionId), /live/);

  // Close/detach live session and writer -> simulate reopening via recoverBeforeOpen!
  liveSession = null;
  mock.backend.tracker.writers.delete(sessionId);
  await adapter.recoverBeforeOpen(sessionId);

  assert.deepEqual(fs.readFileSync(zstdPath), preMigrationBytes);
  assert.equal(readPendingRestore(ws.backupStore, sessionId), null);
  assert.equal(adapter.blocked.has(sessionId), false);
  assert.deepEqual(fs.readdirSync(ws.dshSessionDir), ['session.v4.jsonl.zstd']);
});

await test('unflushed-live-writer-rejected-and-sibling-backup-root-auto-discovered', async () => {
  const ws = makeTempWorkspace('unflushed');
  const sessionId = 'sess-unflushed-1';
  const zstdPath = join(ws.dshSessionDir, 'session.v4.jsonl.zstd');
  const v1Bytes = makeFakeZstdBytes('v1');
  fs.writeFileSync(zstdPath, v1Bytes);

  const mock = makeMockBackend(sessionId, zstdPath, { liveWriter: true });
  mock.writerHandle.buffered.push({ seq: 5 });
  const session = {
    id: sessionId,
    seq: 5,
    header: { version: 4, id: sessionId, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    surface: { nodes: [0], replaceGeneration: 0 },
  };
  await assert.rejects(
    createSessionBackup(ws.backupStore, {
      session,
      backend: mock.backend,
      reason: 'bili-migration',
    }),
    (err) => err.code === 'BILI_BACKUP_FAILED',
  );

  // Clear buffered -> backup succeeds; then arm Path B and verify recoverBeforeOpen discovers
  // sibling `<storage>/backups` automatically when only `register(journal, state, 3)` was called.
  mock.writerHandle.buffered.length = 0;
  const created = await createSessionBackup(ws.backupStore, {
    session,
    backend: mock.backend,
    stateStore: ws.stateStore,
    reason: 'bili-migration',
  });
  fs.writeFileSync(zstdPath, makeFakeZstdBytes('v2-mutated'));

  let live = session;
  const sessions = { get: (id) => (live && id === sessionId ? live : null) };
  const adapter = Object.create(StockTransactionAdapter.prototype);
  adapter.backend = mock.backend;
  adapter.sessions = sessions;
  adapter.logger = { warn() {} };
  adapter.roots = new Map();
  adapter.backupStores = new Map();
  adapter.blocked = new Set();
  // 3-arg legacy register call WITHOUT explicit backupStore:
  adapter.register(ws.journal, ws.stateStore, 3);

  const armed = await restoreSessionBackup(ws.backupStore, {
    sessionId,
    backupId: created.backupId,
    sessions,
    backend: mock.backend,
    stockAdapter: adapter,
  });
  assert.equal(armed.status, 'armed');

  live = null;
  mock.backend.tracker.writers.delete(sessionId);
  await adapter.recoverBeforeOpen(sessionId);
  assert.deepEqual(fs.readFileSync(zstdPath), v1Bytes);
  assert.equal(readPendingRestore(ws.backupStore, sessionId), null);
});

await test('list-backups-returns-newest-first-and-applyPendingRestoreBeforeOpen-noop-when-empty', async () => {
  const ws = makeTempWorkspace('list');
  const sessionId = 'sess-list-1';
  const logPath = join(ws.dshSessionDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(logPath, makeFakeZstdBytes('snap-1'));
  const b1 = await createSessionBackup(ws.backupStore, { sessionId, logPath, reason: 'manual' });
  fs.writeFileSync(logPath, makeFakeZstdBytes('snap-2'));
  const b2 = await createSessionBackup(ws.backupStore, { sessionId, logPath, reason: 'bili-migration' });

  const list = listSessionBackups(ws.backupStore, sessionId);
  assert.equal(list.length, 2);
  assert.equal(list[0].backupId, b2.backupId);
  assert.equal(list[1].backupId, b1.backupId);
  assert.equal(list[0].present, true);
  assert.equal(list[0].encoding, 'zstd');

  const noop = await applyPendingRestoreBeforeOpen(ws.backupStore, sessionId, {});
  assert.equal(noop, null);
});

await test('summarizeBackups-pins-baseline-reuses-identical-sha-and-defaults-restore-to-original', async () => {
  const ws = makeTempWorkspace('baseline');
  const sessionId = 'sess-baseline-1';
  const logPath = join(ws.dshSessionDir, 'session.v4.jsonl.zstd');
  const bytesOriginal = makeFakeZstdBytes('clean-pre-migration-1173');
  const bytesPartial = makeFakeZstdBytes('partial-retry-962');
  fs.writeFileSync(logPath, bytesOriginal);

  const sessionClean = {
    id: sessionId,
    seq: 1173,
    header: { version: 4, id: sessionId, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    surface: { nodes: Array.from({ length: 1173 }, (_, i) => i), replaceGeneration: 0 },
  };
  const b1 = await createSessionBackup(ws.backupStore, {
    session: sessionClean,
    logPath,
    reason: 'bili-migration',
    reuseIdentical: true,
  });
  assert.equal(b1.manifest.isBaseline, true);
  assert.equal(b1.manifest.source.surfaceNodeCount, 1173);

  // Identical-SHA call reuses b1 without creating a duplicate backup
  const b1Reused = await createSessionBackup(ws.backupStore, {
    session: sessionClean,
    logPath,
    reason: 'bili-migration',
    reuseIdentical: true,
  });
  assert.equal(b1Reused.reused, true);
  assert.equal(b1Reused.backupId, b1.backupId);
  assert.equal(listSessionBackups(ws.backupStore, sessionId).length, 1);

  // Simulate partial migration -> second backup must NOT be baseline and MUST NOT clobber originalBackupId
  fs.writeFileSync(logPath, bytesPartial);
  const sessionPartial = {
    id: sessionId,
    seq: 1200,
    header: { version: 4, id: sessionId, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    surface: { nodes: Array.from({ length: 962 }, (_, i) => i), replaceGeneration: 12 },
  };
  const b2 = await createSessionBackup(ws.backupStore, {
    session: sessionPartial,
    logPath,
    reason: 'bili-migration',
    reuseIdentical: true,
  });
  assert.equal(b2.reused, undefined);
  assert.equal(b2.manifest.isBaseline, false);

  const summary = summarizeBackups(ws.backupStore, sessionId);
  assert.equal(summary.count, 2);
  assert.equal(summary.originalBackupId, b1.backupId);
  assert.equal(summary.latestBackupId, b2.backupId);
  assert.equal(summary.backupPath, b1.backupPath);
  assert.equal(summary.items.length, 2);
  assert.equal(summary.items.find((x) => x.backupId === b1.backupId).isBaseline, true);
  assert.equal(summary.items.find((x) => x.backupId === b1.backupId).surfaceNodeCount, 1173);
  assert.equal(summary.items.find((x) => x.backupId === b2.backupId).isBaseline, false);
  assert.equal(summary.items.find((x) => x.backupId === b2.backupId).surfaceNodeCount, 962);

  // Default restore (no backupId) restores clean original baseline b1, NOT b2!
  fs.writeFileSync(logPath, makeFakeZstdBytes('broken-live'));
  const restored = await restoreSessionBackup(ws.backupStore, { sessionId, logPath });
  assert.equal(restored.backupId, b1.backupId);
  assert.deepEqual(fs.readFileSync(logPath), bytesOriginal);
});

await test('sqlite-snapshot-backup-creation-reuse-and-structured-restore-refusal', async () => {
  const ws = makeTempWorkspace('sqlite-snapshot-');
  const sessionId = 'sqlite-sess-1';
  const header = { version: 4, id: sessionId, createdAt: 1000, isSeeded: false, delegationDepth: 0 };
  const events = [
    { type: 'turn/start', seq: 0, time: 1001, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 1,
      time: 1002,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Keep SQLite safe.' }], source: { kind: 'user' } },
    },
    { type: 'turn/end', seq: 2, time: 1003, data: { turn: 1 } },
  ];
  const fakeSession = {
    id: sessionId,
    seq: events.length,
    header,
    surface: { nodes: [1], replaceGeneration: 2 },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => events,
  };
  const fakePersistence = {
    async stat(id) {
      if (id !== sessionId) return null;
      return { header, revision: 1 };
    },
  };

  const created = await createSessionBackup(ws.backupStore, {
    session: fakeSession,
    sessionPersistence: fakePersistence,
    stateStore: ws.stateStore,
    reason: 'manual',
    reuseIdentical: true,
  });
  assert.equal(created.ok, true);
  assert.equal(created.manifest.source.kind, 'sqlite-snapshot');
  assert.equal(created.manifest.source.rawLogFilename, 'session-snapshot.jsonl.zstd');
  assert.equal(created.manifest.source.encoding, 'zstd');
  assert.equal(created.manifest.source.logPath, null);
  assert.ok(fs.existsSync(created.backupPath));

  const lines = zstdDecompressSync(fs.readFileSync(created.backupPath))
    .toString('utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 1 + events.length);
  assert.equal(lines[0].id, sessionId);
  assert.equal(lines[2].data.id, 'u1');

  const verified = verifySessionBackup(ws.backupStore, sessionId, created.backupId);
  assert.equal(verified.ok, true);

  const reused = await createSessionBackup(ws.backupStore, {
    session: fakeSession,
    sessionPersistence: fakePersistence,
    stateStore: ws.stateStore,
    reason: 'manual',
    reuseIdentical: true,
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.backupId, created.backupId);

  assert.equal(ws.backupStore.list(sessionId)[0].snapshotOnly, true);
  assert.equal(ws.backupStore.summarize(sessionId).items[0].snapshotOnly, true);
  const command = decorateCompactCommand({ name: 'compact', handler() {} }, {
    backupStore: ws.backupStore,
    restoreSessionBackupFor: id => restoreSessionBackup(ws.backupStore, { sessionId: id }),
  });
  const run = rawInput => command.handler({ rawInput, agent: { session: fakeSession } });
  const list = await run('/compact backups');
  assert.match(list.text, /SQLite.*不支持.*还原/);
  assert.doesNotMatch(list.text, /可执行 \/compact restore/);
  const restore = await run('/compact restore');
  assert.equal(restore.kind, 'error');
  assert.match(restore.text, /SQLite.*不支持.*还原/);

  await assert.rejects(
    restoreSessionBackup(ws.backupStore, {
      sessionId,
      backupId: created.backupId,
      sessionPersistence: fakePersistence,
    }),
    (err) => {
      assert.equal(err.code, 'SQLITE_RESTORE_UNSUPPORTED');
      assert.equal(err.backupPath, created.backupPath);
      return true;
    },
  );
});

await test('safe-session-state-readers-and-sqlite-adapter-info-log', async () => {
  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'request/header', seq: 1, data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' }, tools: [{ name: 'read_file' }] } } },
    { type: 'user/message', seq: 2, data: { id: 'u1', role: 'user', content: [] } },
  ];
  const detachedTypeErrorSession = {
    seq: 2,
    baseSeq: 0,
    eventAt: (seq) => events[seq],
    requestHeader() {
      throw new TypeError("Cannot read properties of undefined (reading 'getState')");
    },
    toolHistory() {
      throw new TypeError("Cannot read properties of undefined (reading 'getState')");
    },
  };
  const headerFromFallback = safeSessionRequestHeader(detachedTypeErrorSession);
  assert.equal(headerFromFallback.config.provider, 'deepseek');
  assert.equal(headerFromFallback.tools[0].name, 'read_file');
  assert.equal(safeSessionToolHistory(detachedTypeErrorSession), undefined);

  const unregisteredSession = {
    seq: 0,
    requestHeader() {
      throw Object.assign(new Error('unregistered'), { code: 'SESSION_STATE_UNREGISTERED' });
    },
    toolHistory() {
      throw Object.assign(new Error('unregistered'), { code: 'SESSION_STATE_UNREGISTERED' });
    },
  };
  assert.equal(safeSessionRequestHeader(unregisteredSession), undefined);
  assert.equal(safeSessionToolHistory(unregisteredSession), undefined);

  const unrelatedErrorSession = {
    requestHeader() {
      throw new Error('unrelated bug');
    },
    toolHistory() {
      throw new Error('unrelated tool bug');
    },
  };
  assert.throws(() => safeSessionRequestHeader(unrelatedErrorSession), /unrelated bug/);
  assert.throws(() => safeSessionToolHistory(unrelatedErrorSession), /unrelated tool bug/);

  const infos = [];
  const warns = [];
  let injectCb = null;
  const fakeCtx = {
    scope: { runtime: {} },
    on() {},
    provide() {},
    logger: { info: (m) => infos.push(String(m)), warn: (m) => warns.push(String(m)) },
    inject(deps, cb) {
      if (Array.isArray(deps) && deps[0] === 'sessionPersistence' && deps[1] === 'sessions') {
        injectCb = cb;
      }
    },
  };
  applyWeavePlugin(fakeCtx, {});
  assert.equal(typeof injectCb, 'function');
  let providedTx = false;
  injectCb({
    sessionPersistence: { compactStorage() {}, markerPath() {} },
    sessions: { get() {}, list() { return []; } },
    logger: fakeCtx.logger,
    provide() { providedTx = true; },
  });
  assert.equal(providedTx, false);
  assert.equal(warns.some((m) => m.includes('stock transaction support unavailable')), false);
  assert.equal(infos.some((m) => m.includes('SQLite persistence')), true);
});

await test('safe-session-request-header-reads-seq-zero-header-on-detached-fallback', async () => {
  const seqZeroEvents = [
    { type: 'request/header', seq: 0, data: { header: { config: { provider: 'anthropic', model: 'claude-3-7' } } } },
    { type: 'user/message', seq: 1, data: { id: 'u0', role: 'user', content: [] } },
  ];
  const detachedSeqZeroSession = {
    seq: 1,
    eventAt: (seq) => seqZeroEvents[seq],
    requestHeader() {
      throw new TypeError("Cannot read properties of undefined (reading 'getState')");
    },
  };
  const header = safeSessionRequestHeader(detachedSeqZeroSession);
  assert.equal(header?.config?.provider, 'anthropic');
  assert.equal(header?.config?.model, 'claude-3-7');
});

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
