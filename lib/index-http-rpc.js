// Authenticate HTTP requests and transport bounded JSON to an injected dispatcher.
// No Cordis context, engine or session access. A token never overrides a rejected peer.
// The only file writes here are bounded, credential-redacted rewrite receipts.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { redactCredentials } from './redact.js';
import { MAX_BODY_BYTES } from './summary-config.js';

let processRpcToken = null;

/** Return the lazy process token. Entropy failures propagate to route setup. */
export function getProcessRpcToken() {
  if (processRpcToken === null) {
    processRpcToken = randomBytes(32).toString('base64url');
  }
  return processRpcToken;
}

const DUPLICATE_HEADER = Symbol('duplicate-header');

function headerValues(request, name) {
  const headers = request?.headers;
  if (!headers || typeof headers !== 'object') return [];
  const lower = name.toLowerCase();
  const out = [];
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const val = headers[key];
    if (val === undefined) continue;
    for (const item of Array.isArray(val) ? val : [val]) {
      if (item !== undefined) out.push(item);
    }
  }
  return out;
}

function singleHeaderOf(request, name) {
  const values = headerValues(request, name);
  if (values.length === 0) return undefined;
  if (values.length > 1) return DUPLICATE_HEADER;
  return values[0];
}

function sendJson(response, status, payload) {
  if (!response || response.destroyed || response.writableEnded || response.headersSent) return;
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-length', Buffer.byteLength(body));
  response.end(body);
}

function detachListener(emitter, event, fn) {
  if (typeof emitter?.off === 'function') emitter.off(event, fn);
  else emitter?.removeListener?.(event, fn);
}

function normalizeHostName(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function isLoopbackHostName(hostname) {
  if (!hostname) return false;
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

function isLoopbackRemoteAddress(remoteAddress) {
  if (typeof remoteAddress !== 'string' || !remoteAddress.trim()) return false;
  const cleaned = remoteAddress.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const withoutZone = cleaned.includes('%') ? cleaned.slice(0, cleaned.indexOf('%')) : cleaned;
  if (withoutZone === '::1' || withoutZone === 'localhost') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(withoutZone)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(withoutZone)) return true;
  return false;
}

function parseAuthority(hostText, protocol) {
  if (protocol !== 'http:' && protocol !== 'https:') return null;
  let url;
  try {
    url = new URL(`${protocol}//${hostText}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    return null;
  }
  return url;
}

function hasValidRpcToken(request, expectedToken) {
  if (typeof expectedToken !== 'string' || expectedToken.length === 0) return false;
  const provided = singleHeaderOf(request, 'x-weave-rpc-token');
  if (typeof provided !== 'string') return false;
  const trimmed = provided.trim();
  if (trimmed.length === 0) return false;
  const providedBuf = Buffer.from(trimmed, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function inspectFetchSite(request) {
  const tokens = [];
  for (const raw of headerValues(request, 'sec-fetch-site')) {
    if (typeof raw !== 'string') return { error: 'invalid sec-fetch-site header' };
    for (const part of raw.split(',')) {
      const value = part.trim().toLowerCase();
      if (value) tokens.push(value);
    }
  }
  if (tokens.includes('cross-site') || tokens.includes('cross-origin')) return { error: 'cross-site request refused' };
  return { hasFetchSite: tokens.length > 0, fetchSite: tokens.length === 1 ? tokens[0] : '' };
}

/**
 * Resolve DSH `webServer.register` route auth policy for the Weave settings RPC.
 * Never sets bare `'anonymous'`: returns `'deny'` on cross-site Fetch metadata,
 * `'anonymous'` only for loopback sockets carrying the timing-safe process boot token
 * (so cookie-stripped Desktop/Electron clients reach `serveSummaryConfigRpc`'s full
 * host/origin/method checks while still running `isTrustedRequest` in `dsh-client-connection`),
 * and `'required'` otherwise so unauthenticated requests fail at `webserver/authorize`.
 */
export function resolveSummaryRpcAuthPolicy(request, rpcToken) {
  if (inspectFetchSite(request).error) return 'deny';
  if (hasValidRpcToken(request, rpcToken) && isLoopbackRemoteAddress(request?.socket?.remoteAddress)) {
    return 'anonymous';
  }
  return 'required';
}

function classifyReferer(request, trimmedHost) {
  const referer = singleHeaderOf(request, 'referer');
  if (referer === undefined) return 'absent';
  if (referer === DUPLICATE_HEADER || typeof referer !== 'string') return 'invalid';
  const trimmed = referer.trim();
  if (!trimmed) return 'absent';
  let refererUrl;
  try {
    refererUrl = new URL(trimmed);
  } catch {
    return 'invalid';
  }
  if (refererUrl.protocol !== 'http:' && refererUrl.protocol !== 'https:') return 'invalid';
  if (refererUrl.username || refererUrl.password) return 'invalid';
  const expectedHost = parseAuthority(trimmedHost, refererUrl.protocol);
  return expectedHost !== null && refererUrl.host === expectedHost.host ? 'same-origin' : 'invalid';
}

/** Same-origin and loopback/bound-host guard for the settings RPC route. */
function enforceSameOrigin(
  request,
  response,
  { webServer = null, hostAuthenticated = false, tokenAuthenticated = false, requireLoopbackHost = false } = {},
) {
  const { error, hasFetchSite, fetchSite } = inspectFetchSite(request);
  if (error) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: error } });
    return false;
  }
  const hostHeader = singleHeaderOf(request, 'host');
  if (hostHeader === DUPLICATE_HEADER) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'invalid host header' } });
    return false;
  }
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'missing host header' } });
    return false;
  }
  const trimmedHost = hostHeader.trim();
  let parsedHost;
  try {
    parsedHost = new URL(`http://${trimmedHost}`);
  } catch {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'unparsable host header' } });
    return false;
  }
  if (parsedHost.username || parsedHost.password || parsedHost.pathname !== '/' || parsedHost.search || parsedHost.hash) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'invalid host header' } });
    return false;
  }
  if (!hostAuthenticated) {
    const reqHostname = normalizeHostName(parsedHost.hostname);
    const boundHost = normalizeHostName(webServer?.host);
    const isAllowedHost = requireLoopbackHost
      ? isLoopbackHostName(reqHostname)
      : isLoopbackHostName(reqHostname) || (boundHost.length > 0 && reqHostname === boundHost);
    if (!isAllowedHost) {
      sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'untrusted host refused' } });
      return false;
    }
  }
  const origin = singleHeaderOf(request, 'origin');
  if (origin === DUPLICATE_HEADER) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'invalid origin' } });
    return false;
  }
  if (typeof origin === 'string' && origin.trim().toLowerCase() === 'null') {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'opaque origin refused' } });
    return false;
  }
  if (origin === undefined || origin === '') {
    if (hostAuthenticated || tokenAuthenticated) return true;
    const refererState = classifyReferer(request, trimmedHost);
    const hasSameOriginFetchSite = fetchSite === 'same-origin' && refererState !== 'invalid';
    const hasSameOriginReferer = refererState === 'same-origin' && (!hasFetchSite || fetchSite === 'same-origin');
    if (hasSameOriginFetchSite || hasSameOriginReferer) return true;
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'missing origin refused' } });
    return false;
  }
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'unparsable origin' } });
    return false;
  }
  if (
    (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') ||
    (!hostAuthenticated && request?.socket !== undefined && originUrl.protocol !== (request.socket?.encrypted === true ? 'https:' : 'http:')) ||
    originUrl.username ||
    originUrl.password ||
    originUrl.pathname !== '/' ||
    originUrl.search ||
    originUrl.hash
  ) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'invalid origin' } });
    return false;
  }
  const expectedHost = parseAuthority(trimmedHost, originUrl.protocol);
  if (!expectedHost || originUrl.host !== expectedHost.host) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'origin does not match host' } });
    return false;
  }
  return true;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    if (request?.destroyed && !request?.complete) {
      const error = new Error('request closed before body completed');
      error.code = 'request-aborted';
      reject(error);
      return;
    }
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const cleanup = () => {
      detachListener(request, 'data', onData);
      detachListener(request, 'end', onEnd);
      detachListener(request, 'error', onError);
      detachListener(request, 'close', onClose);
    };
    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        const error = new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`);
        error.code = 'payload-too-large';
        cleanup();
        if (!request.destroyed && !request.complete) {
          const onDrainError = () => {};
          const onDrainDone = () => {
            detachListener(request, 'error', onDrainError);
            detachListener(request, 'end', onDrainDone);
            detachListener(request, 'close', onDrainDone);
          };
          request.on('error', onDrainError);
          request.on('end', onDrainDone);
          request.on('close', onDrainDone);
        }
        request.resume?.();
        reject(error);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8');
      chunks.length = 0;
      resolve(raw);
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      reject(error);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      const error = new Error('request closed before body completed');
      error.code = 'request-aborted';
      reject(error);
    };
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.on('close', onClose);
  });
}

function resolveHostAdmission(request, conn, hostPeer) {
  const deny = (message, status = 403, code = 'forbidden') => ({ status, error: { code, message } });
  const owner = peer => peer.principal?.kind === 'owner'
    ? { hostAuthenticated: true }
    : deny('owner role required');
  if (hostPeer != null) {
    if (typeof hostPeer !== 'object' || Array.isArray(hostPeer)) return deny('invalid host admission peer');
    return owner(hostPeer);
  }
  if (typeof conn?.admit === 'function') {
    let admission;
    try { admission = conn.admit(request); } catch { return deny('host connection admission failed'); }
    if (!admission || typeof admission !== 'object' || Array.isArray(admission)) {
      return deny('invalid host admission response');
    }
    const { rejection, peer } = admission;
    // Cookie-stripped Electron requests can retry authentication only on a 401.
    if (rejection === 401) return { hostAuthenticated: false };
    if (rejection != null) {
      const status = Number.isInteger(rejection) && rejection >= 400 && rejection <= 599 ? rejection : 403;
      return deny('request refused by host connection policy', status);
    }
    if (!peer || typeof peer !== 'object' || Array.isArray(peer)) return deny('invalid host admission response');
    return owner(peer);
  }
  if (typeof conn?.requestRejection !== 'function') return { hostAuthenticated: false };
  let rejection;
  try { rejection = conn.requestRejection(request); } catch { return deny('host connection policy failed'); }
  if (rejection === 401) return deny('authentication required', 401, 'unauthorized');
  if (rejection !== undefined) return deny('request refused by host connection policy', rejection);
  const authorization = singleHeaderOf(request, 'authorization');
  const principal = request?.peer?.principal ?? request?.principal ?? conn?.peer?.principal ?? conn?.principal;
  if (!isLoopbackRemoteAddress(request?.socket?.remoteAddress) || (principal && principal.kind !== 'owner')) {
    return deny('local owner required');
  }
  // Legacy hosts validate an explicit Authorization header via requestRejection.
  // An absent or ambiguous credential must still use the boot-token boundary.
  const hostAuthenticated = typeof authorization === 'string' && /^(?:Bearer|Basic) [A-Za-z0-9._~+/=-]+$/i.test(authorization);
  return { hostAuthenticated };
}

/** Write one HTTP response. Reject before dispatch, redact handler errors inside the RPC envelope. */
export async function serveSummaryConfigRpc(request, response, dispatchRpc, guardOpts = {}) {
  const conn = typeof guardOpts?.getConnection === 'function' ? guardOpts.getConnection() : null;
  const { status, error, hostAuthenticated } = resolveHostAdmission(request, conn, guardOpts?.hostPeer);
  if (error) return sendJson(response, status, { ok: false, error });
  if (!hostAuthenticated && !isLoopbackRemoteAddress(request?.socket?.remoteAddress)) {
    sendJson(response, 403, {
      ok: false,
      error: { code: 'forbidden', message: 'non-loopback request refused' },
    });
    return;
  }
  const tokenAuthenticated = hasValidRpcToken(request, guardOpts?.rpcToken);
  if (!enforceSameOrigin(request, response, {
    webServer: guardOpts?.webServer ?? null,
    hostAuthenticated,
    tokenAuthenticated,
    requireLoopbackHost: !hostAuthenticated,
  })) return;
  if (!hostAuthenticated && headerValues(request, 'x-weave-rpc-token').length > 0 && !tokenAuthenticated) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'invalid rpc token' } });
    return;
  }
  if (!hostAuthenticated && !tokenAuthenticated) {
    sendJson(response, 401, {
      ok: false,
      error: { code: 'unauthorized', message: 'authentication required' },
    });
    return;
  }
  if (request?.method !== 'POST') {
    sendJson(response, 405, { ok: false, error: { code: 'method-not-allowed', message: 'POST only' } });
    return;
  }
  const contentType = singleHeaderOf(request, 'content-type');
  const mediaType = typeof contentType === 'string' ? contentType.split(';', 1)[0].trim().toLowerCase() : '';
  if (mediaType !== 'application/json') {
    sendJson(response, 415, {
      ok: false,
      error: { code: 'unsupported-media-type', message: 'content-type must be application/json' },
    });
    return;
  }
  let payload;
  try {
    const raw = await readBody(request);
    payload = raw === '' ? {} : JSON.parse(raw);
  } catch (error) {
    if (error?.code === 'request-aborted') return;
    const isTooLarge = error?.code === 'payload-too-large';
    const code = isTooLarge ? 'payload-too-large' : 'bad-request';
    sendJson(response, isTooLarge ? 413 : 400, {
      ok: false,
      error: { code, message: error instanceof Error ? error.message : 'bad request' },
    });
    return;
  }
  try {
    const value = await dispatchRpc(payload);
    sendJson(response, 200, { ok: true, value });
  } catch (error) {
    sendJson(response, 200, {
      ok: false,
      error: {
        code: typeof error?.code === 'string' ? error.code : 'internal-error',
        message: redactCredentials(error instanceof Error ? error.message : String(error)),
      },
    });
  }
}

/** Resolve the receipt path from DSH_HOME without accessing disk. */
export function defaultReceiptPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  return join(home, 'storages', 'dsh-compaction-weave', 'gate-receipts.jsonl');
}

const MAX_RECEIPT_BYTES = 256 * 1024;
const RECEIPT_TRIM_TARGET_BYTES = Math.floor(MAX_RECEIPT_BYTES * 0.75);

/** Append one gate receipt, trimming old rows. Reject on write or rename failure. */
export async function writeReceipt(file, record) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, JSON.stringify({ ...record, entry: redactCredentials(record.entry) }) + '\n', { encoding: 'utf8', mode: 0o600 });
  await chmod(file, 0o600).catch(() => {});
  const info = await stat(file).catch(() => null);
  if (!info || info.size <= MAX_RECEIPT_BYTES) return;
  const raw = await readFile(file, 'utf8').catch(() => null);
  if (typeof raw !== 'string') return;
  const lines = raw.split('\n').filter(Boolean);
  const kept = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] + '\n';
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (bytes + lineBytes > RECEIPT_TRIM_TARGET_BYTES && kept.length > 0) break;
    kept.push(line);
    bytes += lineBytes;
  }
  kept.reverse();
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpFile, kept.join(''), { encoding: 'utf8', mode: 0o600 });
  await chmod(tmpFile, 0o600).catch(() => {});
  await rename(tmpFile, file);
}
