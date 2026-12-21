// Durable session memory and billing counters. All mutations take an owned file lock.
// Neither scheduling nor surface updates belong here. Fail closed on unknown identity,
// corrupt payloads and concurrent writers, including writers in other workers.

import { createHash, randomUUID } from 'node:crypto';
import { threadId } from 'node:worker_threads';
import {
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { atomicReplaceSync } from './atomic-replace.js';

const SESSION_MEMORY_KIND = 'compaction-weave/session-memory';
const SESSION_MEMORY_VERSION = 1;
const MAX_SESSION_MEMORY_BYTES = 4 * 1024 * 1024;
const STALE_UNPARSEABLE_LOCK_MS = 5000;
const STALE_FOREIGN_WORKER_LOCK_MS = 30000;
export const SHA256_RE = /^[a-f0-9]{64}$/;

export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const isPlainObject = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function makeError(code, message, extra = undefined) {
  return Object.assign(new Error(message), { code, ...(extra ?? {}) });
}

const ACTIVE_LOCK_TOKENS = (globalThis[Symbol.for('dsh-compaction-weave.activeLockTokens')] ??= new Set());

function sameFileIdentity(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

function inspectStaleLockAction(lockPath) {
  let stat;
  let raw;
  try {
    stat = statSync(lockPath, { bigint: true });
    raw = readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { action: 'retry', stat: null };
    return { action: 'locked', stat: null };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (isPlainObject(parsed) && parsed.released === true) {
    return { action: 'unlink', stat };
  }
  const validSchema =
    isPlainObject(parsed) &&
    Number.isSafeInteger(parsed.pid) &&
    parsed.pid > 0 &&
    (parsed.threadId === undefined || (Number.isSafeInteger(parsed.threadId) && parsed.threadId >= 0)) &&
    (parsed.at === undefined || (typeof parsed.at === 'string' && Number.isFinite(Date.parse(parsed.at)))) &&
    (parsed.token === undefined || (typeof parsed.token === 'string' && parsed.token.length > 0));

  if (!validSchema) {
    const ageMs = Date.now() - Number(stat.mtimeMs);
    return { action: Number.isFinite(ageMs) && ageMs >= STALE_UNPARSEABLE_LOCK_MS ? 'unlink' : 'locked', stat };
  }
  if (parsed.pid === process.pid) {
    if (parsed.threadId === threadId && typeof parsed.token === 'string' && parsed.token.length > 0) {
      return { action: ACTIVE_LOCK_TOKENS.has(parsed.token) ? 'locked' : 'unlink', stat };
    }
    const mtimeAgeMs = Date.now() - Number(stat.mtimeMs);
    const parsedAtMs = typeof parsed.at === 'string' ? Date.parse(parsed.at) : Number.NaN;
    const parsedAgeMs = Number.isFinite(parsedAtMs) ? Date.now() - parsedAtMs : Number.NaN;
    const ageMs =
      Number.isFinite(mtimeAgeMs) && Number.isFinite(parsedAgeMs)
        ? Math.max(mtimeAgeMs, parsedAgeMs)
        : Number.isFinite(mtimeAgeMs)
          ? mtimeAgeMs
          : parsedAgeMs;
    return { action: Number.isFinite(ageMs) && ageMs >= STALE_FOREIGN_WORKER_LOCK_MS ? 'unlink' : 'locked', stat };
  }
  try {
    process.kill(parsed.pid, 0);
    return { action: 'locked', stat };
  } catch (error) {
    if (error?.code === 'ESRCH') return { action: 'unlink', stat };
    return { action: 'locked', stat };
  }
}

function reclaimStaleFile(targetPath, expectedStat, makeLockedError) {
  try {
    const preStat = statSync(targetPath, { bigint: true });
    if (!sameFileIdentity(preStat, expectedStat)) {
      throw makeLockedError(new Error('lock file identity changed before stale reclaim'));
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (error?.code === 'SESSION_MEMORY_LOCKED') throw error;
    throw makeLockedError(error);
  }
  const staleTmp = `${targetPath}.dead.${process.pid}.${randomUUID()}`;
  try {
    renameSync(targetPath, staleTmp);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw makeLockedError(error);
  }
  try {
    const movedStat = statSync(staleTmp, { bigint: true });
    if (!sameFileIdentity(movedStat, expectedStat)) {
      if (!existsSync(targetPath)) {
        restoreDisplacedLock(staleTmp, targetPath);
      }
      throw makeLockedError(new Error('lock file identity changed during stale reclaim'));
    }
    unlinkSync(staleTmp);
  } catch (error) {
    if (error?.code === 'SESSION_MEMORY_LOCKED') throw error;
    if (error?.code !== 'ENOENT') throw makeLockedError(error);
  }
}

function restoreDisplacedLock(moved, original) {
  try {
    renameSync(moved, original);
  } catch {}
}

function closeLock(fd) {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {}
}

// On hosts which still deny unlink, publish a release marker only on our own inode.
function markLockReleased(path, token, ownerStat) {
  let fd;
  try {
    fd = openSync(path, 'r+');
    if (!sameFileIdentity(fstatSync(fd, { bigint: true }), ownerStat)) return;
    ftruncateSync(fd, 0);
    writeSync(fd, JSON.stringify({ released: true, pid: process.pid, token, at: new Date().toISOString() }), 0, 'utf8');
  } catch {
  } finally {
    closeLock(fd);
  }
}

function releaseOwnedLock(path, { fd, token, ownerStat }) {
  closeLock(fd);
  try {
    if (!sameFileIdentity(statSync(path, { bigint: true }), ownerStat)) return;
    unlinkSync(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') markLockReleased(path, token, ownerStat);
  } finally {
    ACTIVE_LOCK_TOKENS.delete(token);
  }
}

function acquireLock(path) {
  const fd = openSync(path, 'wx', 0o600);
  const token = randomUUID();
  ACTIVE_LOCK_TOKENS.add(token);
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, threadId, token, at: new Date().toISOString() }));
    return { fd, token, ownerStat: fstatSync(fd, { bigint: true }) };
  } catch (error) {
    ACTIVE_LOCK_TOKENS.delete(token);
    closeLock(fd);
    try {
      unlinkSync(path);
    } catch {}
    throw error;
  }
}

function retryLock(path, locked) {
  try {
    return acquireLock(path);
  } catch (error) {
    if (error?.code === 'EEXIST') throw locked(error);
    throw error;
  }
}

function reclaimIfStale(path, locked, cause) {
  const inspected = inspectStaleLockAction(path);
  if (inspected.action === 'locked') throw locked(cause);
  if (inspected.action === 'unlink') reclaimStaleFile(path, inspected.stat, locked);
}

function acquireReclaimGate(gate, locked) {
  try {
    return acquireLock(gate);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw locked(error);
    reclaimIfStale(gate, locked, error);
    try {
      return acquireLock(gate);
    } catch (retryError) {
      throw locked(retryError);
    }
  }
}

// Serialize reclamation and verify the gate on both sides of the stale rename.
function acquireStoreLock(path) {
  const locked = (cause) => makeError('SESSION_MEMORY_LOCKED', `session memory store is locked: ${path}`, { cause });
  try {
    return acquireLock(path);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const inspected = inspectStaleLockAction(path);
    if (inspected.action === 'locked') throw locked(error);
    if (inspected.action !== 'unlink') return retryLock(path, locked);
    const gate = `${path}.reclaim`;
    const owner = acquireReclaimGate(gate, locked);
    try {
      if (!sameFileIdentity(statSync(gate, { bigint: true }), owner.ownerStat)) throw locked(error);
      reclaimIfStale(path, locked, error);
      if (!sameFileIdentity(statSync(gate, { bigint: true }), owner.ownerStat)) throw locked(error);
      return retryLock(path, locked);
    } finally {
      releaseOwnedLock(gate, owner);
    }
  }
}

/**
 * Validate a persisted or candidate session memory payload, enforcing exact
 * `coveredThroughSeq` watermark alignment with `coveredSeqs.at(-1)` and `range.end`.
 * @param {unknown} memory
 * @returns {boolean}
 */
export function validateMemoryPayload(memory) {
  if (!isPlainObject(memory)) return false;
  if (typeof memory.sourceHash !== 'string' || !SHA256_RE.test(memory.sourceHash)) return false;
  if (typeof memory.policyFingerprint !== 'string' || !SHA256_RE.test(memory.policyFingerprint)) return false;
  if (
    !Array.isArray(memory.coveredSeqs) ||
    memory.coveredSeqs.length === 0 ||
    memory.coveredSeqs.some((s) => !Number.isSafeInteger(s) || s < 0) ||
    new Set(memory.coveredSeqs).size !== memory.coveredSeqs.length
  ) {
    return false;
  }
  if (!Number.isSafeInteger(memory.coveredThroughSeq) || memory.coveredThroughSeq < 0) return false;
  if (memory.coveredThroughSeq !== memory.coveredSeqs.at(-1)) return false;
  if (typeof memory.rawText !== 'string' || memory.rawText.trim().length === 0) return false;
  if (memory.range !== undefined) {
    if (
      !isPlainObject(memory.range) ||
      !Number.isSafeInteger(memory.range.start) ||
      !Number.isSafeInteger(memory.range.end) ||
      memory.range.start !== memory.coveredSeqs[0] ||
      memory.range.end !== memory.coveredSeqs.at(-1) ||
      memory.range.end !== memory.coveredThroughSeq
    ) {
      return false;
    }
  }
  if (memory.language !== undefined && memory.language !== 'zh' && memory.language !== 'en') return false;
  if (memory.provider !== undefined && memory.provider !== null && typeof memory.provider !== 'string') return false;
  if (memory.model !== undefined && memory.model !== null && typeof memory.model !== 'string') return false;
  if (memory.usage !== undefined && memory.usage !== null && !isPlainObject(memory.usage)) return false;
  if (
    memory.tokens !== undefined &&
    (typeof memory.tokens !== 'number' || !Number.isFinite(memory.tokens) || memory.tokens < 0)
  ) {
    return false;
  }
  if (memory.updatedAt !== undefined && (typeof memory.updatedAt !== 'string' || memory.updatedAt.trim().length === 0)) {
    return false;
  }
  return true;
}

/**
 * Durable per-session store for background session memory, per-cycle billing
 * counters (`callsUsed`, reset after committed Weave compaction checkpoints), and
 * monotonic lifetime call counters (`totalCallsUsed`). Verifies SHA-256 checksums
 * and fails closed on corruption.
 */
export class SessionMemoryStore {
  /** @param {string} root */
  constructor(root) {
    if (typeof root !== 'string' || !root.trim()) {
      throw makeError('SESSION_MEMORY_INVALID', 'SessionMemoryStore requires a root directory.');
    }
    this.root = resolve(root);
  }

  /** @param {string} sessionId */
  file(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw makeError('SESSION_MEMORY_INVALID', 'session memory requires a non-empty session id');
    }
    return join(this.root, `${digest(sessionId)}.json`);
  }

  /**
   * Read and verify the stored session memory record for `sessionId`.
   * Returns `null` if absent (`ENOENT`), and throws fail-closed (`SESSION_MEMORY_CORRUPT`)
   * if unreadable, malformed, or checksum/identity/watermark verification fails.
   * @param {string} sessionId
   * @returns {{ callsUsed: number, memory: object|null } | null}
   */
  read(sessionId) {
    const file = this.file(sessionId);
    let record;
    try {
      const stat = statSync(file);
      if (stat.size > MAX_SESSION_MEMORY_BYTES) {
        throw makeError('SESSION_MEMORY_CORRUPT', 'session memory record exceeds storage bound');
      }
      record = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      if (error?.code === 'SESSION_MEMORY_CORRUPT') throw error;
      throw makeError('SESSION_MEMORY_CORRUPT', `session memory unreadable: ${error?.message ?? error}`);
    }
    if (!isPlainObject(record)) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory record must be an object');
    }
    const { kind, version, sessionId: storedId, data, checksum } = record;
    if (
      kind !== SESSION_MEMORY_KIND ||
      version !== SESSION_MEMORY_VERSION ||
      storedId !== sessionId ||
      !isPlainObject(data) ||
      typeof checksum !== 'string' ||
      checksum !== digest(JSON.stringify({ kind, version, sessionId: storedId, data }))
    ) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory identity or checksum mismatch');
    }
    if (!Number.isSafeInteger(data.callsUsed) || data.callsUsed < 0) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory has invalid callsUsed counter');
    }
    const totalCallsUsed = data.totalCallsUsed === undefined ? data.callsUsed : data.totalCallsUsed;
    if (!Number.isSafeInteger(totalCallsUsed) || totalCallsUsed < data.callsUsed) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory has invalid totalCallsUsed counter');
    }
    if (data.memory !== null && !validateMemoryPayload(data.memory)) {
      throw makeError('SESSION_MEMORY_CORRUPT', 'session memory payload failed schema validation');
    }
    return {
      callsUsed: data.callsUsed,
      totalCallsUsed,
      memory: data.memory === null ? null : JSON.parse(JSON.stringify(data.memory)),
    };
  }

  _withLock(sessionId, fn) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const file = this.file(sessionId);
    const lock = `${file}.lock`;
    const owner = acquireStoreLock(lock);
    try {
      return fn(file);
    } finally {
      releaseOwnedLock(lock, owner);
    }
  }

  _writeAtomic(file, sessionId, callsUsed, memory, options = {}) {
    if (!Number.isSafeInteger(callsUsed) || callsUsed < 0) {
      throw makeError('SESSION_MEMORY_INVALID', 'callsUsed must be a non-negative safe integer');
    }
    if (memory !== null && !validateMemoryPayload(memory)) {
      throw makeError('SESSION_MEMORY_INVALID', 'session memory payload is invalid');
    }
    let snapshotMemory = null;
    if (memory !== null) {
      try {
        snapshotMemory = JSON.parse(JSON.stringify(memory));
      } catch {
        throw makeError('SESSION_MEMORY_INVALID', 'session memory payload is not JSON-serializable');
      }
      if (!validateMemoryPayload(snapshotMemory)) {
        throw makeError('SESSION_MEMORY_INVALID', 'session memory payload is invalid after serialization');
      }
      const maxBytes = options?.maxBytes;
      if (Number.isSafeInteger(maxBytes) && maxBytes > 0) {
        const entryBytes = Buffer.byteLength(JSON.stringify(snapshotMemory), 'utf8');
        if (entryBytes > maxBytes) {
          throw makeError(
            'SESSION_MEMORY_TOO_LARGE',
            `session memory payload (${entryBytes} bytes) exceeds sessionMemoryMaxBytes (${maxBytes})`,
            { bytes: entryBytes, maxBytes },
          );
        }
      }
    }
    const totalCallsUsed = options?.totalCallsUsed === undefined ? callsUsed : options.totalCallsUsed;
    if (!Number.isSafeInteger(totalCallsUsed) || totalCallsUsed < callsUsed) {
      throw makeError('SESSION_MEMORY_INVALID', 'totalCallsUsed must be a safe integer >= callsUsed');
    }
    const data = { callsUsed, totalCallsUsed, memory: snapshotMemory };
    const payload = {
      kind: SESSION_MEMORY_KIND,
      version: SESSION_MEMORY_VERSION,
      sessionId,
      data,
    };
    const record = { ...payload, checksum: digest(JSON.stringify(payload)) };
    const serialized = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SESSION_MEMORY_BYTES) {
      throw makeError('SESSION_MEMORY_INVALID', 'session memory record exceeds storage bound');
    }
    const temp = `${file}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = openSync(temp, 'wx', 0o600);
      writeFileSync(fd, serialized);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      atomicReplaceSync(temp, file, { storageTarget: `session-memory/${basename(file)}` });
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {}
      }
      try {
        unlinkSync(temp);
      } catch {}
    }
    return { callsUsed, totalCallsUsed, memory: snapshotMemory };
  }

  /**
   * Atomically increment per-cycle `callsUsed` and monotonic `totalCallsUsed`
   * (enforcing `maxCalls` against `callsUsed`) and optionally persist a new `memory` payload.
   * @param {string} sessionId
   * @param {((current:{callsUsed:number,nextCallsUsed:number,totalCallsUsed:number,nextTotalCallsUsed:number,memory:object|null})=>any)|{maxCalls?:number,memory?:object|null}} [updater]
   * @param {{ maxCalls?: number, maxBytes?: number }} [options]
   */
  recordAttempt(sessionId, updater = undefined, options = {}) {
    return this._withLock(sessionId, (file) => {
      const current = this.read(sessionId) ?? { callsUsed: 0, totalCallsUsed: 0, memory: null };
      const optionMax = isPlainObject(updater) && updater.maxCalls !== undefined ? updater.maxCalls : options?.maxCalls;
      if (Number.isSafeInteger(optionMax) && optionMax >= 0 && current.callsUsed >= optionMax) {
        throw makeError('SESSION_MEMORY_MAX_CALLS', `session memory max calls (${optionMax}) reached for session`, {
          callsUsed: current.callsUsed,
          maxCalls: optionMax,
        });
      }
      const nextCalls = current.callsUsed + 1;
      const baseTotal = Math.max(current.totalCallsUsed ?? current.callsUsed, current.callsUsed);
      const nextTotalCalls = baseTotal + 1;
      let nextMemory = current.memory;
      if (typeof updater === 'function') {
        const res = updater({
          callsUsed: current.callsUsed,
          nextCallsUsed: nextCalls,
          totalCallsUsed: baseTotal,
          nextTotalCallsUsed: nextTotalCalls,
          memory: current.memory ? JSON.parse(JSON.stringify(current.memory)) : null,
        });
        if (isPlainObject(res)) {
          if (Number.isSafeInteger(res.maxCalls) && res.maxCalls >= 0 && current.callsUsed >= res.maxCalls) {
            throw makeError('SESSION_MEMORY_MAX_CALLS', `session memory max calls (${res.maxCalls}) reached for session`, {
              callsUsed: current.callsUsed,
              maxCalls: res.maxCalls,
            });
          }
          if ('memory' in res && res.memory !== undefined) {
            nextMemory = res.memory;
          } else if ('sourceHash' in res && 'rawText' in res) {
            nextMemory = res;
          }
        }
      } else if (isPlainObject(updater) && 'memory' in updater && updater.memory !== undefined) {
        nextMemory = updater.memory;
      }
      return this._writeAtomic(file, sessionId, nextCalls, nextMemory, { ...options, totalCallsUsed: nextTotalCalls });
    });
  }

  /**
   * Atomically update stored `memory` without incrementing `callsUsed`.
   * @param {string} sessionId
   * @param {object|null} memory
   * @param {{ maxBytes?: number }} [options]
   */
  saveMemory(sessionId, memory, options = {}) {
    return this._withLock(sessionId, (file) => {
      const current = this.read(sessionId) ?? { callsUsed: 0, totalCallsUsed: 0, memory: null };
      const totalCallsUsed = Math.max(current.totalCallsUsed ?? current.callsUsed, current.callsUsed);
      return this._writeAtomic(file, sessionId, current.callsUsed, memory, { ...options, totalCallsUsed });
    });
  }

  /**
   * Clear stored `memory` while preserving `callsUsed` by default so deleting cached
   * memory cannot reset the per-cycle billing fuse unless `resetCycle: true` (after a
   * committed compaction checkpoint) or explicit `keepBillingCounter: false` is passed.
   * @param {string} sessionId
   * @param {{ keepBillingCounter?: boolean, resetCycle?: boolean }} [options]
   */
  clear(sessionId, { keepBillingCounter = true, resetCycle = false } = {}) {
    return this._withLock(sessionId, (file) => {
      const current = this.read(sessionId);
      if (current === null) return false;
      const currentTotal = Math.max(current.totalCallsUsed ?? current.callsUsed, current.callsUsed);
      if (resetCycle === true) {
        this._writeAtomic(file, sessionId, 0, null, { totalCallsUsed: currentTotal });
        return true;
      }
      if (keepBillingCounter === false) {
        this._writeAtomic(file, sessionId, 0, null, { totalCallsUsed: 0 });
        return true;
      }
      this._writeAtomic(file, sessionId, current.callsUsed, null, { totalCallsUsed: currentTotal });
      return true;
    });
  }

  /** Reset current-cycle `callsUsed` to 0 after a committed compaction while keeping monotonic `totalCallsUsed`. */
  resetCycle(sessionId) {
    return this.clear(sessionId, { resetCycle: true });
  }

  /** Explicitly remove all persisted session memory records and billing counters under `this.root`. */
  resetAll() {
    if (!existsSync(this.root)) return 0;
    let removed = 0;
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith('.json') && !name.endsWith('.tmp') && !name.endsWith('.lock')) continue;
      try {
        unlinkSync(join(this.root, name));
        if (name.endsWith('.json')) removed += 1;
      } catch {}
    }
    return removed;
  }
}
