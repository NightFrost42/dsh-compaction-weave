// Deterministic, zero-LLM local workspace disk-state check at compaction time.
// Compaction summaries capture point-in-time historical turns; deliverables or
// paths mentioned in older turns can be deleted or altered outside the snapshot.
// Checking local workspace paths strictly inside verified snapshot directories
// prevents handoff checkpoints from presenting missing files as still on disk.

import { indexVisibleMessages } from './types.js';

/** @import { UniversalSnapshot, ToolInvocation } from './types.js' */
/**
 * @typedef {{rawAbs:string,real:string}} Root
 * @typedef {{seq:number,root:Root|null}} Change
 * @typedef {Root[] & {cwdTimeline?:Change[]}} Roots
 * @typedef {{raw:string,preferredRoot?:Root|null}} Candidate
 * @typedef {{resolved:string,display:string}} Resolved
 * @typedef {{token:string,endsWithSlash:boolean}} Token
 * @typedef {Map<string,string|{err:unknown}>} DirectoryCache
 * @typedef {{dirCache?:DirectoryCache,preferredRoot?:Root|null,requireUnambiguousRelative?:boolean}} ResolveOptions
 * @typedef {{snapshot?:UniversalSnapshot|null,shadowedSeqs?:number[],workspaceRoots?:string[],archivedFiles?:string[],
 *   summaryText?:string,maxPaths?:number,spanEndTimeMs?:number|null}} ProbeOptions
 * @typedef {{windows:boolean,realpathSync:(path:string)=>string,statSync:(path:string)=>{isDirectory:()=>boolean,mtimeMs:number},
 *   basename:(path:string)=>string,dirname:(path:string)=>string,isAbsolute:(path:string)=>boolean,
 *   relative:(from:string,to:string)=>string,resolve:(...paths:string[])=>string}} WorkspaceIO
 */

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]]+/gi;
const FENCE_RE = /```[\s\S]*?```/g;
const REF_TAG_RE = /<untrusted_reference\b[^>]*>[\s\S]*?<\/untrusted_reference>/gi;
const QUOTED_TAG_RE = /<quoted_text\b[^>]*>[\s\S]*?<\/quoted_text>/gi;
const DISK_CHECK_TAG_RE = /<disk-state-check\b[^>]*>[\s\S]*?<\/disk-state-check>/gi;
const ACTIVE_FILES_TAG_RE = /<active-workspace-files\b[^>]*>[\s\S]*?<\/active-workspace-files>/gi;
const MISSING_FILE_ATTACHMENTS_TAG_RE = /<missing-file-attachments\b[^>]*>[\s\S]*?<\/missing-file-attachments>/gi;

// A closing brace may be internal to a directory such as sandbox.{id}/, or delimit prose.
const WIN_ABS_PATH_RE = /[A-Za-z]:[/\\](?:[^\s"'`<>|*?\])},;：，。(\[\u2026]|}(?=[/\\\w-]))+/g;
const POSIX_KNOWN_PREFIX_RE =
  /(?:^|[\s"'`(（[,:：])(\/(?:home|Users|tmp|var|private|opt|srv|mnt|data|workspace|work|app|root|etc|usr)\/(?:[^\s"'`<>|*?\])},;：，。(\[\u2026]|}(?=[/\\\w-]))+)/g;
const POSIX_ABS_TOKEN_RE = /\/(?:[^\s"'`<>|*?\])},;：，。(\[\u2026]|}(?=[/\\\w-]))+/g;
const BACKTICK_REL_PATH_RE = /`([^`\r\n]{2,180})`/g;

/** @param {string} text @param {number} start @param {number} end */
function hasEllipsisBoundary(text, start, end) {
  if (start > 0) {
    if (text[start - 1] === '\u2026') return true;
    if (start >= 3 && text.slice(start - 3, start) === '...') return true;
  }
  if (end < text.length) {
    if (text[end] === '\u2026') return true;
    if (end + 3 <= text.length && text.slice(end, end + 3) === '...') return true;
  }
  return false;
}

const ARCHIVED_FILES_LINE_RE = /Archived files:\s*((?:(?!\.\s*Folded archives:)[^\r\n])+)/g;

/** @param {Roots} rootRecords @param {number} seq */
export function resolveRootAtSeq(rootRecords, seq) {
  const timeline = rootRecords?.cwdTimeline;
  if (Array.isArray(timeline) && timeline.length > 0) {
    if (Number.isSafeInteger(seq)) {
      for (let i = timeline.length - 1; i >= 0; i -= 1) {
        if (timeline[i].seq <= seq) {
          const root = timeline[i].root ?? null;
          return { root, ambiguous: root === null };
        }
      }
    }
    return {
      root: rootRecords.length === 1 ? rootRecords[0] : null,
      ambiguous: rootRecords.length !== 1,
    };
  }
  if (Array.isArray(rootRecords) && rootRecords.length === 1) {
    return { root: rootRecords[0], ambiguous: false };
  }
  return { root: null, ambiguous: Array.isArray(rootRecords) && rootRecords.length > 1 };
}

// Only direct, visible calls are available on hosts without a log.
/** @param {UniversalSnapshot|null|undefined} snapshot @param {readonly number[]} seqs
 * @param {'paths'|'reinject'} [purpose] @returns {readonly ToolInvocation[]} */
export function readWorkspaceInvocations(snapshot, seqs, purpose = 'reinject') {
  if (!snapshot || !Array.isArray(seqs) || !seqs.length) return [];
  if (snapshot.history?.getToolInvocations) return snapshot.history.getToolInvocations(seqs, purpose);
  const visible = indexVisibleMessages(snapshot.visible);
  const calls = [];
  for (const seq of seqs) {
    const row = visible.get(seq);
    if (!row || row.kind !== 'message') continue;
    if (row.rawMeta?.isToolCall) {
      const { callId, toolName, toolArguments: rawArgs } = row.rawMeta;
      calls.push({ eventSeq: seq, toolCallSeq: seq, callId, toolName, rawArgs });
    } else if (row.role === 'assistant') {
      for (const block of row.blocks) {
        if (block.type !== 'tool-call' && (purpose === 'paths' || block.type !== 'tool_use')) continue;
        const fields = /** @type {Record<string,unknown>} */ (block);
        calls.push({ eventSeq: seq, callId: fields.callId ?? fields.id, toolName: fields.toolName ?? fields.name,
          rawArgs: purpose === 'paths' ? fields.arguments ?? fields.args : fields.args ?? fields.arguments ?? fields.input });
      }
    }
  }
  return calls;
}

/** @param {unknown} error */
function isMissing(error) {
  return error && typeof error === 'object' && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/** @param {WorkspaceIO} io */
export function createDiskLiveness(io) {
  const { realpathSync, statSync, basename, dirname, isAbsolute, relative, resolve, windows } = io;

  /** @param {string} p */
  function normalizeCompareKey(p) {
    return windows ? p.toLowerCase() : p;
  }

  /** @param {unknown} raw */
  function isDisallowedPathRoot(raw) {
    if (typeof raw !== 'string') return true;
    const trimmed = raw.trim();
    if (!trimmed) return true;
    if (/^(\\\\|\/\/)/.test(trimmed)) return true;
    if (/^\\\\[.?]\\/.test(trimmed)) return true;
    return !isAbsolute(trimmed);
  }

  /** @param {unknown} raw @param {Roots} out @param {Set<string>} seen */
  function addVerifiedRoot(raw, out, seen) {
    if (typeof raw !== 'string' || isDisallowedPathRoot(raw)) return null;
    const trimmed = raw.trim();
    const abs = resolve(trimmed);
    let real = abs;
    try {
      const st = statSync(abs);
      if (!st.isDirectory()) return null;
      real = realpathSync(abs);
    } catch {
      return null;
    }
    const key = normalizeCompareKey(real);
    if (seen.has(key)) {
      return out.find((entry) => normalizeCompareKey(entry.real) === key) ?? null;
    }
    seen.add(key);
    const record = { rawAbs: abs, real };
    out.push(record);
    return record;
  }

  /** @param {UniversalSnapshot|null|undefined} snapshot @param {readonly string[]} [explicitRoots] */
  function resolveSessionRootRecords(snapshot, explicitRoots = []) {
    /** @type {Roots} */
    const records = [];
    const seen = new Set();
    /** @type {Change[]} */
    const timeline = [];

    if (Array.isArray(explicitRoots)) {
      for (const root of explicitRoots) addVerifiedRoot(root, records, seen);
    }
    const initialRoot = addVerifiedRoot(snapshot?.workspaceRoots?.initial, records, seen);
    if (initialRoot) timeline.push({ seq: -1, root: initialRoot });
    for (const {seq, path} of snapshot?.history?.getWorkspaceChanges?.() ?? []) {
      timeline.push({ seq, root: addVerifiedRoot(path, records, seen) });
    }

    Object.defineProperty(records, 'cwdTimeline', { value: timeline, enumerable: false });
    return records;
  }

  /**
   * Resolve verified local workspace directory roots for a snapshot.
   * Returns `[]` when no local workspace directory can be verified (remote/synthetic).
   *
   * @param {UniversalSnapshot|null|undefined} snapshot
   * @param {readonly string[]} [explicitRoots]
   * @returns {string[]}
   */
  function resolveSessionWorkspaceRoots(snapshot, explicitRoots = []) {
    return resolveSessionRootRecords(snapshot, explicitRoots).map((entry) => entry.real);
  }

  /** @param {unknown} rawToken */
  function cleanCandidateToken(rawToken) {
    if (typeof rawToken !== 'string') return null;
    let token = rawToken.trim();
    if (!token || token.length > 220) return null;
    if (token.includes('\u2026') || /\.{3,}/.test(token)) return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return null;
    if (/^(\\\\|\/\/)/.test(token) || /^\\\\[.?]\\/.test(token)) return null;
    if (/[*?<>]/.test(token) || token.includes('${')) return null;

    token = token.replace(/[.,;:)\]）】。，；、]+$/, '');
    token = token.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L\d+)?)$/, '');
    token = token.replace(/[.,;:)\]）】。，；、]+$/, '');
    if (!token || token.length < 2) return null;
    if (token.includes('\u2026') || /\.{3,}/.test(token)) return null;

    const endsWithSlash = /[\\/]$/.test(token);
    return { token, endsWithSlash };
  }

  /** @param {string} rootPath @param {string} candidatePath */
  function isInsideRoot(rootPath, candidatePath) {
    const rel = relative(normalizeCompareKey(rootPath), normalizeCompareKey(candidatePath));
    return rel !== '' && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
  }

  /** @param {string} targetPath @param {readonly Root[]} rootRecords @param {Root|null} [preferredRoot] */
  function findMatchingRoot(targetPath, rootRecords, preferredRoot = null) {
    if (
      preferredRoot &&
      (isInsideRoot(preferredRoot.real, targetPath) ||
        (preferredRoot.rawAbs !== preferredRoot.real && isInsideRoot(preferredRoot.rawAbs, targetPath)))
    ) {
      return preferredRoot;
    }
    if (!Array.isArray(rootRecords) || rootRecords.length === 0) return null;
    let best = null;
    for (let i = rootRecords.length - 1; i >= 0; i -= 1) {
      const rec = rootRecords[i];
      if (
        isInsideRoot(rec.real, targetPath) ||
        (rec.rawAbs !== rec.real && isInsideRoot(rec.rawAbs, targetPath))
      ) {
        if (!best || rec.real.length > best.real.length) best = rec;
      }
    }
    return best;
  }

  /** @param {string} resolved @param {Root} primaryRoot @param {boolean} endsWithSlash @param {readonly Root[]} [rootRecords] */
  function toDisplayPath(resolved, primaryRoot, endsWithSlash, rootRecords = []) {
    const matched = findMatchingRoot(resolved, rootRecords, primaryRoot);
    if (!matched) return null;
    let display;
    if (isInsideRoot(matched.real, resolved)) {
      display = relative(matched.real, resolved);
    } else if (matched.rawAbs !== matched.real && isInsideRoot(matched.rawAbs, resolved)) {
      display = relative(matched.rawAbs, resolved);
    } else {
      return null;
    }
    display = display.replaceAll('\\', '/');
    if (!display || isAbsolute(display) || /^[A-Za-z]:\//.test(display) || display.startsWith('..')) {
      return null;
    }
    if (endsWithSlash && !display.endsWith('/')) display += '/';
    return display;
  }

  /** @param {string} current @param {DirectoryCache|null} dirCache */
  function cachedRealpath(current, dirCache) {
    if (!(dirCache instanceof Map)) return realpathSync(current);
    if (dirCache.has(current)) {
      const cached = dirCache.get(current);
      if (typeof cached !== 'string') throw cached?.err;
      return cached;
    }
    try {
      const resolved = realpathSync(current);
      dirCache.set(current, resolved);
      return resolved;
    } catch (err) {
      if (isMissing(err)) {
        dirCache.set(current, { err });
      }
      throw err;
    }
  }

  /** @param {string} candidate @param {DirectoryCache|null} [dirCache] */
  function canonicalWorkspacePath(candidate, dirCache = null) {
    let current = candidate;
    /** @type {string[]} */
    const suffix = [];
    for (;;) {
      try { return { path: resolve(cachedRealpath(current, dirCache), ...suffix), exists: suffix.length === 0 }; }
      catch (error) {
        if (!isMissing(error)) return null;
        const parent = dirname(current);
        if (parent === current) return null;
        suffix.unshift(basename(current));
        current = parent;
      }
    }
  }

  /** @param {Token|null} tokenInfo @param {readonly Root[]} rootRecords @param {DirectoryCache|null} [dirCache] @param {ResolveOptions} [options] */
  function resolveInsideWorkspaceDetailed(tokenInfo, rootRecords, dirCache = null, options = {}) {
    if (!tokenInfo || !rootRecords.length) return null;
    const { token, endsWithSlash } = tokenInfo;
    const sensitive = token.replaceAll('\\', '/').toLowerCase();
    if (/(?:^|\/)\.+(?:env(?:rc|[._-].*)?|npmrc|netrc|pgpass|vault-token)$/.test(sensitive) ||
        /(?:secret|credential)|\.(?:pem|key|p12|pfx|p8|ppk|keystore)$/.test(sensitive)) return null;
    const isAbsToken = isAbsolute(token);
    let rootsToTry;
    if (isAbsToken) {
      rootsToTry = [...rootRecords].reverse();
    } else if (options?.preferredRoot) {
      rootsToTry = [options.preferredRoot];
    } else if (options?.requireUnambiguousRelative && rootRecords.length > 1) {
      return null;
    } else {
      rootsToTry = [...rootRecords].reverse();
    }
    let missing = null;
    for (const root of rootsToTry) {
      const candidate = isAbsToken ? resolve(token) : resolve(root.real, token);
      const candidateRoot = findMatchingRoot(candidate, rootRecords, root);
      if (!candidateRoot) continue;
      const canonical = canonicalWorkspacePath(candidate, dirCache);
      if (!canonical) continue;
      const canonicalRoot = isInsideRoot(candidateRoot.real, canonical.path)
        ? candidateRoot
        : rootRecords.reduce(
            (best, rec) =>
              isInsideRoot(rec.real, canonical.path) && (!best || rec.real.length > best.real.length) ? rec : best,
            /** @type {Root|null} */ (null),
          );
      if (!canonicalRoot) return null;
      const display =
        toDisplayPath(candidate, candidateRoot, endsWithSlash, rootRecords) ??
        toDisplayPath(canonical.path, canonicalRoot, endsWithSlash, rootRecords);
      if (!display) continue;
      const result = { resolved: canonical.path, display, exists: canonical.exists };
      if (canonical.exists) return result;
      missing ??= result;
    }
    return missing;
  }

  /** @param {Token|null} tokenInfo @param {readonly Root[]} rootRecords @param {DirectoryCache|null} [dirCache] @param {ResolveOptions} [options] */
  function resolveInsideWorkspace(tokenInfo, rootRecords, dirCache = null, options = {}) {
    const res = resolveInsideWorkspaceDetailed(tokenInfo, rootRecords, dirCache, options);
    return res ? { resolved: res.resolved, display: res.display } : null;
  }

  /**
   * Clean and resolve a raw candidate path strictly inside verified workspace root records.
   * Returns `{ resolved, display }` or `null` when outside workspace or disallowed.
   *
   * @param {string} rawPath
   * @param {readonly { rawAbs: string, real: string }[]} rootRecords
   * @param {ResolveOptions} [options]
   * @returns {{ resolved: string, display: string } | null}
   */
  function resolvePathInsideWorkspace(rawPath, rootRecords, options = {}) {
    if (!Array.isArray(rootRecords) || rootRecords.length === 0) return null;
    const tokenInfo = cleanCandidateToken(rawPath);
    if (!tokenInfo) return null;
    const dirCache = options?.dirCache instanceof Map ? options.dirCache : null;
    return resolveInsideWorkspace(tokenInfo, rootRecords, dirCache, options);
  }

  /** @param {string} text */
  function stripNonAuthoritativeProse(text) {
    if (typeof text !== 'string' || !text) return '';
    return text
      .replace(ACTIVE_FILES_TAG_RE, ' ')
      .replace(FENCE_RE, ' ')
      .replace(REF_TAG_RE, ' ')
      .replace(QUOTED_TAG_RE, ' ')
      .replace(DISK_CHECK_TAG_RE, ' ')
      .replace(MISSING_FILE_ATTACHMENTS_TAG_RE, ' ')
      .replace(URL_RE, ' ');
  }

  /** @param {string} text */
  function extractArchivedFilesFromProse(text) {
    if (typeof text !== 'string' || !text) return [];
    const out = [];
    for (const match of text.matchAll(ARCHIVED_FILES_LINE_RE)) {
      const rawList = String(match[1] ?? '').trim().replace(/\.$/, '');
      if (!rawList) continue;
      for (const part of rawList.split(',')) {
        const cleaned = part.trim();
        if (cleaned) out.push(cleaned);
      }
    }
    return out;
  }

  /** @param {UniversalSnapshot|null|undefined} snapshot @param {number[]} shadowedSeqs @param {Roots} rootRecords */
  function extractToolCallCandidates(snapshot, shadowedSeqs, rootRecords) {
    /** @type {Candidate[]} */
    const out = [];
    /** @param {unknown} argsObj @param {number} seq */
    const collectArgs = (argsObj, seq) => {
      let parsed = argsObj;
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch { return; }
      }
      if (!parsed || typeof parsed !== 'object') return;
      const { root } = resolveRootAtSeq(rootRecords, seq);
      const fields = /** @type {Record<string,unknown>} */ (parsed);
      for (const key of ['path', 'filePath', 'file_path', 'targetFile', 'target_file', 'file']) {
        if (typeof fields[key] === 'string' && fields[key].trim()) {
          out.push({ raw: fields[key].trim(), preferredRoot: root ?? null });
        }
      }
    };
    for (const call of readWorkspaceInvocations(snapshot, shadowedSeqs, 'paths')) {
      collectArgs(call.rawArgs, call.eventSeq);
    }
    return out;
  }

  /**
   * Extract bounded, strictly workspace-contained file/directory candidates from
   * cleaned summary prose and archived file lists.
   * @param {ProbeOptions} [options]
   */
  function extractCandidatePaths(options = {}) {
    return candidatesInRoots(options, candidateRoots(options.snapshot, options.workspaceRoots));
  }

  /** @param {UniversalSnapshot|null|undefined} snapshot @param {string[]|undefined} workspaceRoots */
  function candidateRoots(snapshot, workspaceRoots) {
    return Array.isArray(workspaceRoots) && workspaceRoots.length > 0
      ? resolveSessionRootRecords(null, workspaceRoots)
      : resolveSessionRootRecords(snapshot);
  }

  /** @param {ProbeOptions} options @param {Roots} rootRecords */
  function candidatesInRoots({ snapshot, shadowedSeqs = [], archivedFiles = [], summaryText = '', maxPaths = 24 }, rootRecords) {
    if (!Number.isSafeInteger(maxPaths) || maxPaths <= 0 || rootRecords.length === 0) return [];

    const cleaned = stripNonAuthoritativeProse(summaryText);
    /** @type {Candidate[]} */
    const anchoredCandidates = [];
    const proseRelCandidates = [];

    for (const m of cleaned.matchAll(WIN_ABS_PATH_RE)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (hasEllipsisBoundary(cleaned, start, end)) continue;
      anchoredCandidates.push({ raw: m[0] });
    }

    const hasPosixRoot = rootRecords.some((r) => r.real.startsWith('/') || r.rawAbs.startsWith('/'));
    if (hasPosixRoot) {
      for (const m of cleaned.matchAll(POSIX_KNOWN_PREFIX_RE)) {
        if (!m[1]) continue;
        const tokStart = (m.index ?? 0) + (m[0].length - m[1].length);
        const tokEnd = tokStart + m[1].length;
        if (hasEllipsisBoundary(cleaned, tokStart, tokEnd)) continue;
        anchoredCandidates.push({ raw: m[1] });
      }
      const posixRoots = rootRecords
        .flatMap((r) => [r.real, r.rawAbs])
        .filter((r) => r.startsWith('/'));
      for (const m of cleaned.matchAll(POSIX_ABS_TOKEN_RE)) {
        const tok = m[0];
        const start = m.index ?? 0;
        const end = start + tok.length;
        if (hasEllipsisBoundary(cleaned, start, end)) continue;
        if (posixRoots.some((root) => tok === root || tok.startsWith(`${root}/`))) {
          anchoredCandidates.push({ raw: tok });
        }
      }
    }

    for (const file of extractArchivedFilesFromProse(cleaned)) {
      anchoredCandidates.push({ raw: file });
    }
    if (Array.isArray(archivedFiles)) {
      for (const file of archivedFiles) anchoredCandidates.push({ raw: file });
    }
    // A duplicate relative filename in the archive or prose has no timestamp.
    // Prefer the tool call's own working directory to a later same-named file.
    const timedPaths = new Set();
    for (const toolCand of extractToolCallCandidates(snapshot, shadowedSeqs, rootRecords)) {
      anchoredCandidates.push(toolCand);
      if (rootRecords.length > 1 && toolCand.preferredRoot && !isAbsolute(toolCand.raw)) timedPaths.add(toolCand.raw);
    }

    for (const m of cleaned.matchAll(BACKTICK_REL_PATH_RE)) {
      const inner = m[1].trim();
      if (!inner || isAbsolute(inner) || !/[\\/]/.test(inner)) continue;
      if (/[\s"'`<>|;&=]/.test(inner)) continue;
      const cleanedInner = cleanCandidateToken(inner);
      if (!cleanedInner) continue;
      if (cleanedInner.endsWithSlash || /[A-Za-z0-9_-]\.[A-Za-z0-9]{1,12}$/.test(cleanedInner.token)) {
        proseRelCandidates.push({ raw: inner });
      }
    }

    /** @type {Resolved[]} */
    const out = [];
    const seen = new Set();
    /** @param {Resolved|null} resolvedEntry */
    const pushUnique = (resolvedEntry) => {
      if (!resolvedEntry || out.length >= maxPaths) return;
      const key = normalizeCompareKey(resolvedEntry.resolved);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ resolved: resolvedEntry.resolved, display: resolvedEntry.display });
    };

    for (const item of anchoredCandidates) {
      if (out.length >= maxPaths) break;
      if (!item.preferredRoot && timedPaths.has(item.raw)) continue;
      const cleanedTok = cleanCandidateToken(item.raw);
      const resolvedEntry = resolveInsideWorkspaceDetailed(cleanedTok, rootRecords, null, {
        ...(item.preferredRoot ? { preferredRoot: item.preferredRoot } : {}),
      });
      pushUnique(resolvedEntry);
    }

    for (const item of proseRelCandidates) {
      if (out.length >= maxPaths) break;
      if (timedPaths.has(item.raw)) continue;
      const cleanedTok = cleanCandidateToken(item.raw);
      if (!cleanedTok) continue;
      const existingProbe = resolveInsideWorkspaceDetailed(cleanedTok, rootRecords);
      if (existingProbe?.exists) {
        pushUnique(existingProbe);
      }
    }
    return out;
  }

  /**
   * Probe existence and post-turn modification of referenced workspace paths.
   * Strictly read-only, local-workspace-bounded, and silent on permission errors.
   * @param {ProbeOptions} [options]
   */
  function probeDiskLiveness({
    snapshot = null,
    shadowedSeqs = [],
    archivedFiles = [],
    summaryText = '',
    workspaceRoots = [],
    maxPaths = 24,
    spanEndTimeMs = null,
  } = {}) {
    const resolvedRoots = candidateRoots(snapshot, workspaceRoots);

    if (resolvedRoots.length === 0) {
      return {
        checked: 0,
        missing: [],
        modified: [],
        existing: [],
        skippedReason: 'no-local-workspace',
      };
    }

    let spanEndMs = spanEndTimeMs !== null && Number.isFinite(spanEndTimeMs) ? spanEndTimeMs : null;
    if (spanEndMs === null && snapshot && Array.isArray(shadowedSeqs)) {
      if (snapshot.history?.getSpanEndTime) spanEndMs = snapshot.history.getSpanEndTime(shadowedSeqs);
      else {
        const visible = indexVisibleMessages(snapshot.visible);
        for (const seq of shadowedSeqs) {
          const time = visible.get(seq)?.time;
          if (time !== undefined && Number.isFinite(time) && time > (spanEndMs ?? 0)) spanEndMs = time;
        }
      }
    }

    const candidates = candidatesInRoots({ snapshot, shadowedSeqs, archivedFiles, summaryText, maxPaths }, resolvedRoots);

    /** @type {string[]} */
    const missing = [];
    /** @type {string[]} */
    const modified = [];
    /** @type {string[]} */
    const existing = [];

    for (const { resolved, display } of candidates) {
      let st;
      try {
        st = statSync(resolved);
      } catch (error) {
        if (isMissing(error)) {
          missing.push(display);
        }
        continue;
      }
      existing.push(display);
      if (
        !st.isDirectory() &&
        spanEndMs !== null &&
        spanEndMs > 0 &&
        typeof st.mtimeMs === 'number' &&
        Number.isFinite(st.mtimeMs) &&
        st.mtimeMs > spanEndMs + 5000
      ) {
        modified.push(display);
      }
    }

    return {
      checked: candidates.length,
      missing,
      modified,
      existing,
      checkedAt: new Date().toISOString(),
    };
  }

  return { resolveSessionRootRecords, resolveSessionWorkspaceRoots, resolvePathInsideWorkspace,
    extractCandidatePaths, probeDiskLiveness };
}

/** @param {string[]} items @param {number} limit */
function formatTruncatedPathList(items, limit) {
  if (!Array.isArray(items) || items.length === 0) return '';
  if (items.length <= limit) return items.join(', ');
  return `${items.slice(0, limit).join(', ')}, (+${items.length - limit} more)`;
}

/**
 * Render a concise `<disk-state-check>` metadata block when any referenced path
 * is missing or modified on disk; returns `''` when everything still matches.
 * @param {{missing?:string[],modified?:string[],checkedAt?:string}|null} probe
 */
export function renderDiskLivenessNotice(probe, { maxMissing = 12, maxModified = 8, includeModified = true } = {}) {
  if (!probe) return '';
  const missing = Array.isArray(probe.missing) ? probe.missing : [];
  const modified = includeModified && Array.isArray(probe.modified) ? probe.modified : [];
  if (missing.length === 0 && modified.length === 0) return '';

  const iso = typeof probe.checkedAt === 'string' && probe.checkedAt.length >= 16
    ? `${probe.checkedAt.slice(0, 16)}Z`
    : `${new Date().toISOString().slice(0, 16)}Z`;

  const lines = [
    `<disk-state-check checked-at="${iso}" scope="local-workspace">`,
    'Deterministic disk check limited to bound local workspace roots (files in other directories require full paths to verify; state may change further after compaction):',
  ];
  if (missing.length > 0) {
    lines.push(`- Missing on disk at compaction: ${formatTruncatedPathList(missing, maxMissing)}`);
  }
  if (modified.length > 0) {
    lines.push(`- Modified on disk after compacted turns: ${formatTruncatedPathList(modified, maxModified)}`);
  }
  lines.push('</disk-state-check>');
  return lines.join('\n');
}
