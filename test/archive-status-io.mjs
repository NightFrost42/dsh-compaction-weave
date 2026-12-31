import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';

import { resolveConfig } from '../lib/config.js';
import { CompactionArchive } from '../lib/history.js';
import { createStatusInspector } from '../lib/index-status.js';
import { CompactionProgressTracker } from '../lib/progress-tracker.js';
import { SessionBackupStore } from '../lib/session-backup.js';

const liveSessionId = 'status-io-live';
const orphanSessionId = 'status-io-orphan';
const warnBytes = 1;
const backupBytes = 23;

async function seedArchive(root, archive, backupStore) {
  const entries = [{ seq: 1, text: 'synthetic archive entry' }];
  const compressed = await archive.writeSpan({ sessionId: liveSessionId, compactionId: 'live', entries });
  assert.ok(compressed, 'live zstd span was written');

  // Use the real writer to produce a checksum-valid plaintext span for the old format.
  const staging = new CompactionArchive({ root: join(root, 'staging') });
  const staged = await staging.writeSpan({ sessionId: orphanSessionId, compactionId: 'orphan', entries });
  assert.ok(staged, 'staged zstd span was written');
  const legacy = zstdDecompressSync(await readFile(staged));
  const orphanDir = archive.dirFor(orphanSessionId);
  await mkdir(orphanDir, { recursive: true });
  await writeFile(join(orphanDir, 'orphan.jsonl'), legacy);

  await mkdir(backupStore.root, { recursive: true });
  await writeFile(join(backupStore.root, 'synthetic-backup.bin'), Buffer.alloc(backupBytes));

  const liveDir = archive.dirFor(liveSessionId);
  const liveFiles = await readdir(liveDir);
  const liveSizes = await Promise.all(liveFiles.map(async name => (await stat(join(liveDir, name))).size));
  // Root files and nested attachments count towards size, but are not spans.
  await writeFile(join(archive.root, 'extra.jsonl'), 'abc');
  await mkdir(join(liveDir, 'files'));
  await writeFile(join(liveDir, 'files', 'note.jsonl'), 'defg');
  const totalBytes = 7 + legacy.length + liveSizes.reduce((sum, size) => sum + size, 0);
  return { totalBytes, legacyBytes: legacy.length };
}

async function waitForWarning(poll, matches = () => true) {
  const deadline = performance.now() + 3000;
  do {
    await delay(10);
    const warning = poll().archiveWarning;
    if (warning && matches(warning)) return warning;
  } while (performance.now() < deadline);
  assert.fail('archive warning did not appear after background refresh');
}

const root = await mkdtemp(join(process.env.WEAVE_TEST_ROOT ?? tmpdir(), 'weave-status-io-'));
const fullAudits = [];
const results = [];
const passed = name => results.push({ name, pass: true });
const original = { readdir, readFile };
const realNow = Date.now;
try {
  const archive = new CompactionArchive({ root: join(root, 'archive') });
  const backupStore = new SessionBackupStore({ root: join(root, 'backups') });
  const { totalBytes, legacyBytes } = await seedArchive(root, archive, backupStore);
  const getStorageStats = archive.getStorageStats.bind(archive);
  archive.getStorageStats = options => {
    const audit = getStorageStats(options);
    fullAudits.push(audit);
    return audit;
  };

  const session = { id: liveSessionId };
  const sessions = new Map([[session.id, session]]);
  const persistence = { list: async () => [{ id: liveSessionId }] };
  const engineConfig = { archiveWarnBytes: warnBytes, archiveDir: archive.root };
  const resolvedStartup = resolveConfig(engineConfig);
  const engine = { archive, backupStore, config: resolvedStartup.config };
  const mount = {
    registry: {
      runtime: {
        getDefaultEngine: () => engine,
        getEngineForSession: () => engine,
        getBiliConflict: () => null,
      },
      liveEngines: new Set([engine]),
      activeCompactions: new Map(),
      resolveEngineActivity: () => ({ engineActive: true, engineInactiveReason: null }),
    },
    getSessions: () => sessions,
    getPersistence: () => persistence,
    engineConfig,
    resolvedStartup,
    summaryConfigPath: join(root, 'summary-config.json'),
    defaultArchiveStore: archive,
    backupStore,
    progressTracker: new CompactionProgressTracker(),
  };
  const inspector = createStatusInspector(mount);
  const poll = () => inspector.compactionStatus(liveSessionId);
  let scans = 0, bodyReads = 0, failScan = false;
  let pausedScan;
  let now = realNow();
  Date.now = () => now;
  fs.readdir = async (path, ...args) => {
    if (path === archive.root) {
      scans += 1;
      if (failScan) throw new Error('temporary read failure');
      if (pausedScan) {
        const { promise } = pausedScan;
        pausedScan = null;
        return promise;
      }
    }
    return original.readdir(path, ...args);
  };
  fs.readFile = async (path, ...args) => {
    if (String(path).endsWith('.jsonl.zstd')) bodyReads += 1;
    return original.readFile(path, ...args);
  };
  syncBuiltinESMExports();

  for (let i = 0; i < 3; i += 1) assert.equal(poll().archiveWarning ?? null, null);
  assert.equal(fullAudits.length, 0, 'cold polls must not start a full archive audit');
  const warning = await waitForWarning(poll);
  assert.deepEqual(warning, { warnExceeded: true, totalBytes, warnBytes, legacyPlainSpanCount: 1 });
  now += 16_000;
  for (let i = 0; i < 3; i += 1) assert.deepEqual(poll().archiveWarning, warning);
  assert.equal(scans, 1, 'concurrent polls and unchanged roots share a single scan');
  assert.equal(bodyReads, 0);
  assert.equal(fullAudits.length, 0, 'background refresh and warm polls must not run a full archive audit');
  engine.config = { ...engine.config, archiveWarnBytes: totalBytes + 1 };
  assert.equal(poll().archiveWarning ?? null, null);
  engine.config = { ...engine.config, archiveWarnBytes: totalBytes };
  assert.equal(poll().archiveWarning.totalBytes, totalBytes);
  engine.config = resolvedStartup.config;
  passed('cold and warm polls only read metadata and apply the live threshold');

  const [audit, concurrent] = await Promise.all([
    inspector.collectArchiveStorageSummary(engine), inspector.collectArchiveStorageSummary(engine),
  ]);
  assert.deepEqual(audit, concurrent);
  assert.equal(bodyReads, 1);
  assert.equal(fullAudits.length, 1, 'explicit collection must run the full audit');
  assert.equal(audit.totalBytes, totalBytes);
  assert.equal(audit.backupBytes, backupBytes);
  assert.equal(audit.sessionCount, 2);
  assert.equal(audit.spanCount, 2);
  assert.equal(audit.legacyPlainSpanCount, 1);
  assert.equal(audit.legacyPlainSpanBytes, legacyBytes);
  assert.equal(audit.orphanProbeAvailable, true);
  assert.equal(audit.orphanSessionCount, 1);
  assert.equal(audit.orphanBytes, legacyBytes);
  assert.equal(audit.ambiguousSessionCount, 0);
  passed('concurrent explicit requests share a full audit including backups and orphans');

  const sibling = new CompactionArchive({ root: archive.root });
  mount.registry.liveEngines.add({ archive: sibling });
  assert.ok(await sibling.writeSpan({ sessionId: liveSessionId, compactionId: 'extra', entries: [{ seq: 2 }] }));
  await waitForWarning(poll, w => w.totalBytes > totalBytes);
  await sibling.deleteSpan(liveSessionId, 'extra');
  await waitForWarning(poll, w => w.totalBytes === totalBytes);
  assert.equal(bodyReads, 1, 'same-root changes refresh metadata without reading any span bodies');
  passed('writes and deletions from a sibling engine invalidate usage');

  // An older engine may expose just the root. Its usage must stay separate.
  engine.archive = { root: join(root, 'other') };
  await mkdir(engine.archive.root);
  await writeFile(join(engine.archive.root, 'other.bin'), 'other');
  assert.equal(poll().archiveWarning ?? null, null);
  assert.equal((await waitForWarning(poll)).totalBytes, 5);
  engine.archive = archive;
  assert.deepEqual(poll().archiveWarning, warning);
  passed('older engines use their own root without requiring a new archive method');

  now += 5 * 60_000;
  failScan = true;
  const beforeFailure = scans;
  assert.deepEqual(poll().archiveWarning, warning);
  await tick();
  assert.deepEqual(poll().archiveWarning, warning);
  assert.equal(scans, beforeFailure + 1, 'do not retry failed scans on every poll');
  failScan = false;
  await writeFile(join(archive.root, 'external'), 'changed');
  now += 15_000;
  await waitForWarning(poll, w => w.totalBytes === totalBytes + 7);
  assert.equal(scans, beforeFailure + 2);
  passed('failed metadata scans preserve the last warning and retry after a delay');

  engine.config = { ...engine.config, archiveWarnBytes: 0 };
  assert.equal(poll().archiveWarning ?? null, null);
  const disabledInspector = createStatusInspector(mount);
  assert.equal(disabledInspector.compactionStatus(liveSessionId).archiveWarning ?? null, null);
  assert.equal(scans, beforeFailure + 2, 'disabled warnings skip metadata scans too');
  assert.equal(fullAudits.length, 1, 'disabled warnings must not trigger a full archive audit');
  passed('disabled warnings skip archive I/O');

  engine.config = resolvedStartup.config;
  inspector.invalidateArchiveStats();
  const slow = Promise.withResolvers();
  pausedScan = slow;
  assert.equal(poll().archiveWarning ?? null, null);
  assert.equal(pausedScan, null);
  const refreshed = await inspector.collectArchiveStorageSummary(engine, { force: true });
  assert.equal(poll().archiveWarning.totalBytes, refreshed.totalBytes);
  slow.resolve([]);
  await tick();
  assert.equal(poll().archiveWarning.totalBytes, totalBytes + 7);
  passed('a stale background scan cannot overwrite a newer manual audit');
} finally {
  Object.assign(fs, original);
  syncBuiltinESMExports();
  Date.now = realNow;
  await Promise.allSettled(fullAudits);
  await rm(root, { recursive: true, force: true });
}

console.log(JSON.stringify({ results }, null, 2));
