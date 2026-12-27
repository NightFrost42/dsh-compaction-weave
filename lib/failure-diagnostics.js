// Failure reports contain allowlisted metadata, never prompts, responses,
// credentials, arbitrary provider messages or raw stacks. They stay off the
// conversation surface and are correlated with the exact operation/command.
import {PLUGIN_VERSION} from './version.js';
import {readdirSync, readFileSync} from 'node:fs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID, createHash} from 'node:crypto';
import {mkdir, open, rename, readdir, stat, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {summaryTimeoutText} from './summary-timeout.js';
import {continuationBudgetText} from './continuation-budget.js';
import {CONTENT_RETRY_CODES} from './summary-retry.js';
import {containsSecretCredential, hasSecretPrefix, redactCredentials, redactPemPrivateKeys, safeErrorText} from './redact.js';
import {safeSessionRequestHeader} from './meter.js';
import { resolveEffectiveMinimumReductionRatio } from './config.js';
import { resolveMessageLocale } from './locale.js';

function selectLocalizedText(locale, zh, en) {
  if (locale === 'en') return en;
  if (locale === 'zh') return zh;
  return `${zh} ${en}`;
}

// Keep the diagnosis first and move long parenthesized metadata intact to the next sentence.
function formatFailureLead(message, locale) {
  if (message.length <= 200 || /。|\. /.test(message.slice(0, 200))) return message;
  const start = message.indexOf(locale === 'zh' ? '（' : ' (');
  if (start > 0 && start < 200) {
    const separator = locale === 'zh' ? '。详情' : '. Details';
    return message.slice(0, start) + separator + message.slice(start);
  }
  return (locale === 'zh' ? '压缩未完成。' : 'Compaction did not complete. ') + message;
}

function pickLocale(locale, zh, en) {
  return selectLocalizedText(locale, formatFailureLead(zh, 'zh'), formatFailureLead(en, 'en'));
}

const scopes = new AsyncLocalStorage();
const receipts = new WeakMap();
const MAX_REPORTS = 40, MAX_ATTEMPTS = 256, MAX_BYTES = 256 * 1024;
const SUPPORTED_DSH_VERSION = (() => {
  // A missing or half-written manifest during an update must not prevent
  // an otherwise loadable bundle from serving the version check.
  try { return JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).engines?.dsh ?? null; }
  catch { return null; }
})();
const PLUGIN_ROOT_LOWER = resolve(fileURLToPath(new URL('../', import.meta.url)))
  .replace(/\\/g, '/')
  .replace(/\/+$/, '')
  .toLowerCase();
function collectPluginLibFiles(dir, prefix = '', out = new Set()) {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        collectPluginLibFiles(join(dir, entry.name), rel, out);
      } else if (/\.m?js$/i.test(entry.name)) {
        out.add(rel);
      }
    }
  } catch {
    // Best-effort recursive scan.
  }
  return out;
}
const PLUGIN_LIB_FILES = collectPluginLibFiles(fileURLToPath(new URL('./', import.meta.url)));
const settingNumbers = ['maxTokens','thresholdRatio','minimumReductionRatio','largeWindowSoftCapTokens','idleCompactionMinutes','idleCompactionMinTokens','idleRetainTokens','headroomTokens','retainRatio','retainTokens','minGrowthTokens','windowFallback','windowClampMin','preserveRecentMessages','preserveRecentUserTokens','compactionRetries','maxOverflowRetries','reactiveStep','proactiveMinTokens','proactiveMinGrowthTokens','summaryRetryCount','summaryRetryDelayMs','summaryTimeoutMs','summaryConcurrency','summaryInputRatio','summaryInputMaxBytes','summaryCjkTokensPerChar','cacheMaxCheckpoints','cacheMinSavingsTokens','maxSummaryChunks','archiveWarnBytes','maxVisibleAttachmentBytes','maxVisibleImages','postCompactReinjectMaxFiles','postCompactReinjectMaxBytes','postCompactReinjectMaxFileBytes','persistedOutputThresholdChars','persistedOutputHeadChars','persistedOutputTailChars','microcompactKeepRecentTools','microcompactThresholdChars','microcompactHeadChars','microcompactTailChars','microcompactRepeatedReadMinChars','sessionMemoryMinTokens','sessionMemoryUpdateIntervalTokens','sessionMemoryUpdateIntervalTurns','sessionMemoryCooldownMs','sessionMemoryMaxBytes','sessionMemoryMaxCallsPerSession','contextCollapseMinTokens','contextCollapseMaxSpanTokens','contextCollapseKeepRecentTokens','contextCollapseKeepRecentTurns','snipKeepRecentTurns','snipKeepRecentTokens','snipMinSavingsTokens','snipMaxSpansPerRescue','continuationMemoryBytes','continuationMaxBytes','continuationMaxExtraCalls','observationMaskThresholdChars','observationMaskHeadChars','observationMaskTailChars','auditCoverageThreshold','failureThreshold'];
const settingBooleans = ['auto','cachePreservePrefix','continuationEnabled','archiveEnabled','observationMaskingEnabled','postCompactReinjectEnabled','diskLivenessCheck','persistedOutputEnabled','microcompactEnabled','idleFullSummaryEnabled','idleNonHumanWakeupEnabled','sessionMemoryEnabled','contextCollapseEnabled','snipEnabled','auditEnabled','auditBlockOnLoss','auditProvenanceBlock','proactiveEnabled','strictHostFingerprints','debug'];
const numericKeys = ['elapsedMs','firstChunkMs','lastChunkMs','firstTextMs','lastTextMs','firstProgressMs','lastProgressMs','idleMs','textIdleMs','maxProgressGapMs','chunks','textChars','reasoningChars','reasoningTokens','attemptedMaxTokens','acceptedPages','totalPages','requests','requestsThisAttempt','acceptedPagesThisAttempt','unknownUsage','resumedPages'];
export const isSafeDiagnosticCode = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(value) &&
  !hasSecretPrefix(value) && !containsSecretCredential(value);
const safeCode = value => isSafeDiagnosticCode(value) ? value : 'UNKNOWN';
const SAFE_REASONING_EFFORTS = new Set(['auto', 'low', 'none', 'off', 'disabled', 'minimal', 'medium', 'high', 'xhigh', 'max', 'inherit']);
const SAFE_EFFORT_REASONS = new Set([
  'policy',
  'disable-mapped',
  'downgraded',
  'reasoning-rescue',
  'truncation-rescue',
  'empty-starved-rescue',
  'route-hint',
  'unsupported-fallback',
  'no-reasoning-capability',
  'kept-floor-avoid-default-escalation',
]);
const safeReasoningEffort = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SAFE_REASONING_EFFORTS.has(trimmed) ? trimmed : null;
};
const SAFE_CORDIS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,48}$/;
const SAFE_SHORT_QUOTED_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,31}$/;

export function classifyRuntimeError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (!message) return null;
  let m;
  if ((m = /cannot\s+get\s+property\s+["']([A-Za-z_$][A-Za-z0-9_$.-]{0,48})["']\s+without\s+inject/i.exec(message))) {
    return { code: 'CORDIS_CONTEXT_ERROR', subReason: `cordis_missing_inject:${m[1]}` };
  }
  if ((m = /cannot\s+set\s+property\s+["']([A-Za-z_$][A-Za-z0-9_$.-]{0,48})["']\s+without\s+provide/i.exec(message))) {
    return { code: 'CORDIS_CONTEXT_ERROR', subReason: `cordis_missing_provide:${m[1]}` };
  }
  if ((m = /cannot\s+get\s+required\s+service\s+["']([A-Za-z_$][A-Za-z0-9_$.-]{0,48})["']\s+in\s+inactive\s+context/i.exec(message))) {
    return { code: 'CORDIS_CONTEXT_ERROR', subReason: `cordis_inactive_service:${m[1]}` };
  }
  if (/cannot\s+create\s+effect\s+on\s+inactive\s+context/i.test(message)) {
    return { code: 'CORDIS_CONTEXT_ERROR', subReason: 'cordis_inactive_effect' };
  }
  return null;
}

function extractPluginStackFrame(stack) {
  if (typeof stack !== 'string' || !stack) return null;
  const lines = stack.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const rawLine = lines[i].trim();
    if (!rawLine) continue;
    const m =
      /\(([^()]+):(\d{1,6}):(\d{1,6})\)\s*$/.exec(rawLine) ??
      /^\s*at\s+(?:async\s+)?([^\s()]+):(\d{1,6}):(\d{1,6})\s*$/.exec(rawLine);
    if (!m) continue;
    let filePart = m[1];
    const lineNo = m[2];
    const colNo = m[3];
    if (/^file:\/\//i.test(filePart)) {
      try {
        filePart = fileURLToPath(filePart);
      } catch {
        filePart = filePart.replace(/^file:\/\/\/?/i, '');
      }
    }
    const normalized = filePart.replace(/\\/g, '/');
    const lower = normalized.toLowerCase();
    let rel = null;
    if (lower.startsWith(`${PLUGIN_ROOT_LOWER}/lib/`)) {
      rel = normalized.slice(PLUGIN_ROOT_LOWER.length + 1);
    } else {
      const pkgMatch = /(?:^|\/)dsh-compaction-weave\/(lib\/[A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9._-]{1,64})?\.m?js)$/i.exec(normalized);
      if (pkgMatch) {
        rel = pkgMatch[1];
      } else if (!lower.includes('/node_modules/')) {
        const fallbackMatch = /(?:^|\/)(lib\/([A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9._-]{1,64})?\.m?js))$/i.exec(normalized);
        if (fallbackMatch && PLUGIN_LIB_FILES.has(fallbackMatch[2])) {
          rel = fallbackMatch[1];
        }
      }
    }
    if (!rel || rel.includes('..')) continue;
    const candidate = `${rel}:${lineNo}:${colNo}`;
    if (/^lib\/[A-Za-z0-9._/-]{1,80}:\d{1,6}:\d{1,6}$/.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function sanitizeUnknownDetail(rawMessage) {
  if (typeof rawMessage !== 'string' || !rawMessage) return null;
  const pemRedacted = redactPemPrivateKeys(rawMessage, '[redacted-private-key]');
  let line = '';
  for (const part of pemRedacted.split(/\r?\n/)) {
    const cleaned = part.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    if (cleaned) {
      line = cleaned;
      break;
    }
  }
  if (!line) return null;

  for (let pass = 0; pass < 3; pass += 1) {
    line = line.replace(/\{[^{}]{0,400}\}/g, '[json]');
  }
  line = line.replace(/\{(?=[^}]*[:"]).*$/g, '[json]');
  line = line.replace(/\[(?!redacted-private-key\])[^\[\]]{16,}\]/g, '[array]');
  line = line.replace(/\[[^\[\]]*(?:\[json\]|["'])[^\[\]]*\]/g, '[array]');

  line = line.replace(/\b(?:https?|wss?|file):\/\/[^\s"'`<>()[\]{}]+/gi, '[url]');
  line = redactCredentials(line, {
    pemReplacement: '[redacted-private-key]',
    tokenReplacement: '[redacted]',
    bearerReplacement: 'Bearer [redacted]',
  });
  line = line.replace(
    /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|token|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)|\b(?:set-)?cookie\s*[:=]\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_.-]+=[^\s;]*(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s;]*)*|\S+)/gi,
    '[redacted]',
  );
  line = line.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted]');
  line = line.replace(/\b[a-f0-9]{24,}\b/gi, '[redacted]');
  line = line.replace(/\b(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}\b/g, '[redacted]');

  line = line.replace(/(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+[\\/])[^\s"'`<>|*?()[\]{}]+/g, '[redacted-path]');
  line = line.replace(/(?:~\/|\/(?:Users|home|var|tmp|opt|etc|mnt|srv|root|private|Volumes)\/)[^\s"'`<>()[\]{}]+/g, '[redacted-path]');
  line = line.replace(/(?<![A-Za-z0-9.:/])\/(?:[^/\s"'`<>()[\]{}]+\/)+[^/\s"'`<>()[\]{}]+/g, '[redacted-path]');

  const formatQuoted = (openQ, closeQ, inner) => {
    const trimmed = inner.trim();
    if (trimmed === '[redacted-path]') return `${openQ}[redacted-path]${closeQ}`;
    if (SAFE_SHORT_QUOTED_IDENT_RE.test(trimmed) && !hasSecretPrefix(trimmed) && !containsSecretCredential(trimmed)) {
      return `${openQ}${trimmed}${closeQ}`;
    }
    return `${openQ}[redacted]${closeQ}`;
  };
  line = line.replace(/"([^"]*)"/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/(?<![A-Za-z])'([^']*)'/g, (_, inner) => formatQuoted("'", "'", inner));
  line = line.replace(/`([^`]*)`/g, (_, inner) => formatQuoted('`', '`', inner));
  line = line.replace(/「([^」]*)」/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/『([^』]*)』/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/“([^”]*)”/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/‘([^’]*)’/g, (_, inner) => formatQuoted("'", "'", inner));
  line = line.replace(/(["'`「『“‘])([^"'`」』”’]{0,500})$/, (_, q, inner) => {
    const open = q === '「' || q === '『' || q === '“' ? '"' : q === '‘' ? "'" : q;
    const trimmed = inner.trim();
    if (SAFE_SHORT_QUOTED_IDENT_RE.test(trimmed) && !hasSecretPrefix(trimmed) && !containsSecretCredential(trimmed)) {
      return `${open}${trimmed}${open}`;
    }
    return `${open}[redacted]${open}`;
  });

  line = line.replace(/[^\x20-\x7E]+/g, '[redacted]');
  line = line.replace(/(?:\[redacted\]\s*){2,}/g, '[redacted] ');
  line = line.replace(/\s+/g, ' ').trim();
  if (!line) return null;

  const stripped = line
    .replace(/\[(?:redacted(?:-private-key|-path)?|json|array|url|path)\]/g, '')
    .replace(/[\s"'`.,:;!?()[\]{}<>/_-]+/g, '');
  if (!stripped) return null;

  return line.length > 120 ? `${line.slice(0, 117).trimEnd()}...` : line;
}

const SAFE_MEMORY_SOURCE_REASONS = new Set([
  'missing_event',
  'sha_mismatch',
  'fragment_mismatch',
  'source_part_mismatch',
  'non_user_source',
  'missing_text',
  'decision_replay_mismatch',
  'legacy_occurrence_ambiguous',
]);
const safeCordisSubReason = value => {
  if (typeof value !== 'string') return null;
  if (value === 'cordis_inactive_effect') return value;
  const m = /^(cordis_(?:missing_inject|missing_provide|inactive_service)):(.+)$/.exec(value);
  return m && SAFE_CORDIS_IDENT_RE.test(m[2]) ? value : null;
};
const SAFE_WINDOW_LOOKUP_REASONS = new Set(['missing-resolver', 'lookup-error', 'missing-window']);
const SAFE_WINDOW_LOOKUP_SOURCES = new Set(['summary-capacity', 'session-window']);
const SAFE_WINDOW_LOOKUP_CODES = new Set([
  'UNKNOWN',
  'OTHER',
  'UNKNOWN_MODEL',
  'MODEL_NOT_FOUND',
  'PROVIDER_NOT_FOUND',
  'NO_ADAPTER',
  'ADAPTER_NOT_FOUND',
  'RESOLVER_UNAVAILABLE',
  'UNSUPPORTED_MODEL',
  'INVALID_MODEL',
  'INVALID_PROVIDER',
  'RESOLVE_MODEL_INFO_TIMEOUT',
  'TIMEOUT',
  'ABORTED',
  'CANCELLED',
  'CORDIS_CONTEXT_ERROR',
  'SERVICE_UNAVAILABLE',
  'RATE_LIMITED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
  'NETWORK_ERROR',
  'FETCH_FAILED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EAI_AGAIN',
  'EPIPE',
  'EACCES',
  'EPERM',
  'ENOENT',
  'EIO',
  'ERR_ABORTED',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_URL',
  'ERR_HTTP_REQUEST_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
]);
const SAFE_WINDOW_LOOKUP_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'InternalError',
  'SystemError',
  'AssertionError',
  'AbortError',
  'TimeoutError',
  'DOMException',
  'FetchError',
  'NetworkError',
  'HttpError',
  'LlmError',
  'ModelError',
  'AdapterError',
  'ProviderError',
  'CordisError',
  'ContextError',
]);
function sanitizeWindowLookupCode(rawCode, error) {
  const classifiedCode = error ? classifyRuntimeError(error)?.code : null;
  const safeClassified =
    typeof classifiedCode === 'string' && SAFE_WINDOW_LOOKUP_CODES.has(classifiedCode) ? classifiedCode : null;
  if (typeof rawCode === 'string') {
    const trimmed = rawCode.trim();
    if (trimmed) {
      if (hasSecretPrefix(trimmed) || containsSecretCredential(trimmed)) return 'UNKNOWN';
      const upper = trimmed.toUpperCase();
      const matched = SAFE_WINDOW_LOOKUP_CODES.has(trimmed)
        ? trimmed
        : (SAFE_WINDOW_LOOKUP_CODES.has(upper) ? upper : null);
      if (matched && matched !== 'UNKNOWN') return matched;
      if (safeClassified) return safeClassified;
      return matched === 'UNKNOWN' ? 'UNKNOWN' : 'OTHER';
    }
  }
  return safeClassified ?? 'UNKNOWN';
}
function sanitizeWindowLookupErrorName(rawName) {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed || hasSecretPrefix(trimmed) || containsSecretCredential(trimmed)) return null;
  return SAFE_WINDOW_LOOKUP_ERROR_NAMES.has(trimmed) ? trimmed : null;
}
export function sanitizeWindowLookupFailure(value) {
  if (!value || typeof value !== 'object') return null;
  const reason = typeof value.reason === 'string' && SAFE_WINDOW_LOOKUP_REASONS.has(value.reason) ? value.reason : null;
  if (!reason) return null;
  let code = null;
  let name = null;
  if (reason === 'lookup-error') {
    const rawCode = value.code ?? value.error?.failureCode ?? value.error?.code;
    code = sanitizeWindowLookupCode(rawCode, value.error);
    const rawName = value.name ?? value.error?.name;
    name = sanitizeWindowLookupErrorName(rawName);
  }
  const provider = safeRoute(value.provider);
  const model = safeRoute(value.model);
  const fallbackWindow =
    Number.isSafeInteger(value.fallbackWindow) && value.fallbackWindow > 0 ? value.fallbackWindow : null;
  const source =
    typeof value.source === 'string' && SAFE_WINDOW_LOOKUP_SOURCES.has(value.source) ? value.source : null;
  const usedFallback = typeof value.usedFallback === 'boolean' ? value.usedFallback : null;
  return {
    reason,
    code,
    name,
    provider,
    model,
    fallbackWindow,
    source,
    usedFallback,
  };
}
export function noteDiagnosticWindowLookupFailure(info) {
  const sanitized = sanitizeWindowLookupFailure(info);
  if (!sanitized) return null;
  const scope = scopes.getStore();
  if (!scope) return sanitized;
  if (!scope.windowLookupFailure || sanitized.usedFallback === true || scope.windowLookupFailure.usedFallback !== true) {
    scope.windowLookupFailure = sanitized;
  }
  return sanitized;
}
const safeMemorySourceReason = value => typeof value === 'string' && SAFE_MEMORY_SOURCE_REASONS.has(value) ? value : null;
const SAFE_DIAG_STORAGE_TARGET_RE = /^[a-z0-9_-]+(?:\/[A-Za-z0-9._-]{1,64}){1,3}$/;
function safeStorageTarget(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\\/g, '/');
  if (!normalized || normalized.length > 120) return null;
  if (normalized.includes('..') || normalized.includes(':') || normalized.startsWith('/')) return null;
  return SAFE_DIAG_STORAGE_TARGET_RE.test(normalized) ? normalized : null;
}
function safeSyscall(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[a-z][a-z0-9_]{0,23}$/i.test(trimmed) ? trimmed : null;
}
function safeMemorySourceMeta(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  if (Number.isSafeInteger(value.seq) && value.seq >= 0) out.seq = value.seq;
  if (typeof value.sourceKind === 'string' && /^[a-z0-9_.:-]{1,48}$/i.test(value.sourceKind.trim())) {
    out.sourceKind = value.sourceKind.trim();
  }
  if (value.blockTypes && typeof value.blockTypes === 'object' && !Array.isArray(value.blockTypes)) {
    const cleaned = {};
    for (const [k, v] of Object.entries(value.blockTypes).slice(0, 12)) {
      if (/^[a-z0-9_-]{1,24}$/i.test(k) && Number.isSafeInteger(v) && v >= 0) cleaned[k] = v;
    }
    if (Object.keys(cleaned).length > 0) out.blockTypes = cleaned;
  }
  return Object.keys(out).length > 0 ? out : null;
}
function safeDetectedHeadingNumbers(value) {
  if (!Array.isArray(value)) return null;
  const nums = [];
  for (const item of value.slice(0, 12)) {
    const m = /^(\d{1,3})\./.exec(String(item ?? '').trim());
    if (m) nums.push(Number(m[1]));
  }
  return nums.length > 0 ? nums : null;
}
const safeRoute = value => typeof value === 'string' && /^[A-Za-z0-9@][A-Za-z0-9._/@:+-]{0,199}$/.test(value) && !hasSecretPrefix(value) && !containsSecretCredential(value) ? value : null;
const hashId = value => typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null;
function route(value) {return {provider:safeRoute(value?.provider),model:safeRoute(value?.model)};}
function safeSettings(policy={}) {
  const settings={};
  for(const key of settingNumbers)if(policy[key]===null||typeof policy[key]==='number'&&Number.isFinite(policy[key])&&policy[key]>=0)settings[key]=policy[key];
  for(const key of settingBooleans)if(typeof policy[key]==='boolean')settings[key]=policy[key];
  if(['auto','zh','en'].includes(policy.language))settings.language=policy.language;
  if(['confirm','degrade','block'].includes(policy.pressureBreakerAction))settings.pressureBreakerAction=policy.pressureBreakerAction;
  if(['fallback','block'].includes(policy.auditExhaustionPolicy))settings.auditExhaustionPolicy=policy.auditExhaustionPolicy;
  if(['recent','span-new','all'].includes(policy.auditCoverageScope))settings.auditCoverageScope=policy.auditCoverageScope;
  if(['auto','low','none','minimal','medium','high','xhigh','max','inherit'].includes(policy.summaryReasoningEffort))settings.summaryReasoningEffort=policy.summaryReasoningEffort;
  return settings;
}
function safeContext(value, scopeWindowLookupFailure = null) {
  const fallback=diagnosticContext();
  const wlf = sanitizeWindowLookupFailure(scopeWindowLookupFailure ?? value?.windowLookupFailure);
  return {
    environment:fallback.environment,
    conversation:route(value?.conversation),
    summary:{...route(value?.summary),selection:['configured','session','agent'].includes(value?.summary?.selection)?value.summary.selection:'unknown'},
    settings:safeSettings(value?.settings),
    ...(wlf ? { windowLookupFailure: wlf } : {}),
  };
}
export function diagnosticContext(agent,policy={},options={}) {
  // Take only explicit allowlisted values; never retain request headers, config
  // objects, paths, credentials, messages, tool definitions or transcript text.
  let header;
  try {header=safeSessionRequestHeader(agent?.session);} catch {}
  const durable=route(header?.config),declared=route(agent?.options),configured=route({provider:policy.summarizationProvider,model:policy.summarizationModel});
  const conversation=durable.provider&&durable.model?durable:declared;
  const summary=configured.provider&&configured.model?configured:conversation;
  const wlf = sanitizeWindowLookupFailure(options?.windowLookupFailure);
  return {
    environment:{nodeVersion:process.version,platform:process.platform,architecture:process.arch,supportedDshVersion:SUPPORTED_DSH_VERSION,actualDshVersion:null},
    conversation,
    summary:{...summary,selection:configured.provider&&configured.model?'configured':durable.provider&&durable.model?'session':'agent'},
    settings:safeSettings(policy),
    ...(wlf ? { windowLookupFailure: wlf } : {}),
  };
}
const ALLOWED_TELEMETRY_STAGE_PATHS = new Set([
  's1-microcompact',
  's1-mask',
  's2-session-memory-reuse',
  's2-llm',
]);
const ALLOWED_TELEMETRY_INPUT_MODES = new Set([
  'verbatim',
  'compact-adaptive-cr0',
  'compact',
  'none',
]);
const TELEMETRY_BREAKDOWN_KEYS = Object.freeze([
  'proseBytes',
  'verbatimUserBytes',
  'reinjectBytes',
  'metadataBytes',
]);

/**
 * Strictly sanitize structured compaction telemetry (numbers, booleans, and
 * closed enum codes only; never accepts conversation text or filesystem paths).
 * @param {unknown} raw
 * @returns {object|null}
 */
export function sanitizeCompactionTelemetry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.stagePath === 'string' && ALLOWED_TELEMETRY_STAGE_PATHS.has(raw.stagePath)) {
    out.stagePath = raw.stagePath;
  }
  if (typeof raw.summaryInputMode === 'string' && ALLOWED_TELEMETRY_INPUT_MODES.has(raw.summaryInputMode)) {
    out.summaryInputMode = raw.summaryInputMode;
  }
  for (const intKey of ['beforeTokens', 'afterTokens', 'auditRejectCount']) {
    const val = raw[intKey];
    if (Number.isSafeInteger(val) && val >= 0) out[intKey] = val;
  }
  if (Number.isSafeInteger(raw.skippedMissingFilesCount) && raw.skippedMissingFilesCount > 0) {
    out.skippedMissingFilesCount = raw.skippedMissingFilesCount;
  }
  if (typeof raw.compressionRatio === 'number' && Number.isFinite(raw.compressionRatio) && raw.compressionRatio >= 0) {
    out.compressionRatio = Number(raw.compressionRatio.toFixed(2));
  }
  for (const boolKey of ['auditFallbackUsed']) {
    if (typeof raw[boolKey] === 'boolean') {
      out[boolKey] = raw[boolKey];
    }
  }
  if (raw.windowSource === 'fallback') {
    out.windowSource = 'fallback';
    if (Number.isSafeInteger(raw.fallbackWindow) && raw.fallbackWindow > 0) {
      out.fallbackWindow = raw.fallbackWindow;
    }
  }
  if (raw.checkpointBreakdownBytes && typeof raw.checkpointBreakdownBytes === 'object' && !Array.isArray(raw.checkpointBreakdownBytes)) {
    const breakdown = {};
    for (const k of TELEMETRY_BREAKDOWN_KEYS) {
      const b = raw.checkpointBreakdownBytes[k];
      if (Number.isSafeInteger(b) && b >= 0) breakdown[k] = b;
    }
    if (Object.keys(breakdown).length > 0) out.checkpointBreakdownBytes = breakdown;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Allowlist resolved budget values for status and diagnostics. Never expose the policy or route. */
export function buildWindowBudgetStatus(spec) {
  if (!Number.isSafeInteger(spec?.workingWindow) || spec.workingWindow <= 0 ||
      !Number.isSafeInteger(spec.thresholdTokens) || spec.thresholdTokens <= 0 ||
      typeof spec.largeWindowSoftCapApplied !== 'boolean') return {};
  const ratio = spec.effectiveMinimumReductionRatio ?? resolveEffectiveMinimumReductionRatio(spec.policy, spec);
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) return {};
  return {
    workingWindow: spec.workingWindow,
    largeWindowSoftCapApplied: spec.largeWindowSoftCapApplied,
    thresholdTokens: spec.thresholdTokens,
    effectiveMinimumReductionRatio: ratio,
  };
}

export function noteDiagnosticMeasurement(measurement,{stage='before',spec,thresholdTokens=spec?.thresholdTokens,targetTokens}={}) {
  const scope=scopes.getStore();if(!scope)return;
  if(stage==='telemetry'){
    const telemetry=sanitizeCompactionTelemetry(measurement);
    if(!telemetry)return;
    scope.measurements??={};
    scope.measurements.telemetry=telemetry;
    return;
  }
  if(stage==='reinject'){
    const reinject={};
    for(const key of ['reinjectBytes','reinjectFiles','effectiveReinjectMaxBytes']){
      const n=measurement?.[key];
      if(Number.isSafeInteger(n)&&n>=0)reinject[key]=n;
    }
    if(!Object.keys(reinject).length)return;
    scope.measurements??={};
    scope.measurements.reinject=reinject;
    return;
  }
  const value=buildWindowBudgetStatus(spec);
  if(Number.isFinite(measurement?.totalTokens)&&measurement.totalTokens>=0)value.estimatedInputTokens=measurement.totalTokens;
  if(['priced','heuristic','mixed','unknown'].includes(measurement?.precision))value.precision=measurement.precision;
  if(Array.isArray(measurement?.nodes))value.visibleMessages=measurement.nodes.length;
  for(const [key,n] of Object.entries({thresholdTokens,targetTokens}))if(Number.isFinite(n)&&n>=0)value[key]=n;
  if(!Object.keys(value).length)return;
  scope.measurements??={};
  if(stage==='before'){scope.measurements.before??=value;Object.assign(scope.measurements.before,value);}
  else if(stage==='after')scope.measurements.after=value;
}
const SAFE_THROW_SITES = new Set(['budget-arith-exhausted', 'continuation-preflight-budget']);
const safeThrowSite = (value) => (typeof value === 'string' && SAFE_THROW_SITES.has(value) ? value : null);

function numbers(value) {
  const out = {};
  for (const key of numericKeys) if (value?.[key] === null || Number.isSafeInteger(value?.[key]) && value[key] >= 0) out[key] = value[key];
  return out;
}
const SAFE_CAPACITY_REASONS = new Set(['reduction-target-not-met', 'over-message-budget', 'over-threshold']);
const SAFE_ARCHIVE_FAILURE_STAGES = new Set(['oversize', 'attachments', 'write']);
const safeArchiveFailureStage = (value) =>
  typeof value === 'string' && SAFE_ARCHIVE_FAILURE_STAGES.has(value) ? value : null;
const ARCHIVE_CAUSE_FS_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'EBUSY',
  'ENOSPC',
  'EIO',
  'EROFS',
  'EMFILE',
  'ENOTDIR',
  'EISDIR',
]);
const SAFE_DETAIL_ERROR_CODES = new Set([
  'UNKNOWN',
  'TRANSPORT',
  'STREAM_ERROR',
  'EMPTY_RESPONSE',
  'SERVER',
  'OVERLOADED',
  'RATE_LIMIT',
  'INVALID_REQUEST',
  'UNSUPPORTED_CONTENT',
  'ARCHIVE_FAILED',
  'ARCHIVE_OVERSIZE',
]);

// Errors cross adapter boundaries. Rebuild the allowlisted shape even for trusted local throw sites.
function buildContributorFields(item) {
  if (!Number.isSafeInteger(item?.tokens) || item.tokens < 0) return {};
  const { category, tokens, seq } = item;
  if (['system-head', 'tool-definitions', 'unattributed-overhead'].includes(category)) {
    return { topRetainedContributor: { category, tokens } };
  }
  const nodes = ['user-message', 'assistant-message', 'assistant-tool-call', 'tool-result', 'checkpoint', 'surface-node'];
  if (!nodes.includes(category) || !Number.isSafeInteger(seq) || seq < 0) return {};
  return { topRetainedContributor: { category, tokens, seq } };
}

function causes(error) {
  const rows = [], seen = new Set();
  for (let e = error; e && rows.length < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    const rawStatus = e.status ?? e.statusCode ?? e.httpStatus ?? e.response?.status ?? e.failure?.status;
    const status = typeof rawStatus === 'string' && /^\d{3}$/.test(rawStatus) ? Number(rawStatus) : rawStatus;
    const rawCode = safeCode(e.failureCode ?? e.code ?? e.failure?.code);
    const runtime = rawCode === 'UNKNOWN' ? classifyRuntimeError(e) : null;
    const code = runtime?.code ?? rawCode;
    const subReason = safeCordisSubReason(runtime?.subReason) ?? safeMemorySourceReason(e.memorySourceReason);
    const pluginFrame = code === 'UNKNOWN' || code === 'CORDIS_CONTEXT_ERROR' ? extractPluginStackFrame(e.stack) : null;
    const inArchiveChain = error?.code === 'ARCHIVE_FAILED' || rows.some((r) => r.code === 'ARCHIVE_FAILED');
    const rawDetailMessage =
      typeof e.message === 'string' && e.message
        ? e.message
        : (typeof e.failure?.message === 'string' && e.failure.message
            ? e.failure.message
            : safeErrorText(e, '') || null);
    const allowSafeDetail = SAFE_DETAIL_ERROR_CODES.has(code) || (inArchiveChain && ARCHIVE_CAUSE_FS_CODES.has(code));
    const safeDetail = allowSafeDetail ? sanitizeUnknownDetail(rawDetailMessage) : null;
    const archiveFailureStage = safeArchiveFailureStage(e.archiveFailureStage);
    const wlf = sanitizeWindowLookupFailure(e.windowLookupFailure);
    const rowConstraintSourceKinds = (() => {
      const kinds = new Set();
      if (Array.isArray(e.constraintSourceKinds)) {
        for (const k of e.constraintSourceKinds) {
          if (typeof k === 'string' && k && k !== 'user' && k !== 'compact-checkpoint' && SAFE_SOURCE_KIND_RE.test(k)) {
            kinds.add(k);
          }
        }
      }
      if (
        typeof e.constraintSourceKind === 'string' &&
        e.constraintSourceKind &&
        e.constraintSourceKind !== 'user' &&
        e.constraintSourceKind !== 'compact-checkpoint' &&
        SAFE_SOURCE_KIND_RE.test(e.constraintSourceKind)
      ) {
        kinds.add(e.constraintSourceKind);
      }
      return [...kinds].slice(0, 16);
    })();
    rows.push({
      code,
      name: safeCode(e.name),
      ...(subReason ? { subReason } : {}),
      ...(pluginFrame ? { pluginFrame } : {}),
      ...(safeDetail ? { safeDetail } : {}),
      ...(rowConstraintSourceKinds.length > 0 ? { nonUserSourceKinds: rowConstraintSourceKinds } : {}),
      ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { httpStatus:status } : {}),
      ...(Number.isSafeInteger(e.timeoutMs) ? {timeoutMs:e.timeoutMs} : {}),
      ...(Number.isSafeInteger(e.contextWindow) && e.contextWindow >= 0 ? { contextWindow: e.contextWindow } : {}),
      ...(Number.isSafeInteger(e.reservedCompletionTokens) && e.reservedCompletionTokens >= 0 ? { reservedCompletionTokens: e.reservedCompletionTokens } : {}),
      ...(Number.isSafeInteger(e.retainTokens) && e.retainTokens >= 0 ? { retainTokens: e.retainTokens } : {}),
      ...(Number.isSafeInteger(e.thresholdTokens) && e.thresholdTokens >= 0 ? { thresholdTokens: e.thresholdTokens } : {}),
      ...buildContributorFields(e.topRetainedContributor),
      ...(safeThrowSite(e.throwSite) ? { throwSite: safeThrowSite(e.throwSite) } : {}),
      ...(Number.isSafeInteger(e.retainedTokens) && e.retainedTokens >= 0 ? { retainedTokens: e.retainedTokens } : {}),
      ...(Number.isSafeInteger(e.reductionTarget) && e.reductionTarget >= 0 ? { reductionTarget: e.reductionTarget } : {}),
      ...(Number.isSafeInteger(e.archivedTokens) && e.archivedTokens >= 0 ? { archivedTokens: e.archivedTokens } : {}),
      ...(Number.isSafeInteger(e.available) ? { available: e.available } : {}),
      ...(Number.isSafeInteger(e.measuredTokens) && e.measuredTokens >= 0 ? { measuredTokens: e.measuredTokens } : {}),
      ...(Number.isSafeInteger(e.targetTokens) && e.targetTokens >= 0 ? { targetTokens: e.targetTokens } : {}),
      ...(Number.isSafeInteger(e.messageBudgetTokens) && e.messageBudgetTokens >= 0 ? { messageBudgetTokens: e.messageBudgetTokens } : {}),
      ...(Number.isSafeInteger(e.retainedTailTokens) && e.retainedTailTokens >= 0 ? { retainedTailTokens: e.retainedTailTokens } : {}),
      ...(Number.isSafeInteger(e.committedChunks) && e.committedChunks >= 0 ? { committedChunks: e.committedChunks } : {}),
      ...(e.partialCommit === true ? { partialCommit: true } : {}),
      ...(e.userCancelled === true ? { userCancelled: true } : {}),
      ...(typeof e.retryable === 'boolean' ? { retryable: e.retryable } : {}),
      ...(Number.isSafeInteger(e.remainingSeqsCount) && e.remainingSeqsCount >= 0 ? { remainingSeqsCount: e.remainingSeqsCount } : {}),
      ...(typeof e.causeCode === 'string' && e.causeCode ? { causeCode: safeCode(e.causeCode) } : {}),
      ...(typeof e.minimumReductionRatio === 'number' && Number.isFinite(e.minimumReductionRatio) && e.minimumReductionRatio >= 0 && e.minimumReductionRatio <= 1
        ? { minimumReductionRatio: e.minimumReductionRatio }
        : {}),
      ...(typeof e.capacityReason === 'string' && SAFE_CAPACITY_REASONS.has(e.capacityReason)
        ? { capacityReason: e.capacityReason }
        : {}),
      ...(e.localCapacityRejection === true ? { localCapacityRejection: true } : {}),
      ...(typeof e.zeroTextReasoning === 'boolean' ? { zeroTextReasoning: e.zeroTextReasoning } : {}),
      ...(e.reasoningExhausted === true ? { reasoningExhausted: true } : {}),
      ...(Number.isSafeInteger(e.textChars) && e.textChars >= 0 ? { textChars: e.textChars } : {}),
      ...(Number.isSafeInteger(e.reasoningChars) && e.reasoningChars >= 0 ? { reasoningChars: e.reasoningChars } : {}),
      ...(Number.isSafeInteger(e.reasoningTokens) && e.reasoningTokens >= 0 ? { reasoningTokens: e.reasoningTokens } : {}),
      ...(Number.isSafeInteger(e.attemptedMaxTokens) && e.attemptedMaxTokens > 0 ? { attemptedMaxTokens: e.attemptedMaxTokens } : {}),
      ...(safeReasoningEffort(e.effectiveReasoningEffort) ? { effectiveReasoningEffort: safeReasoningEffort(e.effectiveReasoningEffort) } : {}),
      ...(wlf ? { windowLookupFailure: wlf } : {}),
      ...(safeSyscall(e.syscall) ? { syscall: safeSyscall(e.syscall) } : {}),
      ...(safeStorageTarget(e.storageTarget) ? { storageTarget: safeStorageTarget(e.storageTarget) } : {}),
      ...(archiveFailureStage ? { archiveFailureStage } : {}),
      ...(e.archiveOversize === true ? { archiveOversize: true } : {}),
      ...(Number.isSafeInteger(e.estimatedBytes) && e.estimatedBytes >= 0 ? { estimatedBytes: e.estimatedBytes } : {}),
      ...(Number.isSafeInteger(e.maxBytes) && e.maxBytes >= 0 ? { maxBytes: e.maxBytes } : {}),
      ...(safeMemorySourceMeta(e.memorySourceMeta) ? { memorySource: safeMemorySourceMeta(e.memorySourceMeta) } : {}),
      ...(Array.isArray(e.detectedHeadings) ? { detectedHeadingCount: e.detectedHeadings.length, ...(safeDetectedHeadingNumbers(e.detectedHeadings) ? { detectedHeadingNumbers: safeDetectedHeadingNumbers(e.detectedHeadings) } : {}) } : {}),
      progress:numbers(e.diagnostics),
      continuation:numbers(e.continuationProgress),
      ...(Array.isArray(e.failureCodes) ? {failureCodes:e.failureCodes.slice(0,8).map(safeCode)} : {}),
    });
  }
  return rows;
}
export function diagnosticFor(error) {
  const seen = new Set();
  for (let e=error; e && (typeof e==='object'||typeof e==='function') && !seen.has(e); e=e.cause) {
    seen.add(e); const value=receipts.get(e); if(value)return value;
    if(seen.size>=8)break;
  }
  return null;
}
export function transferDiagnostic(from,to) {
  const value=diagnosticFor(from); if(value && to && typeof to==='object')receipts.set(to,value);
  return to;
}
export function beginDiagnosticAttempt(target, settings) {
  const scope=scopes.getStore(); if(!scope)return null;
  scope.totalAttempts++;
  if(scope.attempts.length>=MAX_ATTEMPTS){scope.omittedAttempts++;return null;}
  const row={number:scope.totalAttempts,provider:safeRoute(target.provider),model:safeRoute(target.model),startedAt:new Date().toISOString(),
    maxTokens:settings.maxTokens,timeoutMs:settings.timeoutMs,retryCount:settings.retryCount,retryDelayMs:settings.retryDelayMs??0,requestStarted:false,usageKnown:false,outcome:'pending'};
  scope.attempts.push(row);return row;
}
export function classifyFailureKind(causeList, { requestStarted = false } = {}) {
  const list = Array.isArray(causeList) ? causeList : [];
  const codes = list.map((e) => e?.code).filter(Boolean);
  const isBudgetArithTooLarge = list.some((e) => e?.code === 'CONTINUATION_TOO_LARGE' && e?.throwSite);
  if (isBudgetArithTooLarge) return 'local-storage-or-budget';
  if (codes.some((code) => CONTENT_RETRY_CODES.has(code) || code === 'SUMMARY_FOREIGN_BILI_FORMAT' || code === 'AUDIT_UNAVAILABLE' || /^(?:CONSTRAINT|COVERAGE|SUMMARY_STRUCTURE|PROGRESS_FACT)_/.test(code))) {
    return 'content-validation';
  }
  if (codes.some((code) => /^(?:CONTINUATION_(?:PROGRESS|PERSIST|CALL_BUDGET)|STATE_(?:UNAVAILABLE|INVALID|LOCKED)|ENOSPC|EACCES|EPERM|EBUSY|EIO)/.test(code))) {
    return 'local-storage-or-budget';
  }
  if (codes.includes('BILI_COEXISTENCE_CONFLICT') || codes.includes('BILI_PROXY_CONFLICT')) {
    return 'local-preflight';
  }
  return requestStarted ? 'request' : 'local-preflight';
}

export function finishDiagnosticAttempt(row,meta={}) {
  const activeScope = scopes.getStore();
  if (activeScope && (meta.outcome === 'failed' || meta.error)) activeScope.hadFailure = true;
  if(!row)return;
  if(typeof meta.requestStarted==='boolean')row.requestStarted=meta.requestStarted;
  if(typeof meta.completed==='boolean')row.streamCompleted=meta.completed;
  if(meta.usage && typeof meta.usage==='object') {
    row.usage={};
    for(const key of ['inputTokens','outputTokens','totalTokens','cachedInputTokens','cacheReadTokens','reasoningTokens','cacheWriteTokens','cacheCreationTokens','cacheCreationInputTokens'])if(Number.isFinite(meta.usage[key])&&meta.usage[key]>=0)row.usage[key]=meta.usage[key];
    row.usageKnown=Object.keys(row.usage).length>0;
  }
  if(meta.diagnostics)row.progress=numbers(meta.diagnostics);
  const safeEffort = safeReasoningEffort(meta.effort);
  if (safeEffort) row.effort = safeEffort;
  else if ('effort' in meta || 'appliedEffort' in meta) delete row.effort;
  const safePolicy = safeReasoningEffort(meta.effortPolicy);
  if (safePolicy) row.effortPolicy = safePolicy;
  if ('appliedEffort' in meta) {
    if (meta.appliedEffort === null || meta.appliedEffort === undefined || meta.appliedEffort === 'omitted') {
      row.appliedEffort = 'omitted';
      delete row.effort;
    } else if (typeof meta.appliedEffort === 'string' && meta.appliedEffort.trim()) {
      const safeApplied = safeReasoningEffort(meta.appliedEffort);
      row.appliedEffort = safeApplied ?? 'custom';
      if (!safeApplied) delete row.effort;
    } else {
      row.appliedEffort = 'omitted';
      delete row.effort;
    }
  }
  if (typeof meta.effortReason === 'string' && SAFE_EFFORT_REASONS.has(meta.effortReason)) {
    row.effortReason = meta.effortReason;
  }
  if (typeof meta.zeroTextReasoning === 'boolean') row.zeroTextReasoning = meta.zeroTextReasoning;
  if(meta.error){
    row.errors=causes(meta.error);
    row.failureKind=classifyFailureKind(row.errors, { requestStarted: row.requestStarted });
  }
  if(meta.outcome)row.outcome=meta.outcome;
  if(Number.isInteger(meta.retryDelayMs))row.retryDelayMs=meta.retryDelayMs;
  row.endedAt=new Date().toISOString();
}
export function noteAuditDiagnostic(path) {
  const scope=scopes.getStore();if(!scope)return;
  scope.auditReports.push(path ? {saved:true,path} : {saved:false});
  if(scope.auditReports.length>64)scope.auditReports.shift();
}
const SAFE_FALLBACK_SKIP_REASONS = new Set([
  'exceeds_max_conflicts',
  'exceeds_max_rules',
  'exceeds_max_bytes',
  'exceeds_pin_tokens',
  'hard_conflict',
  'hard_polarity',
  'hard_provenance',
  'ineligible_verdict',
  'no_verified_rule',
  'not_smaller',
  'structure_invalid',
  'retired_memory',
  'progress_conflict',
  'foreign_format',
]);
export function noteDiagnosticAuditFallback(meta) {
  if (!meta || (meta.used !== true && meta.used !== false)) return;
  const scope = scopes.getStore();
  if (!scope) return;
  const prev = scope.auditFallback;
  if (meta.used === false) {
    const skippedReason =
      typeof meta.skippedReason === 'string' && SAFE_FALLBACK_SKIP_REASONS.has(meta.skippedReason)
        ? meta.skippedReason
        : 'ineligible_verdict';
    const blockingCount =
      Number.isSafeInteger(meta.blockingCount) && meta.blockingCount >= 0 ? meta.blockingCount : 0;
    const maxConflicts =
      Number.isSafeInteger(meta.maxConflicts) && meta.maxConflicts > 0 ? meta.maxConflicts : 3;
    const skipped = { skippedReason, blockingCount, maxConflicts };
    if (prev?.used === true) {
      scope.auditFallback = { ...prev, lastSkipped: skipped };
    } else {
      scope.auditFallback = { used: false, ...skipped };
    }
    return;
  }
  const count = Number.isSafeInteger(meta.count) && meta.count >= 0 ? meta.count : 0;
  const pinnedCount = Number.isSafeInteger(meta.pinnedCount) && meta.pinnedCount >= 0 ? meta.pinnedCount : 0;
  const bytes = Number.isSafeInteger(meta.bytes) && meta.bytes >= 0 ? meta.bytes : 0;
  const codes = Array.isArray(meta.codes) ? meta.codes.slice(0, 8).map(safeCode) : [];
  const seqs = Array.isArray(meta.seqs)
    ? meta.seqs.filter((n) => Number.isSafeInteger(n) && n >= 0).slice(0, 16)
    : [];
  if (prev?.used !== true) {
    scope.auditFallback = {
      used: true,
      count,
      pinnedCount,
      codes: [...new Set(codes)],
      seqs: [...new Set(seqs)].sort((a, b) => a - b),
      bytes,
    };
  } else {
    scope.auditFallback = {
      used: true,
      count: prev.count + count,
      pinnedCount: prev.pinnedCount + pinnedCount,
      codes: [...new Set([...prev.codes, ...codes])].slice(0, 8),
      seqs: [...new Set([...prev.seqs, ...seqs])].sort((a, b) => a - b).slice(0, 16),
      bytes: prev.bytes + bytes,
    };
  }
}
export function trackAuditDiagnostic(promise) {
  const scope=scopes.getStore();
  if(scope)scope.pendingAudits.push(Promise.resolve(promise).catch(()=>null));
  return promise;
}
function errorChainMessages(error) {
  const parts = [], seen = new Set();
  for (let e = error; e && parts.length < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (typeof e.message === 'string' && e.message) parts.push(e.message);
  }
  return parts.join('\n');
}
function busyExplanation(error, locale = 'bilingual') {
  const msg = errorChainMessages(error);
  if (/open\s+turn/i.test(msg)) {
    return pickLocale(locale,
      '当前会话存在未结束的对话回合，请等待回复完成后再试。',
      'This session has an open turn. Wait for the reply to finish and retry.');
  }
  if (/session\s+compaction\s+lock/i.test(msg)) {
    return pickLocale(locale,
      '检测到当前会话存在未闭合的压缩锁，请先重新打开会话或重试 /compact 自动恢复。',
      'A stale compaction lock was found for this session. Reopen the session or retry /compact to recover.');
  }
  if (/already\s+in\s+progress|already\s+active\s+for\s+this\s+logical\s+session/i.test(msg)) {
    return pickLocale(locale,
      '当前会话已有压缩或迁移任务正在运行，请等待完成或在进度卡片中暂停后再试。',
      'A compaction or migration task is already running in this session. Wait or pause it in the progress card.');
  }
  return pickLocale(locale,
    '当前会话正在工作或已有压缩进行中，请空闲后再试。',
    'This session is busy or compaction is already running. Retry once idle.');
}
const SAFE_SOURCE_KIND_RE = /^[A-Za-z0-9@._/:+-]{1,80}$/;
function collectNonUserSourceKinds(error) {
  const kinds = new Set();
  const addKind = (val) => {
    if (typeof val !== 'string' || !val || val === 'user' || val === 'compact-checkpoint') return;
    if (SAFE_SOURCE_KIND_RE.test(val) && kinds.size < 16) kinds.add(val);
  };
  const inspectEntry = (e) => {
    if (!e || typeof e !== 'object') return;
    if (Array.isArray(e.constraintSourceKinds)) {
      for (const k of e.constraintSourceKinds) addKind(k);
    }
    addKind(e.constraintSourceKind);
    if (Array.isArray(e.audit?.sourceKinds)) {
      for (const k of e.audit.sourceKinds) addKind(k);
    }
    if (Array.isArray(e.audit?.lost)) {
      for (const item of e.audit.lost) addKind(item?.sourceKind);
    }
    if (typeof e.message === 'string') {
      const m = /\bsource=([A-Za-z0-9@._/:+-]{1,80})/.exec(e.message);
      if (m) addKind(m[1]);
    }
  };
  const seen = new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    inspectEntry(e);
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) inspectEntry(sub);
    }
  }
  return [...kinds];
}
const REFERENCE_PREFIX_RULES_HINT =
  '注意：extraReferenceSourceKinds 与 extraReferencePrefixes 均不在设置页，须在 profile 的 cordis.patch.yml 中定位 - id: compaction-weave-gate → config.engine 配置（严禁填入 "user" 或 "compact-checkpoint"）。仅当 audit-reject 显示被误审消息挂在普通 user/message（source.kind 为空或 "user"）且注入内容独占整个 content[i] 文本块时，才使用 extraReferencePrefixes，并遵守三条铁律：① 仅按字面精确开头匹配（trimmed.startsWith，非正则/通配，2–200 字符，严禁填 "- "/"【" 等短词）；② 整块级生效——若第三方插件把记忆与用户原话混拼在同一文本块内，绝不能配 extraReferencePrefixes（会整块吞掉用户真实指令），应拆为独立块、改用 <untrusted_reference>...</untrusted_reference> XML 容器包裹或赋予独立 source.kind；③ 详细决策树与 YAML 示例见插件包内 docs/ai-reference.md。';

function formatNonUserSourceKindHint(kinds) {
  if (!Array.isArray(kinds) || kinds.length === 0) return '';
  const quoted = kinds.map((k) => `"${k}"`).join('、');
  const first = kinds[0];
  return `检测到被拦截条目来自非用户输入通道 source.kind=${quoted}；若确认为第三方插件/外部记忆注入通道，请在该 profile 的 cordis.patch.yml → - id: compaction-weave-gate → config.engine.extraReferenceSourceKinds 中加入 "${first}" 跳过约束审计（该项不在设置 UI，且严禁填入 "user" 或 "compact-checkpoint"；排查与 YAML 示例见 docs/ai-reference.md）。`;
}
function extractConstraintMeta(error) {
  const seen = new Set();
  let seq = null;
  let source = null;
  let reason = null;
  const SAFE_CONSTRAINT_REASON_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const nonUserSourceKinds = collectNonUserSourceKinds(error);
  const inspectOne = (e) => {
    if (!e || typeof e !== 'object') return;
    if (seq === null && Number.isSafeInteger(e.constraintSeq) && e.constraintSeq >= 0) seq = e.constraintSeq;
    if (source === null && typeof e.constraintSourceKind === 'string' && SAFE_SOURCE_KIND_RE.test(e.constraintSourceKind)) {
      source = e.constraintSourceKind;
    }
    if (reason === null && typeof e.constraintReason === 'string' && SAFE_CONSTRAINT_REASON_RE.test(e.constraintReason)) {
      reason = e.constraintReason;
    }
    if ((seq === null || source === null || reason === null) && typeof e.message === 'string') {
      const m = /\bseq=(\d+)\b(?:,\s*(?:source|reason)=([A-Za-z0-9@._/:+-]{1,80}))?/.exec(e.message);
      if (m) {
        if (seq === null && Number.isSafeInteger(Number(m[1]))) seq = Number(m[1]);
        if (source === null && m[2] && /\bsource=/.test(m[0])) source = m[2];
        if (reason === null && m[2] && /\breason=/.test(m[0]) && SAFE_CONSTRAINT_REASON_RE.test(m[2])) reason = m[2];
      }
      if (reason === null) {
        const rm = /\breason=([A-Za-z0-9_-]{1,64})\b/.exec(e.message);
        if (rm) reason = rm[1];
      }
    }
  };
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    inspectOne(e);
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) inspectOne(sub);
    }
    if (seq !== null && source !== null && reason !== null) break;
  }
  if (source === null && nonUserSourceKinds.length > 0) source = nonUserSourceKinds[0];
  return { seq, source, reason, nonUserSourceKinds };
}
function extractProvenanceMeta(error) {
  const seen = new Set();
  const inspect = (e) => {
    if (!e || typeof e !== 'object') return null;
    let reason = e.constraintReason === 'provenance' ? 'provenance' : null;
    let line = typeof e.provenanceLine === 'string' && e.provenanceLine.trim() ? e.provenanceLine.trim() : null;
    let kind = typeof e.provenanceKind === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(e.provenanceKind) ? e.provenanceKind : null;
    if (typeof e.message === 'string') {
      const m = /\breason=provenance,\s*kind=([A-Za-z0-9_-]{1,64}),\s*line="([^"]*)"/.exec(e.message);
      if (m) {
        reason = 'provenance';
        kind ??= m[1];
        if (!line && m[2]) line = m[2].trim();
      } else if (/\breason=provenance\b/i.test(e.message)) {
        reason = 'provenance';
      }
    }
    return reason === 'provenance' ? { kind: kind ?? 'missing-source', line: line ?? '' } : null;
  };
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    const direct = inspect(e);
    if (direct) return direct;
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) {
        const subMeta = inspect(sub);
        if (subMeta) return subMeta;
      }
    }
  }
  return null;
}

function findHookCancellation(error) {
  const seen = new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e.hookCancelled === true) return e;
  }
  return null;
}
function extractWindowLookupFailure(error) {
  const seen = new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    const direct = sanitizeWindowLookupFailure(e.windowLookupFailure);
    if (direct) return direct;
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) {
        const subWlf = sanitizeWindowLookupFailure(sub?.windowLookupFailure);
        if (subWlf) return subWlf;
      }
    }
  }
  return null;
}
function hasLocalCapacityRejection(error) {
  const seen = new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e.localCapacityRejection === true) return true;
  }
  return false;
}
function formatWindowLookupDetail(wlf, locale = 'bilingual') {
  if (!wlf) return '';
  const target = wlf.provider && wlf.model ? `${wlf.provider}/${wlf.model}` : null;
  const en = (() => {
    const reasonText =
      wlf.reason === 'missing-resolver'
        ? `host missing resolveModelInfo (missing-resolver${target ? `, ${target}` : ''})`
        : wlf.reason === 'missing-window'
          ? `model adapter (resolveModelInfo) returned no context window (missing-window${target ? `, ${target}` : ''})`
          : `model window lookup (resolveModelInfo) failed (code=${wlf.code ?? 'UNKNOWN'}${wlf.name ? `, name=${wlf.name}` : ''}${target ? `, ${target}` : ''})`;
    if (wlf.usedFallback !== false && Number.isSafeInteger(wlf.fallbackWindow)) {
      return `${reasonText}; fell back to windowFallback=${wlf.fallbackWindow}`;
    }
    if (wlf.usedFallback !== false) {
      return `${reasonText}; fell back to windowFallback`;
    }
    return reasonText;
  })();
  const zh = (() => {
    const reasonText =
      wlf.reason === 'missing-resolver'
        ? `宿主未提供模型窗口查询接口（resolveModelInfo 缺失 / missing-resolver${target ? `，${target}` : ''}）`
        : wlf.reason === 'missing-window'
          ? `模型适配器（resolveModelInfo）未返回上下文窗口字段（missing-window${target ? `，${target}` : ''}）`
          : `模型窗口查询（resolveModelInfo）失败（code=${wlf.code ?? 'UNKNOWN'}${wlf.name ? `，name=${wlf.name}` : ''}${target ? `，${target}` : ''}）`;
    if (wlf.usedFallback !== false && Number.isSafeInteger(wlf.fallbackWindow)) {
      return `${reasonText}，已回退到 windowFallback=${wlf.fallbackWindow}`;
    }
    if (wlf.usedFallback !== false) {
      return `${reasonText}，已回退到 windowFallback`;
    }
    return reasonText;
  })();
  return selectLocalizedText(locale, zh, en);
}
function findZeroTextReasoningExhaustion(error, causeRows, scopeAttempts) {
  const attemptsList = Array.isArray(scopeAttempts) ? scopeAttempts : [];
  for (let i = causeRows.length - 1; i >= 0; i -= 1) {
    const c = causeRows[i];
    if (!c) continue;
    const rChars = Number.isSafeInteger(c.reasoningChars) ? c.reasoningChars : (Number.isSafeInteger(c.progress?.reasoningChars) ? c.progress.reasoningChars : 0);
    const rTokens = Number.isSafeInteger(c.reasoningTokens) ? c.reasoningTokens : (Number.isSafeInteger(c.progress?.reasoningTokens) ? c.progress.reasoningTokens : 0);
    const tChars = Number.isSafeInteger(c.textChars) ? c.textChars : (Number.isSafeInteger(c.progress?.textChars) ? c.progress.textChars : null);
    if (c.reasoningExhausted === true || (c.zeroTextReasoning === true && tChars === 0 && (rChars >= 4000 || rTokens >= 1024))) {
      return {
        reasoningChars: rChars,
        reasoningTokens: rTokens,
        attemptedMaxTokens: c.attemptedMaxTokens ?? c.progress?.attemptedMaxTokens ?? null,
        effort: c.effectiveReasoningEffort ?? null,
        attemptCount: attemptsList.length,
      };
    }
  }
  for (let i = attemptsList.length - 1; i >= 0; i -= 1) {
    const a = attemptsList[i];
    if (!a) continue;
    const rChars = Number.isSafeInteger(a.progress?.reasoningChars) ? a.progress.reasoningChars : 0;
    const rTokens =
      Number.isSafeInteger(a.usage?.reasoningTokens)
        ? a.usage.reasoningTokens
        : (Number.isSafeInteger(a.progress?.reasoningTokens) ? a.progress.reasoningTokens : 0);
    const tChars = Number.isSafeInteger(a.progress?.textChars) ? a.progress.textChars : null;
    if ((a.zeroTextReasoning === true || tChars === 0) && (rChars >= 4000 || rTokens >= 1024)) {
      return {
        reasoningChars: rChars,
        reasoningTokens: rTokens,
        attemptedMaxTokens: a.maxTokens ?? a.progress?.attemptedMaxTokens ?? null,
        effort: a.effort ?? null,
        attemptCount: attemptsList.length,
      };
    }
  }
  return null;
}

function serviceFailureText(causeRows, locale = 'bilingual') {
  // The aggregate also records earlier failed targets. The cause chain
  // describes the final target, including an explicit quota code on HTTP 429.
  const status = causeRows.findLast(x => x.httpStatus)?.httpStatus;
  const quota = /^(?:QUOTA|QUOTA_EXCEEDED|ACCOUNT_QUOTA|INSUFFICIENT_QUOTA|PAYMENT_REQUIRED)$/i;
  const limited = /^(?:RATE_LIMIT|RATE_LIMITED|RATE_LIMIT_EXCEEDED|TOO_MANY_REQUESTS)$/i;
  const serverErr = /^(?:SERVER|SERVER_ERROR|SERVICE_UNAVAILABLE|BAD_GATEWAY|GATEWAY_TIMEOUT|OVERLOADED|HTTP_5\d\d)$/i;
  const timeoutCode = /^(?:TIMEOUT|ETIMEDOUT|SUMMARY_TIMEOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/i;
  const networkCode = /^(?:NETWORK|NETWORK_ERROR|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|FETCH_FAILED|UND_ERR_SOCKET)$/i;
  const denied = /AUTH|CREDENTIAL|PERMISSION/;
  const serviceCode = causeRows.findLast(x =>
    quota.test(x.code) || limited.test(x.code) || serverErr.test(x.code) ||
    timeoutCode.test(x.code) || networkCode.test(x.code) || denied.test(x.code),
  )?.code ?? causeRows.findLast(x => x.failureCodes?.length)?.failureCodes.at(-1);
  if (status === 402 || quota.test(serviceCode)) {
    return pickLocale(locale,
      `摘要服务额度或余额不足（${status ?? 402}/QUOTA），请检查计费额度或更换摘要模型。`,
      `Summary service quota or balance exhausted (${status ?? 402}/QUOTA). Check billing quota or switch summary model.`);
  }
  if (status === 401 || status === 403 || denied.test(serviceCode)) {
    return pickLocale(locale,
      `摘要服务拒绝访问（${status ?? serviceCode}），请检查凭据或权限。`,
      `Summary service rejected credentials or permissions (${status ?? serviceCode}). Check API key and access scope.`);
  }
  if (status === 429 || limited.test(serviceCode)) {
    return pickLocale(locale,
      '摘要服务触发限流（429/RATE_LIMIT），请稍后重试或降低摘要并发数。',
      'Summary service rate-limited (429/RATE_LIMITED). Retry later or lower summary concurrency.');
  }
  if (status === 503 || (typeof status === 'number' && status >= 500 && status <= 599) || serverErr.test(serviceCode)) {
    const label = serviceCode && /^HTTP_5\d\d$/i.test(serviceCode) ? serviceCode : (status ?? serviceCode ?? 503);
    const codeTag = String(label).toUpperCase() === 'SERVER' ? 'SERVER' : `${label}/SERVER`;
    return pickLocale(locale,
      `摘要服务暂时不可用（${codeTag}），请稍后重试或切换摘要模型。`,
      `Summary service temporarily unavailable (${codeTag}). Retry later or switch summary model.`);
  }
  if (timeoutCode.test(serviceCode)) {
    return pickLocale(locale,
      `摘要服务连接或响应超时（${serviceCode}），请稍后重试或检查超时设置与摘要模型延迟。`,
      `Summary request timed out (${serviceCode}). Retry later or check summaryTimeoutMs / model latency.`);
  }
  if (networkCode.test(serviceCode)) {
    return pickLocale(locale,
      `摘要服务网络异常（${serviceCode}），请检查网络连接或代理配置后重试。`,
      `Network error contacting summary service (${serviceCode}). Check connectivity/proxy and retry.`);
  }
  return null;
}

// The hard threshold caps every reduction target, including a zero reduction ratio.
function buildRetentionAdvice({ topRetainedContributor: item, thresholdTokens, retainedTokens }, locale = 'bilingual') {
  const seq = item?.seq === undefined ? '' : ', seq=' + item.seq;
  const en = (() => {
    const detail = item ? `Largest retained item: ${item.category}${seq} (~${item.tokens} tokens). ` : '';
    if (Number.isSafeInteger(thresholdTokens) && retainedTokens >= thresholdTokens - 1) {
      return detail + 'Retained region already fills threshold-1; lowering minimumReductionRatio alone cannot help. Review retained items, try /compact --all, or start a new session.';
    }
    return detail + 'Lower minimumReductionRatio or retainRatio in Settings → Context Compaction (Weave), or run /compact --all.';
  })();
  const zh = (() => {
    const detail = item ? '最大保留项为 ' + item.category + seq + '，约 ' + item.tokens + ' tokens。' : '';
    if (Number.isSafeInteger(thresholdTokens) && retainedTokens >= thresholdTokens - 1) {
      return detail + '保留区已达阈值减一，仅调小 minimumReductionRatio 无法解决当前选区。请检查超大保留项，考虑 /compact --all 或新会话。';
    }
    return detail + '建议在「设置 → 上下文压缩」适当调小 minimumReductionRatio 或 retainRatio，或在必要时执行 /compact --all 后重试。';
  })();
  return pickLocale(locale, zh, en);
}

export function failureExplanation(error, scopeWindowLookupFailure = null, scopeAttempts = null, options = {}) {
  const locale = resolveMessageLocale({ locale: options?.locale });
  const causeRows = causes(error);
  const codes=causeRows.flatMap(x=>[x.code,...(x.failureCodes??[])]);
  if (codes.includes('RECOVERY_REQUIRED') || causeRows.some(row => row.causeCode === 'RECOVERY_REQUIRED')) {
    return pickLocale(locale,
      '压缩未能正常提交或保存（RECOVERY_REQUIRED）。请保留恢复记录，先重载 DSH 并重新打开原会话，等待恢复完成。若仍提示恢复失败，请暂停重试。',
      'Recovery required (RECOVERY_REQUIRED). Keep the recovery journal, reload DSH, reopen this session, and wait for recovery to finish before retrying.');
  }
  const hookCancel = findHookCancellation(error);
  if (hookCancel) {
    const detail = redactCredentials(String(hookCancel.hookReason ?? hookCancel.message ?? ''))
      .replace(/^compaction cancelled by weave\/pre-compact hook:\s*/i, '')
      .trim();
    return pickLocale(locale,
      `本次压缩已被插件钩子（weave/pre-compact）取消。${detail}`,
      `Compaction cancelled by weave/pre-compact hook.${detail ? ' ' + detail : ''}`);
  }
  const budget=continuationBudgetText(error, { locale });if(budget)return budget;
  const code=codes.find(x=>!['UNKNOWN','summary','commit','persistence','SUMMARY_ALL_FAILED','COMPACTION_AUTOMATIC_BLOCKED','COMPACTION_CAPACITY_BLOCKED'].includes(x))??codes[0]??'UNKNOWN';
  const cancelled = causeRows.some(row => row.userCancelled) || error?.name === 'AbortError' ||
    ['cancelled','ABORTED','CANCELLED'].includes(error?.code);
  if (error?.compactionStage === 'commit' || ['commit', 'persistence'].includes(error?.code) || (cancelled && error?.partialCommit)) {
    const partialRow = causeRows.find((x) => x.partialCommit === true || (Number.isSafeInteger(x.committedChunks) && x.committedChunks > 0));
    const isPartialCommit = error?.partialCommit === true || causeRows.some((x) => x.partialCommit === true);
    const committedChunks = Number.isSafeInteger(error?.committedChunks)
      ? error.committedChunks
      : (Number.isSafeInteger(partialRow?.committedChunks) ? partialRow.committedChunks : 0);
    const remainingSeqsCount = Number.isSafeInteger(error?.remainingSeqsCount)
      ? error.remainingSeqsCount
      : (Number.isSafeInteger(partialRow?.remainingSeqsCount) ? partialRow.remainingSeqsCount : null);
    const retryableFlag =
      typeof error?.retryable === 'boolean'
        ? error.retryable
        : causeRows.find((x) => typeof x.retryable === 'boolean')?.retryable;
    if (isPartialCommit && committedChunks > 0 && retryableFlag !== false) {
      const en = (() => {
        const remText = Number.isSafeInteger(remainingSeqsCount) && remainingSeqsCount > 0 ? ` (${remainingSeqsCount} remaining)` : '';
        const reason = cancelled ? 'Compaction was cancelled.' : serviceFailureText(causeRows, 'en') ?? `Interrupted (${code}).`;
        const next = remainingSeqsCount === 0
          ? 'Check compaction status; no pending messages remain.'
          : 'Check status and run /compact resume.';
        return `Committed ${committedChunks} checkpoint(s)${remText}. ${reason} ${next}`;
      })();
      const zh = (() => {
        const remText = Number.isSafeInteger(remainingSeqsCount) && remainingSeqsCount > 0
          ? `，剩余 ${remainingSeqsCount} 条待继续`
          : '';
        const reason = cancelled ? '本次压缩已取消。' : serviceFailureText(causeRows, 'zh') ?? `本次压缩中断（${code}）。`;
        const next = remainingSeqsCount === 0
          ? '请先检查压缩状态，当前未记录待续压的消息。'
          : '请先检查压缩状态，若有可用断点，可点击「继续压缩」或执行 /compact resume。';
        return `已安全提交 ${committedChunks} 段压缩检查点${remText}。${reason}${next}`;
      })();
      return pickLocale(locale, zh, en);
    }
    return pickLocale(locale,
      `压缩未能正常提交或保存（${code}）。部分步骤可能已完成，请先检查保留的恢复记录，再决定是否重试。`,
      `Compaction could not be committed or saved (${code}). Inspect the recovery record before retrying.`);
  }
  if (cancelled) {
    return pickLocale(locale,
      '本次压缩已取消。请先检查压缩状态，若有可用断点，可执行 /compact resume。',
      'Compaction cancelled. Check for a resumable checkpoint and run /compact resume if available.');
  }
  const serviceFailure = serviceFailureText(causeRows, locale);
  if (serviceFailure && (causeRows.some(row => row.code === 'SUMMARY_ALL_FAILED') || /^(?:QUOTA|QUOTA_EXCEEDED|RATE_LIMITED|TIMEOUT|NETWORK|SERVER)$/i.test(code))) {
    return serviceFailure;
  }
  if (code === 'SUMMARY_TOOL_CALL' || codes.includes('SUMMARY_TOOL_CALL')) {
    return pickLocale(locale,
      '摘要模型在未输出正文的情况下发起了工具调用（SUMMARY_TOOL_CALL），未提交摘要，原上下文仍保留。请重试或切换更遵循摘要指令的摘要模型。',
      'Summary model issued a tool call without summary text (SUMMARY_TOOL_CALL); original context retained. Retry or switch summary model.');
  }
  const reasoningExhausted = findZeroTextReasoningExhaustion(error, causeRows, scopeAttempts);
  if (reasoningExhausted) {
    const enParts = [];
    const zhParts = [];
    if (reasoningExhausted.reasoningChars > 0) {
      zhParts.push(`thinking≈${reasoningExhausted.reasoningChars} 字符`);
      enParts.push(`thinking~${reasoningExhausted.reasoningChars} chars`);
    }
    if (reasoningExhausted.reasoningTokens > 0) {
      zhParts.push(`reasoningTokens=${reasoningExhausted.reasoningTokens}`);
      enParts.push(`reasoningTokens=${reasoningExhausted.reasoningTokens}`);
    }
    if (reasoningExhausted.attemptedMaxTokens) {
      zhParts.push(`maxTokens=${reasoningExhausted.attemptedMaxTokens}`);
      enParts.push(`maxTokens=${reasoningExhausted.attemptedMaxTokens}`);
    }
    if (reasoningExhausted.effort) {
      zhParts.push(`effort=${reasoningExhausted.effort}`);
      enParts.push(`effort=${reasoningExhausted.effort}`);
    }
    if (reasoningExhausted.attemptCount > 0) {
      zhParts.push(`attempts=${reasoningExhausted.attemptCount}`);
      enParts.push(`attempts=${reasoningExhausted.attemptCount}`);
    }
    const zhStats = zhParts.length > 0 ? `（${zhParts.join('，')}，正文输出 0 字符）` : '（正文输出 0 字符）';
    const enStats = enParts.length > 0 ? ` (${enParts.join(', ')}, 0 text chars)` : ' (0 text chars)';
    return pickLocale(locale,
      `摘要模型将额度耗尽在内部推理而未能产出正文${zhStats}（${code}），原上下文仍保留。建议将 summaryReasoningEffort 调为 none 或 low、检查 maxTokens 上限，或更换摘要模型后重试。`,
      `Summary model exhausted output budget on reasoning without text${enStats} (${code}); original context retained. Set summaryReasoningEffort to none/low, check maxTokens, or switch summary model.`);
  }
  const timeout=summaryTimeoutText(error, { locale });if(timeout)return timeout;
  if(codes.some(c=>/^(?:TIMEOUT|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(c))) {
    return pickLocale(locale,
      `摘要服务连接或响应超时（${code}），本次压缩未完成。请查看诊断中的尝试次数和用量。`,
      `Summary service timed out (${code}). Retry later or check attempts and usage in diagnostics.`);
  }
  if (serviceFailure) return serviceFailure;
  if(code==='COMPACTION_INVALID_BUDGET'||codes.includes('COMPACTION_INVALID_BUDGET')){
    const c=causes(error).find(x=>x.code==='COMPACTION_INVALID_BUDGET')??causes(error)[0];
    const parts=['COMPACTION_INVALID_BUDGET'];
    if(Number.isSafeInteger(c?.contextWindow))parts.push(`contextWindow=${c.contextWindow}`);
    if(Number.isSafeInteger(c?.reservedCompletionTokens))parts.push(`reservedCompletionTokens=${c.reservedCompletionTokens}`);
    return pickLocale(locale,
      `上下文窗口消息预算不足（${parts.join('，')}）：扣除预留 maxTokens 后可用预算 <= 0。请检查 contextWindow、maxTokens、windowProviderMap 或 windowFallback 配置。`,
      `Invalid compaction budget (${parts.join(', ')}): message budget after reserving maxTokens is <= 0. Check contextWindow, maxTokens, windowProviderMap, or windowFallback.`);
  }
  if(code==='COMPACTION_RETAIN_EXCEEDS_THRESHOLD'||codes.includes('COMPACTION_RETAIN_EXCEEDS_THRESHOLD')){
    const c=causes(error).find(x=>x.code==='COMPACTION_RETAIN_EXCEEDS_THRESHOLD')??causes(error)[0];
    const parts=['COMPACTION_RETAIN_EXCEEDS_THRESHOLD'];
    if(Number.isSafeInteger(c?.retainTokens))parts.push(`retainTokens=${c.retainTokens}`);
    if(Number.isSafeInteger(c?.thresholdTokens))parts.push(`thresholdTokens=${c.thresholdTokens}`);
    if(Number.isSafeInteger(c?.contextWindow))parts.push(`contextWindow=${c.contextWindow}`);
    if(Number.isSafeInteger(c?.reservedCompletionTokens))parts.push(`reservedCompletionTokens=${c.reservedCompletionTokens}`);
    return pickLocale(locale,
      `压缩保留预算大于或等于触发阈值（${parts.join('，')}）。请调低 retainTokens / retainRatio，或调高 thresholdRatio / contextWindow。`,
      `Retain budget >= compaction threshold (${parts.join(', ')}). Lower retainTokens/retainRatio, or raise thresholdRatio/contextWindow.`);
  }
  const wlf = extractWindowLookupFailure(error) ?? sanitizeWindowLookupFailure(scopeWindowLookupFailure);
  const localCap = hasLocalCapacityRejection(error);
  if (code === 'CONTEXT_WINDOW_EXCEEDED' || codes.includes('CONTEXT_WINDOW_EXCEEDED')) {
    if (localCap && wlf && wlf.usedFallback !== false) {
      return pickLocale(locale,
        `本地容量预检拒载（CONTEXT_WINDOW_EXCEEDED，localCapacityRejection）。${formatWindowLookupDetail(wlf, 'zh')}。请在 windowProviderMap 或 windowFallback 指定准确窗口后重试。`,
        `Local capacity preflight rejected request (CONTEXT_WINDOW_EXCEEDED, localCapacityRejection). ${formatWindowLookupDetail(wlf, 'en')}. Set windowProviderMap or windowFallback and retry.`);
    }
    if (localCap) {
      return pickLocale(locale,
        '本地容量预检拒载（CONTEXT_WINDOW_EXCEEDED，localCapacityRejection）：摘要请求超出可用上下文窗口与预留预算。请缩小跨度或检查窗口配置。',
        'Local capacity preflight rejected request (CONTEXT_WINDOW_EXCEEDED, localCapacityRejection): summary request exceeds context window minus reserved output. Shrink the span or check window settings.');
    }
    if (wlf && wlf.usedFallback !== false) {
      return pickLocale(locale,
        `模型上下文窗口超限（CONTEXT_WINDOW_EXCEEDED）。请在「设置 → 上下文压缩 → 窗口与容量控制」或 windowProviderMap / windowFallback 覆盖。详情：${formatWindowLookupDetail(wlf, 'zh')}。`,
        `Context window exceeded (CONTEXT_WINDOW_EXCEEDED). Override windowProviderMap or windowFallback in Settings → Window & capacity control. Details: ${formatWindowLookupDetail(wlf, 'en')}.`);
    }
    return pickLocale(locale,
      '模型上下文窗口超限（CONTEXT_WINDOW_EXCEEDED）。请缩小单批跨度或检查模型窗口与 maxTokens 配置。',
      'Context window exceeded (CONTEXT_WINDOW_EXCEEDED). Shrink the span or check the model context window and maxTokens.');
  }
  if (code === 'BREAKER_BLOCK_POLICY' || codes.includes('BREAKER_BLOCK_POLICY')) {
    return pickLocale(locale,
      '当前熔断策略为严格阻断（BREAKER_BLOCK_POLICY），已禁止绕过或跳过压缩。请排查原因后执行 /compact reset。',
      'Circuit breaker is in block mode (BREAKER_BLOCK_POLICY); bypassing or skipping compaction is disabled. Check diagnostics or run /compact reset after fixing the cause.');
  }
  if (code === 'COMPACTION_STOPPED' || codes.includes('COMPACTION_STOPPED')) {
    return pickLocale(locale,
      '自动压缩已触发熔断暂停（COMPACTION_STOPPED）。请查看诊断排查原因，修复后执行 /compact reset（若策略允许也可执行 /compact skip-once 单次跳过软压力压缩）。',
      'Automatic compaction is paused by the circuit breaker (COMPACTION_STOPPED). Review diagnostics, fix the issue, and run /compact reset (or use /compact skip-once if allowed).');
  }
  if ((code === 'SUMMARY_GROUP_TOO_LARGE' || code === 'COMPACTION_REQUEST_BUDGET_EXCEEDED') && wlf && wlf.usedFallback !== false) {
    return pickLocale(locale,
      `本地容量预算不足（${code}）：请在 windowProviderMap / windowFallback 指定正确窗口。详情：${formatWindowLookupDetail(wlf, 'zh')}。`,
      `Local capacity budget exceeded (${code}). Configure windowProviderMap / windowFallback in Settings → Window & capacity control. Details: ${formatWindowLookupDetail(wlf, 'en')}.`);
  }
  if (code === 'COMPACTION_REQUEST_BUDGET_EXCEEDED' || codes.includes('COMPACTION_REQUEST_BUDGET_EXCEEDED')) {
    return pickLocale(locale,
      '上下文已超出消息硬预算（COMPACTION_REQUEST_BUDGET_EXCEEDED），无法直接发送。请先压缩历史、调低保留预算，或检查 windowProviderMap 与 maxTokens 配置。',
      'Context exceeds the hard message budget (COMPACTION_REQUEST_BUDGET_EXCEEDED). Compact history first, lower retained tokens, or check windowProviderMap / maxTokens.');
  }
  const allCauses=causes(error);
  if (
    code === 'COMPACTION_CAPACITY_BLOCKED' ||
    (code === 'COMPACTION_AUTOMATIC_BLOCKED' && codes.includes('COMPACTION_CAPACITY_BLOCKED'))
  ) {
    const hasCapMeta = (x) =>
      Number.isSafeInteger(x?.measuredTokens) ||
      Number.isSafeInteger(x?.targetTokens) ||
      Number.isSafeInteger(x?.messageBudgetTokens) ||
      Boolean(x?.capacityReason);
    const cap =
      allCauses.find((x) => x.code === 'COMPACTION_CAPACITY_BLOCKED' && hasCapMeta(x)) ??
      allCauses.find(hasCapMeta) ??
      allCauses.find((x) => x.code === 'COMPACTION_CAPACITY_BLOCKED') ??
      allCauses[0];
    const details = [];
    const enDetails = [];
    if (Number.isSafeInteger(cap?.measuredTokens)) { details.push(`当前约 ${cap.measuredTokens} tokens`); enDetails.push(`current ~${cap.measuredTokens} tokens`); }
    if (Number.isSafeInteger(cap?.targetTokens)) { details.push(`目标 <= ${cap.targetTokens} tokens`); enDetails.push(`target <= ${cap.targetTokens} tokens`); }
    if (cap?.capacityReason === 'over-message-budget' && Number.isSafeInteger(cap?.messageBudgetTokens)) {
      details.push(`消息硬预算 ${cap.messageBudgetTokens} tokens`);
      enDetails.push(`message budget ${cap.messageBudgetTokens} tokens`);
    } else if (Number.isSafeInteger(cap?.thresholdTokens) && (cap?.capacityReason === 'over-threshold' || !Number.isSafeInteger(cap?.targetTokens))) {
      details.push(`触发线 ${cap.thresholdTokens} tokens`);
      enDetails.push(`threshold ${cap.thresholdTokens} tokens`);
    }
    const isOverTail =
      Number.isSafeInteger(cap?.retainedTailTokens) &&
      Number.isSafeInteger(cap?.retainTokens) &&
      cap.retainTokens > 0 &&
      cap.retainedTailTokens > cap.retainTokens * 1.5;
    if (Number.isSafeInteger(cap?.retainedTailTokens) && Number.isSafeInteger(cap?.retainTokens)) {
      if (isOverTail) {
        const overTokens = cap.retainedTailTokens - cap.retainTokens;
        const ratio = (cap.retainedTailTokens / cap.retainTokens).toFixed(1);
        details.push(`未压缩尾部保留区约占 ${cap.retainedTailTokens} tokens（保留预算 ${cap.retainTokens} tokens，超出目标预算约 ${overTokens} tokens / ${ratio}×）`);
        enDetails.push(`retained tail ~${cap.retainedTailTokens} tokens (budget ${cap.retainTokens}, over by ~${overTokens} / ${ratio}x)`);
      } else {
        details.push(`未压缩尾部保留区约占 ${cap.retainedTailTokens} tokens（保留预算 ${cap.retainTokens} tokens）`);
        enDetails.push(`retained tail ~${cap.retainedTailTokens} tokens (budget ${cap.retainTokens})`);
      }
    } else if (Number.isSafeInteger(cap?.retainedTailTokens)) {
      details.push(`未压缩尾部保留区约占 ${cap.retainedTailTokens} tokens`);
      enDetails.push(`retained tail ~${cap.retainedTailTokens} tokens`);
    } else if (Number.isSafeInteger(cap?.retainTokens)) {
      details.push(`尾部保留区预算 ${cap.retainTokens} tokens`);
      enDetails.push(`tail budget ${cap.retainTokens} tokens`);
    }
    if (Number.isSafeInteger(cap?.committedChunks) && cap.committedChunks > 0) {
      details.push(`已提交 ${cap.committedChunks} 段摘要`);
      enDetails.push(`${cap.committedChunks} chunk(s) committed`);
    }
    if (cap?.capacityReason === 'reduction-target-not-met' && typeof cap?.minimumReductionRatio === 'number') {
      details.push(`最小压缩幅度 ${Math.round(cap.minimumReductionRatio * 100)}%`);
      enDetails.push(`min reduction ${Math.round(cap.minimumReductionRatio * 100)}%`);
    }
    const enDetailText = enDetails.length ? ` (${enDetails.join(', ')})` : '';
    const enLookup = wlf && wlf.usedFallback !== false ? ` Window lookup: ${formatWindowLookupDetail(wlf, 'en')}.` : '';
    const enAdvice = isOverTail
      ? 'Check oversized recent messages or tool outputs; try /compact --all, lower retainRatio/retainTokens, manualRetainRatio/manualRetainTokens, or minimumReductionRatio, or start a new session.'
      : 'Try /compact --all, lower retainRatio/retainTokens, manualRetainRatio/manualRetainTokens, or minimumReductionRatio, or start a new session.';
    const detailText = details.length ? `（${details.join('，')}）` : '';
    const lookupNote = wlf && wlf.usedFallback !== false ? `同时检测到${formatWindowLookupDetail(wlf, 'zh')}。` : '';
    const overTailAdvice = isOverTail
      ? '建议优先检查近期超大消息或大工具输出；可执行 /compact --all（折叠尾部保留区），或在设置中适当调小 retainRatio / retainTokens、manualRetainRatio / manualRetainTokens 或 minimumReductionRatio，也可在新会话中继续。'
      : '建议：执行 /compact --all（折叠尾部保留区），或在设置中适当调小 retainRatio / retainTokens、manualRetainRatio / manualRetainTokens 或 minimumReductionRatio，也可在新会话中继续。';
    return pickLocale(locale,
      `自动压缩未达容量目标（COMPACTION_CAPACITY_BLOCKED）。${overTailAdvice}${detailText}${lookupNote}`,
      `Automatic compaction did not meet the capacity target (COMPACTION_CAPACITY_BLOCKED). ${enAdvice}${enDetailText}${enLookup}`);
  }
  if (code === 'busy') return busyExplanation(error, locale);
  if(code==='SPAN_CHANGED'||code==='changed') {
    return pickLocale(locale,
      '压缩期间会话内容发生变化，本次替换已停止，请稍后重试。',
      'Session content changed during compaction (SPAN_CHANGED). Retry shortly.');
  }
  if(code==='PROGRESS_FACT_CONFLICT') {
    return pickLocale(locale,
      '摘要与进度事实存在差异（PROGRESS_FACT_CONFLICT），请核对摘要或重试。',
      'Summary differs from recorded progress facts (PROGRESS_FACT_CONFLICT). Review the summary or retry.');
  }
  if(/PROGRESS_SOURCE|PROGRESS_SELECTION/.test(code)) {
    return pickLocale(locale,
      `进度事实的原始来源无法可靠核验（${code}），已停止本次压缩并保留原上下文。`,
      `Progress fact source could not be verified (${code}). Original context retained.`);
  }
  if(code==='CHECKPOINT_PRESERVED_UNREADABLE') {
    return pickLocale(locale,
      '无法解析历史检查点中的保留来源（CHECKPOINT_PRESERVED_UNREADABLE）。若曾使用外部压缩插件，请先执行 /compact migrate 后再压缩。',
      'Could not read preserved entries in an earlier checkpoint (CHECKPOINT_PRESERVED_UNREADABLE). Run /compact migrate first if converted from another plugin.');
  }
  if(code==='CONTINUATION_TOOL_GROUP_OPEN') {
    return pickLocale(locale,
      '当前会话尾部存在未闭合的工具调用组（CONTINUATION_TOOL_GROUP_OPEN），请等待工具调用完成或修复配对后重试。',
      'Open tool-call group at the tail of the session (CONTINUATION_TOOL_GROUP_OPEN). Wait for tool results to complete and retry.');
  }
  if (codes.includes('RESUMABLE_COMPACTION_PENDING') || codes.includes('CONTINUATION_PENDING_FOCUS_CONFLICT')) {
    return pickLocale(locale,
      '当前有未完成的压缩断点，本次聚焦指令未执行。请先用 /compact 继续原任务，或用 /compact discard 放弃断点后再执行聚焦压缩。',
      'A compaction checkpoint is pending; the focused instruction was not run. Run /compact to resume the original task, or /compact discard to clear it first.');
  }
  if (
    code === 'CONTINUATION_PENDING_SOURCE_CHANGED' ||
    code === 'CONTINUATION_PENDING_INVALID' ||
    codes.includes('CONTINUATION_PENDING_SOURCE_CHANGED') ||
    codes.includes('CONTINUATION_PENDING_INVALID')
  ) {
    return pickLocale(locale,
      `原对话历史完整保留未被破坏。压缩范围、源消息已变化或断点已失效（${code}）。请执行 /compact discard 清理旧断点，再用 /compact 重新压缩。`,
      `Original conversation history is intact. The pending continuation range or source changed or became invalid (${code}). Run /compact discard and re-run /compact.`);
  }
  // A conflicting selection leaves the verified range and its paid receipts intact.
  if (codes.includes('CONTINUATION_PENDING_RANGE')) {
    return pickLocale(locale,
      '原对话历史完整保留未被破坏。本次选区与已冻结范围冲突（CONTINUATION_PENDING_RANGE），请先执行 /compact 完成原范围，或确认放弃后执行 /compact discard。',
      'Original conversation history is intact. This selection conflicts with the frozen continuation range (CONTINUATION_PENDING_RANGE). Run /compact to finish the original range, or /compact discard to drop it.');
  }
  if(code==='ARCHIVE_SOURCE_INVALID') {
    return pickLocale(locale,
      '归档工具调用引用超出单次上限或无法核验（ARCHIVE_SOURCE_INVALID），已停止提交并保留原上下文。建议分波压缩或执行 /compact migrate。',
      'Archived tool-source reference is invalid or over limit (ARCHIVE_SOURCE_INVALID). Original context retained; try smaller batches or /compact migrate.');
  }
  if(code==='MEMORY_SOURCE_UNAVAILABLE'||codes.includes('MEMORY_SOURCE_UNAVAILABLE')){
    const memCause=allCauses.find(x=>x.code==='MEMORY_SOURCE_UNAVAILABLE')??{};
    const subReason=memCause.subReason??null;
    const ms=memCause.memorySource??null;
    const parts=[
      subReason?`subReason=${subReason}`:null,
      Number.isSafeInteger(ms?.seq)?`seq=${ms.seq}`:null,
      ms?.sourceKind?`sourceKind=${ms.sourceKind}`:null,
      ms?.blockTypes?`blockTypes=${JSON.stringify(ms.blockTypes)}`:null,
    ].filter(Boolean);
    const meta=parts.length?`MEMORY_SOURCE_UNAVAILABLE, ${parts.join(', ')}`:'MEMORY_SOURCE_UNAVAILABLE';
    if(['missing_event','sha_mismatch','non_user_source','missing_text'].includes(subReason)){
      return pickLocale(locale,
        `记忆来源完整性校验未通过（${meta}），已停止压缩并保留原上下文。`,
        `Memory source integrity check failed (${meta}). Original context retained.`);
    }
    return pickLocale(locale,
      `记忆来源坐标或片段校验未通过（${meta}），已停止压缩并保留原上下文。`,
      `Memory source span check failed (${meta}). Original context retained.`);
  }
  if(code==='SQLITE_RESTORE_UNSUPPORTED') {
    return pickLocale(locale,
      'SQLite 会话不支持原地还原快照或旧 JSONL 备份，当前会话未改动。可用 /compact backups 查看备份路径。',
      'SQLite sessions do not support in-place backup restore (SQLITE_RESTORE_UNSUPPORTED). Run /compact backups to see backup paths.');
  }
  if(code==='BACKUP_RESTORE_UNAVAILABLE') {
    return pickLocale(locale,
      '当前宿主事务适配器不可用，无法在线还原备份（BACKUP_RESTORE_UNAVAILABLE）。请关闭 DSH 后离线还原。',
      'Online backup restore is unavailable on this host (BACKUP_RESTORE_UNAVAILABLE). Close DSH to restore offline.');
  }
  if(code==='BILI_BACKUP_FAILED'||/^BACKUP_(?:VERIFICATION_FAILED|ENCODING_MISMATCH|RESTORE_INVALID|NOT_FOUND)$/.test(code)) {
    return pickLocale(locale,
      `会话备份或校验未通过（${code}），原会话文件未改动。请检查磁盘空间、文件权限或编码后重试。`,
      `Session backup or verification failed (${code}); original file untouched. Check disk space, permissions, and encoding.`);
  }
  if(code==='TOKEN_METER_UNAVAILABLE'||causeRows.some(row=>row.causeCode==='TOKEN_METER_UNAVAILABLE')) {
    return pickLocale(locale,
      `宿主暂时无法测量会话 token 数（${code}），请等待会话加载完成后重试。`,
      `Host token meter is temporarily unavailable (${code}). Wait for the session to finish loading and retry.`);
  }
  if(code==='BILI_MIGRATION_PENDING_CONFLICT') {
    return pickLocale(locale,
      '现有压缩断点未覆盖待迁移的旧工具记录。请先用 /compact 完成原任务，再执行 /compact migrate。',
      'Pending checkpoint does not cover legacy tool records (BILI_MIGRATION_PENDING_CONFLICT). Finish /compact first, then run /compact migrate.');
  }
  if(code==='RESUME_NO_PROGRESS') {
    return pickLocale(locale,
      '续压未推进已保存的范围，断点仍保留。请检查会话状态后再试。',
      'Resume made no progress (RESUME_NO_PROGRESS). Check the session before retrying; the checkpoint is retained.');
  }
  if(code==='BILI_MIGRATION_FAILED') {
    return pickLocale(locale,
      'billion-context 兼容迁移未完成（BILI_MIGRATION_FAILED）。已创建的备份仍保留，可用 /compact backups 查看。',
      'billion-context migration failed (BILI_MIGRATION_FAILED). Your backup is preserved; run /compact backups to view it.');
  }
  if(code==='TOOL_PAIRING_BROKEN'||code==='TOOL_PAIRING_IMBALANCED'||(code==='UNKNOWN'&&typeof error?.message==='string'&&/tool-pairing balance/i.test(error.message))) {
    return pickLocale(locale,
      '检测到工具调用与结果配对失衡（TOOL_PAIRING_BROKEN），已停止压缩并保留原上下文。可先尝试 /compact migrate。',
      'Tool-call/tool-result pairing is broken (TOOL_PAIRING_BROKEN). Original context retained; try /compact migrate first.');
  }
  if(code==='UNSUPPORTED_REASONING_EFFORT'||codes.includes('UNSUPPORTED_REASONING_EFFORT')) {
    return pickLocale(locale,
      '摘要模型不支持当前推理强度参数（UNSUPPORTED_REASONING_EFFORT）。请在「设置 → 上下文压缩（Weave）→ 摘要执行与保留保护」设为 none 或模型支持的档位后重试。',
      'Summary model rejected reasoning effort (UNSUPPORTED_REASONING_EFFORT). Open Settings → Context Compaction (Weave) → Summary execution & retention and set it to none or a supported level.');
  }
  if(code==='CONSTRAINT_POLARITY_LOST'||codes.includes('CONSTRAINT_POLARITY_LOST')){
    const meta=extractConstraintMeta(error);
    const rawDetails=[meta.seq!==null?`seq=${meta.seq}`:null,meta.source?`source=${meta.source}`:null].filter(Boolean).join(', ');
    const clampMeta = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
    const whereZh=rawDetails?`（${clampMeta(rawDetails, 50)}）`:'';
    const whereEn=rawDetails?` (${clampMeta(rawDetails, 46)})`:'';
    return pickLocale(locale,
      `摘要疑似改变极性（CONSTRAINT_POLARITY_LOST${whereZh}），仅提醒不阻断，已附原话。查看 audit-reject。`,
      `Polarity shift (CONSTRAINT_POLARITY_LOST${whereEn}); warning only, quote attached. See audit-reject.`);
  }
  const prov=extractProvenanceMeta(error);
  if(prov){
    return pickLocale(locale,
      `摘要涉及授权或来源怀疑（${code}，${prov.kind}），仅提醒不阻断。敏感或外部操作前请向用户二次确认，或查看 audit-reject。`,
      `Authorization warning (${code}, ${prov.kind}); non-blocking. Confirm sensitive/external actions with user; see audit-reject.`);
  }
  if(code==='BILI_COEXISTENCE_CONFLICT'||codes.includes('BILI_COEXISTENCE_CONFLICT')) {
    return pickLocale(locale,
      '检测到 billion-context 插件仍在激活或与 Weave 并存（BILI_COEXISTENCE_CONFLICT）。请停用或卸载 billion-context、还原供应商 baseUrl 并彻底重启 DSH。',
      'billion-context is active alongside Weave (BILI_COEXISTENCE_CONFLICT). Disable/uninstall billion-context, restore direct baseUrl, and restart DSH.');
  }
  if(code==='BILI_PROXY_CONFLICT'||codes.includes('BILI_PROXY_CONFLICT')) {
    return pickLocale(locale,
      '请求被本地 billion-context 代理拦截（BILI_PROXY_CONFLICT）。请还原供应商 baseUrl 为直连地址，停用 billion-context 并彻底重启 DSH。',
      'Request rejected by local billion-context proxy (BILI_PROXY_CONFLICT). Restore direct baseUrl, disable billion-context, and restart DSH.');
  }
  if(code==='SUMMARY_FOREIGN_BILI_FORMAT'||codes.includes('SUMMARY_FOREIGN_BILI_FORMAT')) {
    return pickLocale(locale,
      '摘要返回了旧版 billion-context 折叠格式（SUMMARY_FOREIGN_BILI_FORMAT）。请还原直连 baseUrl 并彻底重启 DSH 后重试。',
      'Summary returned legacy billion-context format (SUMMARY_FOREIGN_BILI_FORMAT). Restore direct baseUrl and restart DSH, then retry.');
  }
  if(code==='CONSTRAINT_LOST'){
    const meta=extractConstraintMeta(error);
    const rawDetails=[meta.reason&&meta.reason!=='coverage'?`reason=${meta.reason}`:null,meta.seq!==null?`seq=${meta.seq}`:null,meta.source?`source=${meta.source}`:null].filter(Boolean).join(', ');
    const clampMeta = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
    const whereZh=rawDetails?`（${clampMeta(rawDetails, 62)}）`:'';
    const whereEn=rawDetails?` (${clampMeta(rawDetails, 58)})`:'';
    return pickLocale(locale,
      `摘要疑似遗漏或改写要求（CONSTRAINT_LOST${whereZh}），仅提醒不阻断，已附原话。查看 audit-reject。`,
      `Requirement gap (CONSTRAINT_LOST${whereEn}); warning only, quote attached. See audit-reject.`);
  }
  if(code==='NOTHING_TO_COMPACT'||codes.includes('NOTHING_TO_COMPACT')) {
    return pickLocale(locale,
      '当前上下文已落在尾部保留区及必保要求内，无可继续缩减范围（NOTHING_TO_COMPACT）。可尝试 /compact --all 或调低保留比例。',
      'Nothing compactable beyond the retained tail and required rules (NOTHING_TO_COMPACT). Try /compact --all or lower retainRatio.');
  }
  if (code === 'CONTINUATION_REQUIREMENTS_TOO_LARGE' || codes.includes('CONTINUATION_REQUIREMENTS_TOO_LARGE')) {
    return pickLocale(locale,
      '常驻要求超出续传单页预算（CONTINUATION_REQUIREMENTS_TOO_LARGE），未删减原约束。请调大 windowFallback / windowProviderMap 或 continuationMaxBytes（最高 262144），或精简约束。',
      'Pinned requirements exceed the single-page continuation budget (CONTINUATION_REQUIREMENTS_TOO_LARGE). No constraints were dropped. Raise windowFallback/windowProviderMap or continuationMaxBytes (up to 262144), or shorten constraints.');
  }
  const contTooLargeRow=allCauses.find(x=>x.code==='CONTINUATION_TOO_LARGE'&&x.throwSite);
  if(contTooLargeRow?.throwSite==='budget-arith-exhausted'){
    const topCapRow=allCauses.find(x=>x.partialCommit===true||Number.isSafeInteger(x.committedChunks))??contTooLargeRow;
    const nums=[
      Number.isSafeInteger(contTooLargeRow.retainedTokens)?`retainedTokens=${contTooLargeRow.retainedTokens}`:null,
      Number.isSafeInteger(contTooLargeRow.reductionTarget)?`reductionTarget=${contTooLargeRow.reductionTarget}`:null,
      Number.isSafeInteger(contTooLargeRow.available)?`available=${contTooLargeRow.available}`:null,
      Number.isSafeInteger(contTooLargeRow.thresholdTokens)?`thresholdTokens=${contTooLargeRow.thresholdTokens}`:null,
      Number.isSafeInteger(contTooLargeRow.archivedTokens)?`archivedTokens=${contTooLargeRow.archivedTokens}`:null,
    ].filter(Boolean).join(', ');
    const numMeta=nums?`CONTINUATION_TOO_LARGE, throwSite=budget-arith-exhausted, ${nums}`:'CONTINUATION_TOO_LARGE, throwSite=budget-arith-exhausted';
    const commitZh=Number.isSafeInteger(topCapRow?.committedChunks)&&topCapRow.committedChunks>0
      ?`前 ${topCapRow.committedChunks} 块已提交，无需更换摘要模型。`
      :(topCapRow?.partialCommit?'部分已压缩块已提交，无需更换摘要模型。':'无需更换摘要模型。');
    const commitEn=Number.isSafeInteger(topCapRow?.committedChunks)&&topCapRow.committedChunks>0
      ?`First ${topCapRow.committedChunks} chunk(s) committed; no need to change summary model. `
      :(topCapRow?.partialCommit?'Earlier chunks committed; no need to change summary model. ':'No need to change summary model. ');
    return pickLocale(locale,
      `可用预算不足，未发起本块摘要请求（${numMeta}）。${commitZh}${buildRetentionAdvice(contTooLargeRow, 'zh')}`,
      `Insufficient arithmetic budget before summarizing (${numMeta}). ${commitEn}${buildRetentionAdvice(contTooLargeRow, 'en')}`);
  }
  if(contTooLargeRow?.throwSite==='continuation-preflight-budget'){
    return pickLocale(locale,
      '预检超出续传单页预算，未发起摘要请求（CONTINUATION_TOO_LARGE，throwSite=continuation-preflight-budget）。请提高 continuationMaxBytes（最高 262144）或调小 retainRatio。',
      'Preflight exceeded continuation page budget (CONTINUATION_TOO_LARGE, throwSite=continuation-preflight-budget). Raise continuationMaxBytes (up to 262144) or lower retainRatio.');
  }
  if(/CONSTRAINT|COVERAGE|AUDIT|RETIRED_MEMORY/.test(code)) {
    return pickLocale(locale,
      `摘要校验未通过（${code}），请查看 audit-reject。`,
      `Summary check failed (${code}). Inspect audit-reject.`);
  }
  if (code === 'MAX_TOKENS' || codes.includes('MAX_TOKENS')) {
    const maxRow = allCauses.find((x) => x.code === 'MAX_TOKENS') ?? {};
    const stats = [
      Number.isSafeInteger(maxRow.attemptedMaxTokens) ? `maxTokens=${maxRow.attemptedMaxTokens}` : null,
      Number.isSafeInteger(maxRow.textChars) ? `textChars=${maxRow.textChars}` : null,
      Number.isSafeInteger(maxRow.reasoningChars) ? `reasoningChars=${maxRow.reasoningChars}` : null,
      Number.isSafeInteger(maxRow.reasoningTokens) ? `reasoningTokens=${maxRow.reasoningTokens}` : null,
    ].filter(Boolean).join(', ');
    return pickLocale(locale,
      `摘要生成达到输出上限被截断（MAX_TOKENS${stats ? `，${stats}` : ''}）。请调高 maxTokens 或降低 summaryReasoningEffort（low / none）后重试。`,
      `Summary truncated at output limit (MAX_TOKENS${stats ? `, ${stats}` : ''}). Raise maxTokens or lower summaryReasoningEffort (low/none) and retry.`);
  }
  if(/STRUCTURE|EMPTY_SUMMARY|SUMMARY_INVALID|NOT_SMALLER|TOO_LARGE/.test(code)) {
    return pickLocale(locale,
      `摘要格式、长度或压缩效果未通过检查（${code}），未提交不合格摘要。请重试或更换摘要模型。`,
      `Summary failed format, length, or size-reduction check (${code}); not committed. Retry or switch summary model.`);
  }
  if (code === 'UNSUPPORTED_CONTENT' || codes.includes('UNSUPPORTED_CONTENT')) {
    const unsupportedRow =
      allCauses.find((x) => x.code === 'UNSUPPORTED_CONTENT' && x.safeDetail) ??
      allCauses.find((x) => x.code === 'UNSUPPORTED_CONTENT') ??
      null;
    const failureMsgs = Array.isArray(error?.failures)
      ? error.failures.map((f) => String(f?.message ?? '')).filter(Boolean)
      : [];
    const isOutputImage =
      allCauses.some((x) => /cannot contain image output/i.test(String(x?.safeDetail ?? ''))) ||
      failureMsgs.some((m) => /cannot contain image output/i.test(m)) ||
      /cannot contain image output/i.test(String(error?.message ?? ''));
    if (isOutputImage) {
      return pickLocale(locale,
        '摘要模型输出了不支持的图片内容块（UNSUPPORTED_CONTENT: cannot contain image output），已拦截提交。请更换遵循纯文本指令的摘要模型。',
        'Summary model emitted unsupported image output (UNSUPPORTED_CONTENT: cannot contain image output); not committed. Switch to a text-only summary model.');
    }
    const detail = unsupportedRow?.safeDetail ?? '';
    return pickLocale(locale,
      `摘要请求携带的内容不被当前模型支持（UNSUPPORTED_CONTENT${detail ? `：${detail}` : ''}），原上下文仍保留。请检查模型是否支持输入模态或重试。`,
      `Summary request content is unsupported by the model (UNSUPPORTED_CONTENT${detail ? `: ${detail}` : ''}); original context retained. Check model modality support and retry.`);
  }
  if(codes.some(c=>/^(?:STATE_LOCKED|CONTINUATION_PROGRESS_LOCKED)$/.test(c))){
    const storageRow=allCauses.find(x=>x.storageTarget||x.syscall);
    const locZh=storageRow?.storageTarget?`（目标=${storageRow.storageTarget}）`:'';
    const locEn=storageRow?.storageTarget?` (target=${storageRow.storageTarget})`:'';
    return pickLocale(locale,
      `未能获取独占写入锁（${code}${locZh}）：另一进程或窗口仍在执行任务，请稍后重试。`,
      `Could not acquire exclusive write lock (${code}${locEn}); another task is active. Retry shortly.`);
  }
  if (code === 'ARCHIVE_FAILED' || codes.includes('ARCHIVE_FAILED')) {
    const archiveRow = allCauses.find((x) => x.code === 'ARCHIVE_FAILED') ?? {};
    const causeDetailRow =
      allCauses.find(
        (x) =>
          x.code !== 'ARCHIVE_FAILED' &&
          (x.archiveFailureStage || x.archiveOversize || x.safeDetail || x.syscall),
      ) ?? null;
    const stage = archiveRow.archiveFailureStage ?? causeDetailRow?.archiveFailureStage ?? null;
    const oversize = archiveRow.archiveOversize === true || causeDetailRow?.archiveOversize === true || codes.includes('ARCHIVE_OVERSIZE');
    const detail = causeDetailRow?.safeDetail ?? archiveRow.safeDetail ?? null;
    if (oversize || stage === 'oversize') {
      const est = Number.isSafeInteger(archiveRow.estimatedBytes)
        ? archiveRow.estimatedBytes
        : (Number.isSafeInteger(causeDetailRow?.estimatedBytes) ? causeDetailRow.estimatedBytes : null);
      const maxB = Number.isSafeInteger(archiveRow.maxBytes)
        ? archiveRow.maxBytes
        : (Number.isSafeInteger(causeDetailRow?.maxBytes) ? causeDetailRow.maxBytes : null);
      const sizeText = est !== null && maxB !== null ? `${est} > ${maxB} bytes` : (detail ?? '');
      return pickLocale(locale,
        `单跨度序列化体积超出本地归档上限（ARCHIVE_FAILED${sizeText ? `，${sizeText}` : ''}），已保留原上下文。建议缩小单批跨度后重试。`,
        `Span exceeds local archive size limit (ARCHIVE_FAILED${sizeText ? `, ${sizeText}` : ''}); original context retained. Shrink the span and retry.`);
    }
    if (stage === 'attachments') {
      const zhDetail = detail && !/[A-Za-z]{4,}/.test(detail) ? detail : '';
      return pickLocale(locale,
        `归档媒体或附件保存/校验失败（ARCHIVE_FAILED${zhDetail ? `：${zhDetail}` : ''}），已保留原上下文。请检查附件服务或目录权限。`,
        `Archive attachment save/verify failed (ARCHIVE_FAILED${detail ? `: ${detail}` : ''}); original context retained. Check attachment service and permissions.`);
    }
    const subCode = causeDetailRow?.code && causeDetailRow.code !== 'UNKNOWN' ? causeDetailRow.code : null;
    const zhMetaParts = [subCode, causeDetailRow?.syscall ? `syscall=${causeDetailRow.syscall}` : null].filter(Boolean);
    const metaParts = [subCode, causeDetailRow?.syscall ? `syscall=${causeDetailRow.syscall}` : null, detail].filter(Boolean);
    return pickLocale(locale,
      `本地归档写入或校验失败（ARCHIVE_FAILED${zhMetaParts.length ? `：${zhMetaParts.join('，')}` : ''}），已保留原上下文。请检查磁盘空间与目录权限。`,
      `Local archive write/verify failed (ARCHIVE_FAILED${metaParts.length ? `: ${metaParts.join(', ')}` : ''}); original context retained. Check disk space and permissions.`);
  }
  if(codes.some(c=>/^(?:EPERM|EACCES|EBUSY)$/.test(c))){
    const storageRow=allCauses.find(x=>x.storageTarget||x.syscall);
    const meta=[storageRow?.syscall?`syscall=${storageRow.syscall}`:null,storageRow?.storageTarget?`target=${storageRow.storageTarget}`:null].filter(Boolean).join(', ');
    const whereZh=meta?`（${code}，${meta}）`:`（${code}）`;
    const whereEn=meta?` (${code}, ${meta})`:` (${code})`;
    return pickLocale(locale,
      `文件被短暂占用或无权限（EPERM/EACCES/EBUSY）${whereZh}，已保留原文件与当前上下文，请稍后重试。`,
      `File busy or access denied (EPERM/EACCES/EBUSY)${whereEn}; original files and context intact. Retry shortly.`);
  }
  if(codes.some(c=>/CONTINUATION_(PROGRESS|PERSIST)|ARCHIVE|STATE_(?:UNAVAILABLE|INVALID)|ENOSPC|EIO/.test(c))) {
    return pickLocale(locale,
      `压缩进度或历史记录无法可靠读取或保存（${code}）。已停止自动重试，请检查存储状态。`,
      `Compaction progress or state could not be read/saved (${code}). Auto retries stopped; check storage.`);
  }
  if (serviceFailure) return serviceFailure;
  if(code==='EMPTY_RESPONSE') {
    return pickLocale(locale,
      '摘要服务返回空响应（EMPTY_RESPONSE），本次压缩未完成。请稍后重试或检查摘要模型。',
      'Summary service returned an empty response (EMPTY_RESPONSE). Retry later or check the summary model.');
  }
  if(codes.some(c=>/^(?:TRANSPORT|ECONNRESET|EPIPE|UND_ERR_SOCKET|STREAM_INTERRUPTED|STREAM_ERROR|STREAM_CLOSED)$/.test(c))) {
    return pickLocale(locale,
      `摘要服务连接或响应流中断（${code}），本次压缩未完成。请查看诊断中的尝试次数和用量。`,
      `Summary connection or stream interrupted (${code}). Check attempts and usage in diagnostics.`);
  }
  if(code==='CORDIS_CONTEXT_ERROR'||codes.includes('CORDIS_CONTEXT_ERROR')){
    const c=allCauses.find(x=>x.code==='CORDIS_CONTEXT_ERROR');
    const sub=c?.subReason??'';
    const frameZh=c?.pluginFrame?`；位置=${c.pluginFrame}`:'';
    const frameEn=c?.pluginFrame?`, location=${c.pluginFrame}`:'';
    if(sub.startsWith('cordis_missing_inject:')){
      const prop=sub.slice('cordis_missing_inject:'.length);
      return pickLocale(locale,
        `插件运行期上下文访问受限（CORDIS_CONTEXT_ERROR，读取未声明注入的属性 "${prop}"${frameZh}），已保留原上下文。`,
        `Cordis context access blocked (CORDIS_CONTEXT_ERROR, undeclared inject "${prop}"${frameEn}); original context retained.`);
    }
    if(sub.startsWith('cordis_missing_provide:')){
      const prop=sub.slice('cordis_missing_provide:'.length);
      return pickLocale(locale,
        `插件运行期上下文写入受限（CORDIS_CONTEXT_ERROR，写入未声明提供的属性 "${prop}"${frameZh}），已保留原上下文。`,
        `Cordis context write blocked (CORDIS_CONTEXT_ERROR, undeclared provide "${prop}"${frameEn}); original context retained.`);
    }
    if(sub.startsWith('cordis_inactive_service:')||sub==='cordis_inactive_effect'){
      return pickLocale(locale,
        `插件运行期上下文处于非激活状态（CORDIS_CONTEXT_ERROR，${sub}${frameZh}），请重试或重载 DSH。`,
        `Cordis context inactive (CORDIS_CONTEXT_ERROR, ${sub}${frameEn}); retry or reload DSH.`);
    }
    return pickLocale(locale,
      `插件运行期上下文异常（CORDIS_CONTEXT_ERROR${frameZh}），已保留原上下文。`,
      `Cordis context error (CORDIS_CONTEXT_ERROR${frameEn}); original context retained.`);
  }
  if (code === 'UNKNOWN') {
    const u = allCauses.find((x) => x.code === 'UNKNOWN' && (x.pluginFrame || x.safeDetail)) ?? allCauses[0];
    const enClues = [u?.pluginFrame ? `location=${u.pluginFrame}` : null, u?.safeDetail ? `detail=${u.safeDetail}` : null].filter(Boolean).join(', ');
    const clues = [u?.pluginFrame ? `位置=${u.pluginFrame}` : null, u?.safeDetail ? `特征=${u.safeDetail}` : null].filter(Boolean).join('，');
    if (enClues || clues) {
      return pickLocale(locale,
        `压缩未完成（UNKNOWN，${clues}）。请根据诊断记录检查摘要服务或当前会话状态。`,
        `Compaction did not complete (UNKNOWN, ${enClues}). Check diagnostic logs or session state.`);
    }
  }
  return pickLocale(locale,
    `压缩未完成（${code}）。请根据诊断记录检查摘要服务或当前会话状态。`,
    `Compaction did not complete (${code}). Check diagnostic logs or session state.`);
}
const SAFE_LOG_PHASE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_DIAG_ID_RE = /^[A-Za-z0-9_.-]{1,120}$/;

function extractHttpStatus(error) {
  const seen = new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    const status = e.status ?? e.statusCode ?? e.httpStatus ?? e.response?.status;
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) {
        const subStatus = sub?.status ?? sub?.statusCode ?? sub?.httpStatus ?? sub?.response?.status;
        if (Number.isInteger(subStatus) && subStatus >= 100 && subStatus <= 599) return subStatus;
      }
    }
  }
  return null;
}

function resolveLogRoute(reportContext, error) {
  const ctxSummary = route(reportContext?.summary);
  const ctxConv = route(reportContext?.conversation);
  let provider = ctxSummary.provider ?? ctxConv.provider ?? safeRoute(error?.provider);
  let model = ctxSummary.model ?? ctxConv.model ?? safeRoute(error?.model);
  if ((!provider || !model) && typeof error?.target === 'string') {
    const slash = error.target.indexOf('/');
    if (slash > 0 && slash < error.target.length - 1) {
      provider ??= safeRoute(error.target.slice(0, slash));
      model ??= safeRoute(error.target.slice(slash + 1));
    }
  }
  return { provider: provider ?? null, model: model ?? null };
}

function sanitizeLogSummaryText(text, maxChars = 160) {
  let out = String(text ?? '');
  out = out.replace(/；触发摘要句：「[^」]*」/g, '；触发摘要句：[redacted]');
  out = out.replace(
    /^本次压缩已被插件钩子（weave\/pre-compact）取消：[\s\S]*$/,
    '本次压缩已被插件钩子（weave/pre-compact）取消。',
  );
  out = redactCredentials(out, {
    pemReplacement: '[redacted-private-key]',
    tokenReplacement: '[redacted]',
    bearerReplacement: 'Bearer [redacted]',
  });
  out = out.replace(
    /\b(?:set-)?cookie\s*[:=]\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_.-]+=[^\s;]*(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s;]*)*|\S+)/gi,
    '[redacted]',
  );
  out = out.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!out) return '压缩未完成。';
  return out.length > maxChars ? `${out.slice(0, maxChars - 1).trimEnd()}…` : out;
}

/**
 * Format a single-line, strictly redacted structured warning log for failure handlers.
 * Never includes raw conversation prose, prompts, responses, API keys, or cookies.
 */
export function formatFailureWarnLog({
  operation = 'compaction',
  session = null,
  error = null,
  reportContext = null,
  phase = null,
  diagnosticId = null,
  summaryMaxChars = 160,
} = {}) {
  const safeOp = typeof operation === 'string' && SAFE_LOG_PHASE_RE.test(operation) ? operation : 'compaction';
  const chain = error ? causes(error) : [];
  const primary = chain[0] ?? null;
  const rawCode = primary?.code ?? 'UNKNOWN';
  const effectiveCode =
    rawCode !== 'UNKNOWN'
      ? rawCode
      : (chain.find((c) => c.code && c.code !== 'UNKNOWN')?.code ?? 'UNKNOWN');
  const rawCauseCode = safeCode(error?.causeCode);
  const status = chain.find((c) => Number.isInteger(c.httpStatus))?.httpStatus ?? extractHttpStatus(error);
  const routeInfo = resolveLogRoute(reportContext, error);
  const throwSite =
    safeThrowSite(error?.throwSite) ??
    chain.find((c) => c.throwSite)?.throwSite ??
    chain.find((c) => c.pluginFrame)?.pluginFrame ??
    null;
  const safePhase =
    typeof phase === 'string' && SAFE_LOG_PHASE_RE.test(phase)
      ? phase
      : (['summary', 'commit', 'persistence'].includes(error?.compactionStage)
          ? error.compactionStage
          : 'preflight-or-summary');
  const receipt = diagnosticFor(error);
  const rawDiagId = receipt?.id ?? diagnosticId ?? null;
  const safeDiagId =
    typeof rawDiagId === 'string' && SAFE_DIAG_ID_RE.test(rawDiagId.trim()) ? rawDiagId.trim() : null;
  const sessionHash = typeof session?.id === 'string' && session.id ? hashId(session.id).slice(0, 12) : null;

  let rawSummary;
  if (effectiveCode === 'UNKNOWN') {
    rawSummary = throwSite
      ? `压缩未完成（UNKNOWN，位置=${throwSite}）。`
      : '压缩未完成（UNKNOWN）。';
  } else {
    try {
      rawSummary = failureExplanation(error, null, null, { locale: 'zh' });
    } catch {
      rawSummary = `压缩未完成（${effectiveCode}）。`;
    }
  }
  const summary = sanitizeLogSummaryText(rawSummary, summaryMaxChars);

  const fields = [
    `code=${effectiveCode}`,
    ...(rawCauseCode !== 'UNKNOWN' && rawCauseCode !== effectiveCode ? [`causeCode=${rawCauseCode}`] : []),
    ...(Number.isInteger(status) ? [`status=${status}`] : []),
    ...(routeInfo.provider ? [`provider=${routeInfo.provider}`] : []),
    ...(routeInfo.model ? [`model=${routeInfo.model}`] : []),
    ...(throwSite ? [`throwSite=${throwSite}`] : []),
    `phase=${safePhase}`,
    ...(safeDiagId ? [`diagnosticId=${safeDiagId}`] : []),
    ...(sessionHash ? [`sessionHash=${sessionHash}`] : []),
  ];
  return `${safeOp} failed [${fields.join(' ')}]: ${summary}`;
}

export function diagnosticText(errorOrReceipt, options = {}) {
  const r=errorOrReceipt?.id && errorOrReceipt?.status ? errorOrReceipt : diagnosticFor(errorOrReceipt);
  if(!r)return '';
  const locale = resolveMessageLocale({ locale: options?.locale });
  const en = (() => {
    const count=r.attempts>0?`${r.attempts} summary attempt(s) recorded. `:'';
    const audit=r.auditWriteFailures>0?`${r.auditWriteFailures} detailed audit record(s) failed to save. `:'';
    const logText=r.status==='saved'?`Diagnostic log: ${r.path}. `:`Diagnostic log write failed (${r.writeError}); keep this notice (code: ${r.code}, stage: ${r.stage}). `;
    return `${count}Diagnostic ID: ${r.id}. ${logText}${audit}Sharing logs is optional; review and redact private paths, model IDs, or conversation text before sharing.`;
  })();
  const zh = (() => {
    const count=r.attempts>0?`本次记录 ${r.attempts} 次摘要请求尝试。`:'';
    const audit=r.auditWriteFailures>0?`另有 ${r.auditWriteFailures} 份详细审计记录保存失败。`:'';
    return `${count}诊断编号：${r.id}。${r.status==='saved'?`诊断日志：${r.path}。`:`诊断日志保存失败（${r.writeError}），请保留本条提示；错误码：${r.code}，阶段：${r.stage}。`}${audit}提交日志是可选的，相关日志通常能更快定位问题；日志或关联审计材料可能含私人路径、模型标识及对话内容，分享前请检查并脱敏。AI 脱敏也可能遗漏隐私。`;
  })();
  return selectLocalizedText(locale, zh, en);
}

function extractSkippedMissingFilesCount(error) {
  const seen = new Set();
  for (let cur = error, depth = 0; cur && typeof cur === 'object' && depth < 6 && !seen.has(cur); cur = cur.cause, depth += 1) {
    seen.add(cur);
    if (Number.isSafeInteger(cur.skippedMissingFilesCount) && cur.skippedMissingFilesCount > 0) {
      return cur.skippedMissingFilesCount;
    }
    if (Array.isArray(cur.missingFileAttachments) && cur.missingFileAttachments.length > 0) {
      return cur.missingFileAttachments.length;
    }
  }
  return 0;
}

export class FailureDiagnostics {
  constructor(storageRoot,{timeoutMs=2000,onFailureReceipt=null}={}){this.root=join(storageRoot,'diagnostics');this.commands=new WeakMap();this.commandTelemetry=new WeakMap();this.timeoutMs=timeoutMs;this.onFailureReceipt=typeof onFailureReceipt==='function'?onFailureReceipt:null;}
  forCommand(session,id){return session && id ? this.commands.get(session)?.get(id)??null : null;}
  telemetryForCommand(session,id){return session && id ? this.commandTelemetry.get(session)?.get(id)??null : null;}
  remember(session,id,receipt){
    if(!session||typeof session!=='object'||typeof id!=='string'||!id)return;
    let map=this.commands.get(session);if(!map)this.commands.set(session,map=new Map());
    map.set(id,receipt);while(map.size>16)map.delete(map.keys().next().value);
  }
  rememberTelemetry(session,id,rawTelemetry){
    if(!session||typeof session!=='object'||typeof id!=='string'||!id)return;
    const clean=sanitizeCompactionTelemetry(rawTelemetry);
    if(!clean)return;
    let map=this.commandTelemetry.get(session);if(!map)this.commandTelemetry.set(session,map=new Map());
    map.set(id,clean);while(map.size>16)map.delete(map.keys().next().value);
  }
  async run(session,context,operation){
    const parent=scopes.getStore();
    if(!context?.detached&&parent?.owner===this&&parent.session===session)return operation();
    const scope={owner:this,session,id:randomUUID(),context,startedAt:new Date().toISOString(),attempts:[],totalAttempts:0,omittedAttempts:0,hadFailure:false,auditReports:[],pendingAudits:[],windowLookupFailure:null};
    if(context.commandId){this.commands.get(session)?.delete(context.commandId);this.commandTelemetry.get(session)?.delete(context.commandId);}
    return scopes.run(scope,async()=>{
      try {
        const result=await operation();
        if(!scope.terminal&&(scope.hadFailure||scope.attempts.some(x=>x.outcome==='failed')||scope.auditFallback?.used)) {
          await this.write(scope,null,result?.deferred === true ? 'deferred' : 'recovered');
        }
        return result;
      }catch(error){
        if(context.commandId){
          const skippedMissingFilesCount=extractSkippedMissingFilesCount(error);
          if(skippedMissingFilesCount>0)this.rememberTelemetry(session,context.commandId,{skippedMissingFilesCount});
        }
        if(context.signal?.aborted||context.isCancelled?.()||error?.userCancelled===true||['ABORTED','cancelled'].includes(error?.code)||error?.name==='AbortError')throw error;
        const receipt=await this.capture(session,error,context);
        this.remember(session,context.commandId,receipt);
        throw error;
      }
    });
  }
  async capture(session,error,context={}){
    const existing=diagnosticFor(error);
    if(existing){
      try{this.onFailureReceipt?.(session,existing,error);}catch{}
      return existing;
    }
    const active=scopes.getStore();
    const reuseActive=active?.owner===this&&active.session===session&&(!context?.detached||active.context===context);
    const scope=reuseActive?active:{owner:this,session,id:randomUUID(),context,startedAt:new Date().toISOString(),attempts:[],totalAttempts:0,omittedAttempts:0,hadFailure:false,auditReports:[],pendingAudits:[],windowLookupFailure:null};
    scope.terminal=true;
    const receipt=await this.write(scope,error,'failed');
    if(error&&typeof error==='object')receipts.set(error,receipt);
    this.remember(session,context.commandId??scope.context.commandId,receipt);
    try{this.onFailureReceipt?.(session,receipt,error);}catch{}
    return receipt;
  }
  async write(scope,error,outcome){
    let timer;
    const rawFallbackCode = safeCode(error?.failureCode??error?.code);
    const fallbackCode = rawFallbackCode==='UNKNOWN' ? (classifyRuntimeError(error)?.code ?? 'UNKNOWN') : rawFallbackCode;
    const wlf = scope.windowLookupFailure ?? extractWindowLookupFailure(error) ?? sanitizeWindowLookupFailure(scope.context?.reportContext?.windowLookupFailure);
    const skippedMissingFilesCount = extractSkippedMissingFilesCount(error);
    const fallback={id:scope.id,status:'failed',writeError:'DIAGNOSTIC_TIMEOUT',code:fallbackCode,
      stage:error?.compactionStage==='commit'?'commit':'preflight-or-summary',attempts:scope.totalAttempts,auditWriteFailures:scope.auditReports.filter(x=>!x.saved).length,
      ...(skippedMissingFilesCount>0?{skippedMissingFilesCount}:{}),
      explanation:error?failureExplanation(error, wlf, scope.attempts):outcome==='deferred'?'本次自动压缩已延期。':'摘要重试后完成。'};
    try{return await Promise.race([this._write(scope,error,outcome),new Promise(resolve=>{timer=setTimeout(()=>resolve(fallback),this.timeoutMs);})]);}
    catch{return {...fallback,writeError:'DIAGNOSTIC_ERROR'};}
    finally{clearTimeout(timer);}
  }
  async _write(scope,error,outcome){
    // All audit tasks settle before we claim their files are available. They
    // already catch disk errors; diagnostics never change the compaction verdict.
    await Promise.allSettled(scope.pendingAudits);
    const chain=causes(error),stage=['summary','commit','persistence'].includes(error?.compactionStage)?error.compactionStage:'preflight-or-summary';
    const topFailureKind = error ? classifyFailureKind(chain, { requestStarted: scope.attempts.some((a) => a?.requestStarted) }) : null;
    const wlf = scope.windowLookupFailure ?? extractWindowLookupFailure(error) ?? sanitizeWindowLookupFailure(scope.context?.reportContext?.windowLookupFailure);
    // compactionIds can include extra folds of the same committed source chunks.
    const committedIds = Array.isArray(error?.compactionIds) ? error.compactionIds.length : null;
    const committedChunks = chain[0]?.committedChunks ?? committedIds;
    const partialCommit = error?.partialCommit === true || committedIds > 0;
    const retryable = typeof error?.retryable === 'boolean'
      ? error.retryable
      : (partialCommit ? error?.causeCode !== 'RECOVERY_REQUIRED' && chain[0]?.code !== 'RECOVERY_REQUIRED' : undefined);
    const payload={kind:'compaction-weave/failure-diagnostic',version:2,pluginVersion:PLUGIN_VERSION,id:scope.id,outcome,
      startedAt:scope.startedAt,endedAt:new Date().toISOString(),sessionHash:hashId(scope.session?.id),commandHash:hashId(scope.context.commandId),trigger:safeCode(scope.context.trigger),stage,
      ...(topFailureKind?{failureKind:topFailureKind}:{}),
      context:safeContext(scope.context.reportContext, wlf),measurements:scope.measurements??null,
      errors:chain,attempts:scope.attempts,totalAttempts:scope.totalAttempts,omittedAttempts:scope.omittedAttempts,auditReports:scope.auditReports,
      auditFallback:scope.auditFallback??null,
      retryLimit:error?.summaryAttemptLimit??null,committedChunks,
      ...(partialCommit?{partialCommit:true,retryable:Boolean(retryable)}:{}),
      sharing:{optional:true,mayContainPrivateMetadata:true,relatedAuditMayContainConversationText:true,automaticRedactionGuaranteed:false}};
    const skippedMissingFilesCount = extractSkippedMissingFilesCount(error);
    const receipt={id:scope.id,status:'failed',code:chain[0]?.code??'UNKNOWN',stage,
      ...(topFailureKind?{failureKind:topFailureKind}:{}),
      attempts:scope.totalAttempts,auditWriteFailures:scope.auditReports.filter(x=>!x.saved).length,
      ...(partialCommit?{partialCommit:true,retryable:Boolean(retryable),...(committedChunks!==null?{committedChunks}:{})}:{}),
      ...(skippedMissingFilesCount>0?{skippedMissingFilesCount}:{}),
      explanation:error?failureExplanation(error, wlf, scope.attempts):outcome==='deferred'?'本次自动压缩已延期。':'摘要重试后完成。'};
    const trimPayloadToBudget = () => {
      let json = JSON.stringify(payload, null, 2) + '\n';
      if (Buffer.byteLength(json) <= MAX_BYTES) return json;
      payload.truncatedForSize = true;
      while (payload.attempts.length > 0 && Buffer.byteLength(json) > MAX_BYTES) {
        payload.attempts.shift();
        payload.omittedAttempts += 1;
        json = JSON.stringify(payload, null, 2) + '\n';
      }
      while (payload.auditReports.length > 1 && Buffer.byteLength(json) > MAX_BYTES) {
        payload.auditReports.shift();
        json = JSON.stringify(payload, null, 2) + '\n';
      }
      return json;
    };
    const file=join(this.root,`${Date.now()}-${scope.id}.json`),temporary=file+'.tmp';let handle;
    try{
      const text=trimPayloadToBudget();if(Buffer.byteLength(text)>MAX_BYTES)throw Object.assign(new Error('report limit'),{code:'REPORT_TOO_LARGE'});
      await mkdir(this.root,{recursive:true,mode:0o700});handle=await open(temporary,'wx',0o600);await handle.writeFile(text,'utf8');await handle.sync();await handle.close();handle=null;await rename(temporary,file);
      receipt.status='saved';receipt.path=file;
      // Never delete foreign files; count and prune only our completed reports.
      try{const entries=await readdir(this.root);const files=[];for(const name of entries)if(/^\d+-[0-9a-f-]{36}\.json$/.test(name))files.push({name,time:(await stat(join(this.root,name))).mtimeMs});files.sort((a,b)=>b.time-a.time||b.name.localeCompare(a.name));for(const old of files.slice(MAX_REPORTS))if(old.name!==file.split(/[\\/]/).at(-1))await rm(join(this.root,old.name),{force:true});}catch{}
    }catch(e){receipt.writeError=safeCode(e?.code);try{await handle?.close();await rm(temporary,{force:true});}catch{}}
    return receipt;
  }
}
