// @weave-bundle entry=lib/index.js sourceSha256=2a7e33f1b2fe6e70284a0645055e2c5788607f77599fc2505aa8f60f56a832fb version=0.9.1
// lib/index.js
import { dirname as dirname9, join as join13 } from "node:path";

// lib/transaction.js
import * as fs2 from "node:fs";
import { createHash as createHash5, randomUUID as randomUUID4 } from "node:crypto";
import { dirname as dirname2, join as join4, resolve as resolve3 } from "node:path";

// lib/atomic-replace.js
import { renameSync } from "node:fs";
import { rename } from "node:fs/promises";
var DEFAULT_ASYNC_DELAYS = Object.freeze([10, 20, 40, 80, 160, 320, 500, 600, 800]);
var DEFAULT_SYNC_DELAYS = Object.freeze([10, 20, 40, 80, 160, 250, 350, 400]);
var MAX_SYNC_TOTAL_WAIT_MS = 1500;
var SAFE_STORAGE_TARGET_RE = /^[a-z0-9_-]+(?:\/[A-Za-z0-9._-]{1,64}){1,3}$/;
var retryable = (error, platform) => platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(error?.code);
function sanitizeStorageTarget(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\\/g, "/");
  if (!normalized || normalized.length > 120) return null;
  if (normalized.includes("..") || normalized.includes(":") || normalized.startsWith("/")) return null;
  return SAFE_STORAGE_TARGET_RE.test(normalized) ? normalized : null;
}
function jitteredDelayMs(baseDelayMs, jitterRatio = 0.2, random = Math.random) {
  const base = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? baseDelayMs : 1;
  const ratio2 = Number.isFinite(jitterRatio) ? Math.min(0.5, Math.max(0, jitterRatio)) : 0;
  if (ratio2 <= 0 || typeof random !== "function") return Math.max(1, Math.round(base));
  const rawRand = Number(random());
  const unit = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
  return Math.max(1, Math.round(base * (1 + (unit * 2 - 1) * ratio2)));
}
function attachFailureTelemetry(error, storageTarget, usedDefaultRename) {
  if (!error || typeof error !== "object" || !Object.isExtensible(error)) return error;
  const safeTarget = sanitizeStorageTarget(storageTarget);
  if (safeTarget && !error.storageTarget) error.storageTarget = safeTarget;
  if (usedDefaultRename && !error.syscall) error.syscall = "rename";
  return error;
}
function atomicReplaceSync(source, target, {
  replace = renameSync,
  platform = process.platform,
  wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  delays = DEFAULT_SYNC_DELAYS,
  jitterRatio = 0.2,
  random = Math.random,
  storageTarget = null
} = {}) {
  let waitedMs = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return replace(source, target);
    } catch (error) {
      if (!retryable(error, platform) || attempt >= delays.length) {
        throw attachFailureTelemetry(error, storageTarget, replace === renameSync);
      }
      const remaining = MAX_SYNC_TOTAL_WAIT_MS - waitedMs;
      if (remaining <= 0) {
        throw attachFailureTelemetry(error, storageTarget, replace === renameSync);
      }
      const ms = Math.min(remaining, jitteredDelayMs(delays[attempt], jitterRatio, random));
      waitedMs += ms;
      wait(ms);
    }
  }
}
async function atomicReplace(source, target, {
  replace = rename,
  platform = process.platform,
  wait = (ms) => new Promise((resolve8) => setTimeout(resolve8, ms)),
  delays = DEFAULT_ASYNC_DELAYS,
  jitterRatio = 0.2,
  random = Math.random,
  storageTarget = null
} = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await replace(source, target);
    } catch (error) {
      if (!retryable(error, platform) || attempt >= delays.length) {
        throw attachFailureTelemetry(error, storageTarget, replace === rename);
      }
      await wait(jitteredDelayMs(delays[attempt], jitterRatio, random));
    }
  }
}

// lib/redact.js
var PEM_PRIVATE_KEY_HEADER_RE = /-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-{5}/i;
var BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
var SECRET_PREFIX_RE = /^(?:sk-|(?:sk|rk)_(?:live|test)_|pk-|whsec_|GOCSPX-|gh[pousr]_|github_pat_|glpat-|npm_|pypi-|hf_|xox[baprs]-|AIza|AKIA|ASIA|Bearer(?:\b|_))/i;
var STRICT_SECRET_PREFIX_RE = /(?:^|[_.-])(?:[sS][kK]-|[sSrR][kK]_(?:[lL][iI][vV][eE]|[tT][eE][sS][tT])_|[pP][kK]-|whsec_|GOCSPX-|[gG][hH][pPoOuUsSrR]_|github_pat_|glpat-|npm_|pypi-|hf_|[xX][oO][xX][bBaApPrRsS]-|AIza|AKIA|ASIA)|^[bB][eE][aA][rR][eE][rR](?:\b|_)/;
var PEM_PRIVATE_KEY_TEST_RE = /-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-{5}/i;
var BEARER_TOKEN_TEST_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i;
var AUTH_TOKEN_HEADER_TEST_RE = /\bAuthorization(?:\\{1,3}["\x27]|["\x27])?\s*:\s*(?:\\{1,3}["\x27]|["\x27])?(?:Token|Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{1,}/i;
var SECRET_TOKEN_CI_TEST_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,}|pk-[A-Za-z0-9_-]{8,}|whsec_[A-Za-z0-9_-]{8,}|GOCSPX-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9]{8,}|pypi-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/i;
var SECRET_TOKEN_CS_TEST_RE = /\b(?:AIza[0-9A-Za-z_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/;
var BARE_JWT_TEST_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;
var URL_CREDENTIAL_TEST_RE = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^/\s:@"'`<>]{0,128}:[^/\s"'`<>]{1,256}@[^/\s@"'`<>]+/i;
var SLACK_WEBHOOK_TEST_RE = /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]{5,}\/[A-Za-z0-9_-]{5,}\/[A-Za-z0-9_-]{8,}\b/i;
var EXPLICIT_AWS_SECRET_TEST_RE = /(?:(?:\b|(?<=_))(?:aws_secret|aws_secret_access_key|aws_secret_key|secret_access_key)\b(?:\\{1,3}["']|["'])?\s*[:=]\s*(?:\\{1,3}["']|["'])?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])|\baws_session_token\b(?:\\{1,3}["']|["'])?\s*[:=]\s*(?:\\{1,3}["']|["'])?[A-Za-z0-9/+=_-]{40,1024}(?![A-Za-z0-9/+=_-]))/i;
var BARE_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
var URL_CREDENTIAL_RE = /(\b[a-z][a-z0-9+.-]{1,15}:\/\/[^/\s:@"'`<>]{0,128}:)[^/\s"'`<>]{1,256}(@[^/\s@"'`<>]+)/gi;
var SLACK_WEBHOOK_RE = /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]{5,}\/[A-Za-z0-9_-]{5,}\/[A-Za-z0-9_-]{8,}\b/gi;
var EXPLICIT_CLIENT_SECRET_HEADER_SOURCE = `(?:(?:(?:\\b|(?<=_)|(?<=\\\\[rn]))(?:api_?key|webhook_secret|access_?token|refresh_token|secret_key|private_key|jwt_secret|session_secret|auth_token|app_secret|github_token|password|passwd)|(?:\\b|(?<=\\\\[rn]))(?:client_secret|x-api-key))\\b(?:\\\\{1,3}["']|["'])?\\s*[:=]\\s*|(?:\\b|(?<=\\\\[rn]))token\\b(?:\\\\{1,3}["']|["'])?\\s*(?<![=!<>])=(?![=>])\\s*|(?:\\b|(?<=\\\\[rn]))(?<cookie>(?:set-)?cookie)\\b(?:\\\\{1,3}["']|["'])?\\s*:\\s*)`;
var EXPLICIT_AWS_SECRET_RE = /((?:\b|(?<=_))(?:aws_secret|aws_secret_access_key|aws_secret_key|secret_access_key)\b(?:\\{1,3}["']|["'])?\s*[:=]\s*(?:\\{1,3}["']|["'])?)[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])|(\baws_session_token\b(?:\\{1,3}["']|["'])?\s*[:=]\s*(?:\\{1,3}["']|["'])?)[A-Za-z0-9/+=_-]{40,1024}(?![A-Za-z0-9/+=_-])/gi;
var PEM_BODY_LINE_RE = /^[ \t"'`>|#*]*(?:[A-Za-z0-9+/_-]{12,}=*(?:\.{3}|…)?|[A-Za-z0-9+/]{2,}={1,2}|Proc-Type:.*|DEK-Info:.*|Version:.*|Comment:.*|Charset:.*|Hash:.*|=[A-Za-z0-9+/]{4})(?:\\[rn])*[ \t"'`,;+\\]*$/i;
var PEM_SHORT_BASE64_TAIL_RE = /^[ \t"'`>|#*]*(?:(?=[A-Za-z0-9+/=]*[0-9+/=])|(?=[A-Za-z0-9+/=]*[A-Z][a-z0-9+/]*[A-Z])|(?=[a-z]+[A-Z])|(?=[A-Z]{4,}(?:\\[rn])*[ \t"'`,;+\\]*$)|(?=[A-Za-z0-9+/]{4,}(?:\.{3}|…)))[A-Za-z0-9+/]{1,11}=*(?:\.{3}|…)?(?:\\[rn])*[ \t"'`,;+\\]*$/;
var PEM_TRUNCATED_EOF_TAIL_RE = /^[ \t"'`>|#*]*[A-Za-z0-9+/]{1,11}=*(?:\.{3}|…)?(?:\\[rn])*[ \t"'`,;+\\]*$/;
var BASE64_BLOB_RE = /(?<![A-Za-z0-9+/=])([A-Za-z0-9+/]{40,}={0,2})(?![A-Za-z0-9+/=])/g;
var PATTERN_CACHE = /* @__PURE__ */ new Map();
var REDACTED_MARKER_AT_START_RE = /^\[redacted(?:-[a-z-]+)?\](?=$|[\s"',}\]]|\\{1,2}(?:n|r(?![A-Za-z])))/i;
var BARE_CODE_IDENT_AT_START_RE = /^([A-Za-z_$][A-Za-z0-9_$]*)/;
function scanUnquotedSecretValue(text, valueStart) {
  const tail = text.slice(valueStart);
  const marker = REDACTED_MARKER_AT_START_RE.exec(tail);
  if (marker) {
    return { open: "", close: "", raw: marker[0], end: valueStart + marker[0].length };
  }
  let i = valueStart;
  let bracketDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\r" || ch === "\n" || ch === " " || ch === "	" || ch === '"' || ch === "'" || ch === "," || ch === "}") break;
    if (ch === "\\" && countTrailingBackslashes(text, i) % 2 === 0 && (text[i + 1] === "n" || text[i + 1] === "r" && !/[A-Za-z]/.test(text[i + 2] ?? ""))) break;
    if (ch === "[") {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth === 0) break;
      bracketDepth -= 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  if (i <= valueStart) return null;
  return { open: "", close: "", raw: text.slice(valueStart, i), end: i };
}
function isStructuredLiteralAt(text, valueStart) {
  const opener = text[valueStart];
  if (opener !== "[" && opener !== "{") return false;
  let i = valueStart + 1;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  const next = text[i];
  if (opener === "[") {
    return next === '"' || next === "'" || next === "[" || next === "]" || next === "{" || next === "}";
  }
  return next === '"' || next === "'" || next === "{" || next === "}";
}
var COOKIE_PAIR_VALUE_RE = /^\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}=(?:[^\s;,]|(?=\s*;\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}=))/;
var TS_PRIMITIVE_AT_START_RE = /^(?:string|number|boolean|unknown|any|void|never|object|symbol|bigint)(?:\[\])?(?=$|[\s;,)\]}])/i;
var PROPERTY_CHAIN_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)+$/;
var PROPERTY_CHAIN_AT_START_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)+(?=$|[\s;,)\]}])/;
var CALLEE_AT_START_RE = /^([a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)*)\s*\(/;
var ENV_ROOT_RE = /^(?:process\.env|import\.meta\.env|Deno\.env\.get|os\.environ|os\.getenv)\b/;
var ENV_EXPR_AT_START_RE = /^(?:(?:process\.env|import\.meta\.env|os\.environ)(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*|\[(?:"[^"\r\n]*"|'[^'\r\n]*')\])+)/;
var CODE_LHS_PREFIX_RE = /(?:(?:^|[\s;({,:"'`])(?:export\s+)?(?:const|let|var|return|readonly|public|private|protected|static|final)\s+|[A-Za-z_$][\w$]*\.\s*)$/i;
var VAR_DECL_LHS_PREFIX_RE = /(?:^|[\s;({,:"'`])(?:export\s+)?(?:const|let|var)\s+$/i;
var BARE_IDENT_BOUNDARY_AFTER_RE = /^(?:$|[\s,;)\]}]|\\["']|["'](?=$|[,}\]\s]))/;
function isSimplePropertyChain(raw) {
  if (!PROPERTY_CHAIN_RE.test(raw) || STRICT_SECRET_PREFIX_RE.test(raw)) return false;
  for (const seg of raw.split(".")) {
    if (/\d/.test(seg)) return false;
    if (seg === seg.toLowerCase() || seg === seg.toUpperCase()) continue;
    const transitions = (seg.match(/[a-z][A-Z]/g) ?? []).length;
    if (transitions > 2) return false;
  }
  return true;
}
function statementPrefixBefore(text, index) {
  let start = index;
  while (start > 0) {
    const ch = text[start - 1];
    if (ch === "\r" || ch === "\n" || ch === ";" || ch === "{" || ch === "}") break;
    if (start >= 2 && text[start - 2] === "\\" && (ch === "n" || ch === "r")) break;
    start -= 1;
  }
  return text.slice(start, index);
}
function scanBalancedCallEnd(lineText, openParenOffset) {
  let depth = 0;
  let quote = "";
  for (let i = openParenOffset; i < lineText.length; i += 1) {
    const ch = lineText[i];
    if (quote) {
      if (quote.length === 2) {
        if (ch === "\\") {
          if (lineText[i + 1] === quote[1]) {
            quote = "";
            i += 1;
            continue;
          }
          if (lineText[i + 1] === "\\") {
            i += 1;
            continue;
          }
        }
        continue;
      }
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\" && (lineText[i + 1] === '"' || lineText[i + 1] === "'")) {
      quote = "\\" + lineText[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { openEnd: openParenOffset + 1, closeEnd: i + 1 };
    }
  }
  return null;
}
function isValidCodeBoundaryAfter(lineTail, closeEnd, { isBareColonCall = false } = {}) {
  const after = lineTail.slice(closeEnd);
  if (isBareColonCall) {
    return /^(?:[,}]|[ \t]+(?:[,}]|\/\/))/.test(after);
  }
  if (!after) return true;
  if (after[0] === "!") return after[1] === "=";
  return /^(?:[\s,;)\].\[?&|=/*+\-]|\\["']|["'](?=$|[,}\]\s]))/.test(after);
}
function measureCallExpr(lineTail, { isBareColonCall = false } = {}) {
  const m = CALLEE_AT_START_RE.exec(lineTail);
  if (!m) return null;
  const callee = m[1];
  if (STRICT_SECRET_PREFIX_RE.test(callee)) return null;
  const openIdx = m[0].length - 1;
  const span = scanBalancedCallEnd(lineTail, openIdx);
  if (!span) return null;
  if (!isValidCodeBoundaryAfter(lineTail, span.closeEnd, { isBareColonCall })) return null;
  return span.openEnd;
}
function measureCodeExpressionEnd(text, valueStart, { separator = "", isCookieHeader = false, prefix = "", rawHeader = "" } = {}) {
  if (isCookieHeader || separator !== "=" && separator !== ":") return 0;
  const firstCh = text[valueStart];
  if (!firstCh || firstCh === '"' || firstCh === "'" || firstCh === "`") return 0;
  const lineTail = text.slice(valueStart).split(/\r?\n|\\[rn]/, 1)[0];
  if (!lineTail) return 0;
  if (separator === ":") {
    const tsMatch = TS_PRIMITIVE_AT_START_RE.exec(lineTail);
    if (tsMatch && isValidCodeBoundaryAfter(lineTail, tsMatch[0].length)) return tsMatch[0].length;
  }
  const awaitMatch = /^await\s+/.exec(lineTail);
  if (awaitMatch) {
    const rest = lineTail.slice(awaitMatch[0].length);
    const callOpenEnd = measureCallExpr(rest);
    if (callOpenEnd !== null) return awaitMatch[0].length + callOpenEnd;
    const propMatch = PROPERTY_CHAIN_AT_START_RE.exec(rest);
    if (propMatch && isSimplePropertyChain(propMatch[0]) && isValidCodeBoundaryAfter(rest, propMatch[0].length)) {
      return awaitMatch[0].length + propMatch[0].length;
    }
    return 0;
  }
  const newMatch = /^new\s+/.exec(lineTail);
  if (newMatch) {
    const rest = lineTail.slice(newMatch[0].length);
    const callOpenEnd = measureCallExpr(rest);
    if (callOpenEnd !== null) return newMatch[0].length + callOpenEnd;
    return 0;
  }
  if (ENV_ROOT_RE.test(lineTail)) {
    const envCallOpenEnd = measureCallExpr(lineTail);
    if (envCallOpenEnd !== null) return envCallOpenEnd;
    const envPropMatch = ENV_EXPR_AT_START_RE.exec(lineTail);
    if (envPropMatch && isValidCodeBoundaryAfter(lineTail, envPropMatch[0].length)) return envPropMatch[0].length;
  }
  const isCodeDecl = CODE_LHS_PREFIX_RE.test(prefix);
  const isVarDecl = VAR_DECL_LHS_PREFIX_RE.test(prefix);
  const isLowerTokenAssign = separator === "=" && /^token\s*=\s*$/.test(rawHeader);
  const allowBareCode = separator === ":" || isCodeDecl;
  if (allowBareCode) {
    const callOpenEnd = measureCallExpr(lineTail, { isBareColonCall: separator === ":" });
    if (callOpenEnd !== null) return callOpenEnd;
    const propMatch = PROPERTY_CHAIN_AT_START_RE.exec(lineTail);
    if (propMatch && isSimplePropertyChain(propMatch[0]) && isValidCodeBoundaryAfter(lineTail, propMatch[0].length)) {
      const isBareLowercaseColonChain = separator === ":" && propMatch[0] === propMatch[0].toLowerCase() && !/^(?:[,}]|[ \t]+(?:[,}]|\/\/))/.test(lineTail.slice(propMatch[0].length));
      if (!isBareLowercaseColonChain) return propMatch[0].length;
    }
    if (isVarDecl && separator === "=") {
      const identMatch = BARE_CODE_IDENT_AT_START_RE.exec(lineTail);
      if (identMatch && !/\d/.test(identMatch[1]) && !STRICT_SECRET_PREFIX_RE.test(identMatch[1]) && BARE_IDENT_BOUNDARY_AFTER_RE.test(lineTail.slice(identMatch[1].length))) {
        return identMatch[1].length;
      }
    }
  } else if (isLowerTokenAssign) {
    const callOpenEnd = measureCallExpr(lineTail, { isBareColonCall: false });
    if (callOpenEnd !== null) return callOpenEnd;
  }
  return 0;
}
function isCookiePayload(raw) {
  return COOKIE_PAIR_VALUE_RE.test(String(raw ?? ""));
}
function countTrailingBackslashes(text, idx) {
  let count = 0;
  let pos = idx - 1;
  while (pos >= 0 && text[pos] === "\\") {
    count += 1;
    pos -= 1;
  }
  return count;
}
function isSerializedLineBreakAt(text, pos) {
  if (text[pos] !== "\\") return false;
  if (countTrailingBackslashes(text, pos) % 2 !== 0) return false;
  let bs = 0;
  while (bs < 2 && text[pos + bs] === "\\") bs += 1;
  if (bs === 0) return false;
  const ch = text[pos + bs];
  if (ch === "n") return true;
  if (ch === "r") {
    const after = pos + bs + 1;
    if (after >= text.length) return true;
    if (text[after] === "\\") {
      let nextBs = 0;
      while (nextBs < 2 && text[after + nextBs] === "\\") nextBs += 1;
      if (nextBs > 0 && text[after + nextBs] === "n") return true;
    }
    return !/[A-Za-z]/.test(text[after]);
  }
  return false;
}
function findEnclosingLineQuote(text, limit) {
  let lineStart = limit;
  while (lineStart > 0 && text[lineStart - 1] !== "\r" && text[lineStart - 1] !== "\n") {
    lineStart -= 1;
  }
  const stack = [];
  for (let i = lineStart; i < limit; i += 1) {
    const ch = text[i];
    if (ch !== '"' && ch !== "'" && ch !== "`") continue;
    const bs = countTrailingBackslashes(text, i);
    if (ch === "'" && bs === 0 && i > lineStart) {
      const prev = text[i - 1];
      const next = text[i + 1] ?? "";
      if (/[A-Za-z0-9_]/.test(prev) && /[A-Za-z0-9_]/.test(next)) continue;
      if ((prev === "s" || prev === "S") && i >= lineStart + 2 && /[A-Za-z]/.test(text[i - 2]) && (!next || /[\s,.;:!?)]/.test(next)) && !stack.some((entry) => entry.q === "'")) {
        continue;
      }
    }
    const clampedB = Math.min(3, bs);
    const top = stack.at(-1);
    if (top && top.q === ch) {
      const mod = top.b > 0 && (top.b & top.b + 1) === 0 ? 2 * (top.b + 1) : 0;
      const matchesClose = top.b === 0 ? bs % 2 === 0 : mod > 0 ? bs % mod === top.b : bs === top.b;
      if (matchesClose) {
        stack.pop();
        continue;
      }
    }
    if (bs === 0 || (bs & bs + 1) === 0 || bs === 1 || bs === 3) {
      stack.push({ q: ch, b: clampedB });
    }
  }
  return stack.at(-1) ?? null;
}
function scanQuotedStringAt(text, valueStart) {
  let b = 0;
  while (b < 3 && text[valueStart + b] === "\\") b += 1;
  const ch = text[valueStart + b];
  if (ch !== '"' && ch !== "'" && ch !== "`") return null;
  const open7 = text.slice(valueStart, valueStart + b + 1);
  const mod = (b & b + 1) === 0 ? 2 * (b + 1) : 0;
  let i = valueStart + b + 1;
  let backslashes = 0;
  while (i < text.length) {
    const cur = text[i];
    if (cur === "\r" || cur === "\n") break;
    if (cur === "\\") {
      backslashes += 1;
      i += 1;
      continue;
    }
    if (cur === ch) {
      const isClosing = mod > 0 ? backslashes % mod === b : backslashes === b;
      if (isClosing) {
        return {
          open: open7,
          close: open7,
          raw: text.slice(valueStart + b + 1, i - b),
          rawStart: valueStart + b + 1,
          rawEnd: i - b,
          end: i + 1
        };
      }
    }
    backslashes = 0;
    i += 1;
  }
  return {
    open: open7,
    close: "",
    raw: text.slice(valueStart + b + 1, i),
    rawStart: valueStart + b + 1,
    rawEnd: i,
    end: i
  };
}
function scanCookieStringArray(text, valueStart) {
  if (text[valueStart] !== "[") return null;
  let pos = valueStart + 1;
  const items = [];
  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
    if (pos >= text.length) return null;
    if (text[pos] === "]") {
      return { arrayItems: items, end: pos + 1 };
    }
    const str2 = scanQuotedStringAt(text, pos);
    if (!str2 || !str2.close) return null;
    if (isCookiePayload(str2.raw) && isExplicitRawSecretValue(str2.raw, { quoted: true })) {
      items.push({ start: str2.rawStart, end: str2.rawEnd });
    }
    pos = str2.end;
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
    if (text[pos] === ",") {
      pos += 1;
      continue;
    }
    if (text[pos] === "]") {
      return { arrayItems: items, end: pos + 1 };
    }
    return null;
  }
  return null;
}
function scanUnquotedCookieValue(text, match, valueStart) {
  const openerIdx = match.index - 1;
  const opener = openerIdx >= 0 ? text[openerIdx] : "";
  const immediateQuote = opener === '"' || opener === "'" || opener === "`" ? opener : "";
  const lineQuote = immediateQuote ? null : findEnclosingLineQuote(text, match.index);
  const enclosingQuote = immediateQuote || lineQuote?.q || "";
  const b = immediateQuote ? Math.min(3, countTrailingBackslashes(text, openerIdx)) : lineQuote?.b ?? 0;
  const mod = b > 0 && (b & b + 1) === 0 ? 2 * (b + 1) : 0;
  let end = valueStart;
  let inInnerQuote = "";
  while (end < text.length) {
    const ch = text[end];
    if (ch === "\r" || ch === "\n") break;
    if (!inInnerQuote && isSerializedLineBreakAt(text, end)) break;
    if (enclosingQuote) {
      if (ch === enclosingQuote) {
        const bs = countTrailingBackslashes(text, end);
        const isClosing = b === 0 ? bs % 2 === 0 : mod > 0 ? bs % mod === b : bs === b;
        if (isClosing) {
          end -= b;
          break;
        }
      }
      end += 1;
      continue;
    }
    if (ch.charCodeAt(0) > 126) break;
    if (ch === '"' || ch === "'" || ch === "`") {
      if (!inInnerQuote && end > valueStart && text[end - 1] === "=") {
        inInnerQuote = ch;
        end += 1;
        continue;
      }
      if (inInnerQuote === ch) {
        if (countTrailingBackslashes(text, end) % 2 === 0) {
          inInnerQuote = "";
        }
        end += 1;
        continue;
      }
      if (inInnerQuote) {
        end += 1;
        continue;
      }
      break;
    }
    end += 1;
  }
  while (end > valueStart && /\s/.test(text[end - 1])) end -= 1;
  if (end <= valueStart) return null;
  const raw = text.slice(valueStart, end);
  if (!isCookiePayload(raw)) return null;
  return { open: "", close: "", raw, end };
}
function scanExplicitSecretValue(text, valueStart, options = {}) {
  if (valueStart >= text.length) return null;
  const quoted = scanQuotedStringAt(text, valueStart);
  if (quoted) return quoted;
  if (options.isCookieHeader && text[valueStart] === "[") {
    return scanCookieStringArray(text, valueStart);
  }
  if (isStructuredLiteralAt(text, valueStart)) return null;
  if (options.isCookieHeader && options.match) {
    return scanUnquotedCookieValue(text, options.match, valueStart);
  }
  return scanUnquotedSecretValue(text, valueStart);
}
function isExplicitRawSecretValue(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || /^(?:\[redacted(?:-[a-z-]+)?\]|null|none|true|false|undefined|changeme|placeholder|example)$/i.test(trimmed)) {
    return false;
  }
  return true;
}
function scanExplicitSecretMatch(text, match) {
  const valueStart = match.index + match[0].length;
  const isCookieHeader = Boolean(match.groups?.cookie);
  const scanned = scanExplicitSecretValue(text, valueStart, { isCookieHeader, match });
  if (!scanned) return null;
  if (Array.isArray(scanned.arrayItems)) return scanned;
  if (isCookieHeader && !isCookiePayload(scanned.raw)) return null;
  return scanned;
}
function replaceExplicitClientSecrets(text, keyReplacement) {
  const headerRe = new RegExp(EXPLICIT_CLIENT_SECRET_HEADER_SOURCE, "gi");
  let out = "";
  let cursor = 0;
  let match;
  while ((match = headerRe.exec(text)) !== null) {
    const valueStart = match.index + match[0].length;
    const separator = match[0].includes("=") ? "=" : ":";
    const isCookieHeader = Boolean(match.groups?.cookie);
    const prefix = statementPrefixBefore(text, match.index);
    const codeLen = measureCodeExpressionEnd(text, valueStart, { separator, isCookieHeader, prefix, rawHeader: match[0] });
    if (codeLen > 0) {
      headerRe.lastIndex = valueStart + codeLen;
      continue;
    }
    const scanned = scanExplicitSecretMatch(text, match);
    if (!scanned) continue;
    headerRe.lastIndex = scanned.end;
    if (Array.isArray(scanned.arrayItems)) {
      for (const item of scanned.arrayItems) {
        out += text.slice(cursor, item.start) + keyReplacement;
        cursor = item.end;
      }
      continue;
    }
    if (!isExplicitRawSecretValue(scanned.raw)) continue;
    out += text.slice(cursor, valueStart) + scanned.open + keyReplacement + scanned.close;
    cursor = scanned.end;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}
function containsExplicitSecret(text) {
  const headerRe = new RegExp(EXPLICIT_CLIENT_SECRET_HEADER_SOURCE, "gi");
  let match;
  while ((match = headerRe.exec(text)) !== null) {
    const valueStart = match.index + match[0].length;
    const separator = match[0].includes("=") ? "=" : ":";
    const isCookieHeader = Boolean(match.groups?.cookie);
    const prefix = statementPrefixBefore(text, match.index);
    const codeLen = measureCodeExpressionEnd(text, valueStart, { separator, isCookieHeader, prefix, rawHeader: match[0] });
    if (codeLen > 0) {
      headerRe.lastIndex = valueStart + codeLen;
      continue;
    }
    const scanned = scanExplicitSecretMatch(text, match);
    if (!scanned) continue;
    headerRe.lastIndex = scanned.end;
    if (Array.isArray(scanned.arrayItems)) {
      if (scanned.arrayItems.length > 0) return true;
      continue;
    }
    if (isExplicitRawSecretValue(scanned.raw)) return true;
  }
  return false;
}
function getPatternsForMinLen(minLen) {
  let cached = PATTERN_CACHE.get(minLen);
  if (cached) return cached;
  const patTailLen = Math.max(8, minLen);
  cached = {
    bearerRe: minLen === 8 ? BEARER_TOKEN_RE : new RegExp(`\\b(Bearer\\s+)[A-Za-z0-9._~+/=-]{${minLen},}`, "gi"),
    authTokenHeaderRe: new RegExp(`\\b(Authorization(?:\\\\{1,3}["']|["'])?\\s*:\\s*(?:\\\\{1,3}["']|["'])?(?:Token|Bearer|Basic)\\s+)[A-Za-z0-9._~+/=-]{1,}`, "gi"),
    keyCiRe: new RegExp(`\\b(?:(?:sk|pk)-|(?:sk|rk)_(?:live|test)_)[A-Za-z0-9_-]{${minLen},}\\b`, "gi"),
    tokenCiRe: new RegExp(
      `\\b(?:whsec_[A-Za-z0-9_-]{${minLen},}|GOCSPX-[A-Za-z0-9_-]{${minLen},}|gh[pousr]_[A-Za-z0-9]{${minLen},}|github_pat_[A-Za-z0-9_]{${patTailLen},}|glpat-[A-Za-z0-9_-]{${minLen},}|npm_[A-Za-z0-9]{${minLen},}|pypi-[A-Za-z0-9_-]{${minLen},}|hf_[A-Za-z0-9]{${minLen},}|xox[baprs]-[A-Za-z0-9-]{${minLen},})\\b`,
      "gi"
    ),
    googleKeyRe: new RegExp(`\\bAIza[0-9A-Za-z_-]{${minLen},}\\b`, "g"),
    awsKeyRe: new RegExp(`\\b(?:AKIA|ASIA)[0-9A-Z]{${Math.max(12, minLen)},}\\b`, "g")
  };
  if (PATTERN_CACHE.size < 16) {
    PATTERN_CACHE.set(minLen, cached);
  }
  return cached;
}
function overlapsProtectedTag(fullText, offset, length, protectedTags) {
  if (!protectedTags.length) return false;
  const end = offset + length;
  for (const tag of protectedTags) {
    if (tag.length < length) continue;
    let searchFrom = Math.max(0, offset - tag.length);
    while (searchFrom < end) {
      const idx = fullText.indexOf(tag, searchFrom);
      if (idx === -1 || idx >= end) break;
      if (idx <= offset && idx + tag.length >= end) return true;
      searchFrom = idx + 1;
    }
  }
  return false;
}
function redactPemPrivateKeys(text, replacement = "[redacted-private-key]", options = {}) {
  if (typeof text !== "string" || !text) return text;
  const headers = new RegExp(PEM_PRIVATE_KEY_HEADER_RE.source, "gi");
  const closing = /-{5}END [A-Z0-9 ]+-{5}/i;
  const stripBlockPrefix = (line) => line.replace(/^(?:[ \t"'`>|#*]|\/\/|\/\*|[+-](?!-{4}))*(?:\d+\s*[:|→]\s*)?(?:[ \t"'`>|#*]|\/\/|\/\*|[+-](?!-{4}))*/, "");
  const bodyLine = (line) => PEM_BODY_LINE_RE.test(line) || PEM_SHORT_BASE64_TAIL_RE.test(line);
  const parts = [];
  let cursor = 0;
  let header;
  while ((header = headers.exec(text)) !== null) {
    const firstNl = text.indexOf("\n", headers.lastIndex);
    const firstEnd = firstNl === -1 ? text.length : firstNl;
    const firstTail = text.slice(headers.lastIndex, firstEnd);
    const inlineEnd = closing.exec(firstTail);
    const inlineJsonEnd = inlineEnd ? null : /^(?:[ \tA-Za-z0-9+/=_:.-]|\\[rn"])+(?=["']\s*[,}\]])/.exec(firstTail);
    let pos = inlineEnd ? headers.lastIndex + inlineEnd.index + inlineEnd[0].length : inlineJsonEnd ? headers.lastIndex + inlineJsonEnd[0].length : firstNl === -1 ? text.length : firstNl + 1;
    let closed = Boolean(inlineEnd || inlineJsonEnd);
    let sawBodyLine = false;
    while (!closed && pos < text.length) {
      const nl = text.indexOf("\n", pos);
      const lineEnd = nl === -1 ? text.length : nl;
      const bare = text.slice(pos, lineEnd).replace(/\r$/, "");
      if (PEM_PRIVATE_KEY_HEADER_RE.test(bare)) break;
      const end = closing.exec(bare);
      const beforeEnd = end ? stripBlockPrefix(bare.slice(0, end.index)) : "";
      if (end && (beforeEnd === "" || bodyLine(beforeEnd))) {
        pos += end.index + end[0].length;
        closed = true;
        break;
      }
      const nextPos = nl === -1 ? text.length : nl + 1;
      const stripped = stripBlockPrefix(bare);
      if (/^[ \t]*$/.test(stripped)) {
        let scan = nextPos, blanks = 1, nextLine = "";
        while (scan < text.length && blanks <= 4) {
          const nextNl = text.indexOf("\n", scan);
          nextLine = stripBlockPrefix(text.slice(scan, nextNl === -1 ? text.length : nextNl).replace(/\r$/, ""));
          if (nextLine.trim()) break;
          blanks += 1;
          scan = nextNl === -1 ? text.length : nextNl + 1;
        }
        if (blanks > 4 || !bodyLine(nextLine) && !closing.test(nextLine)) break;
      } else if (!bodyLine(stripped)) {
        const nextNl = text.indexOf("\n", nextPos);
        const nextLine = nextPos < text.length ? text.slice(nextPos, nextNl === -1 ? text.length : nextNl).replace(/\r$/, "") : "";
        const isEofShort = sawBodyLine && (nl === -1 || /^[ \t\r\n]*$/.test(text.slice(nextPos)));
        const beforeClose = closing.test(nextLine);
        if (!((isEofShort || beforeClose) && PEM_TRUNCATED_EOF_TAIL_RE.test(stripped))) {
          break;
        }
      } else {
        sawBodyLine = true;
      }
      pos = nextPos;
    }
    parts.push(text.slice(cursor, header.index), replacement);
    if (!closed && pos < text.length && text[pos - 1] === "\n") parts.push("\n");
    cursor = pos;
    headers.lastIndex = pos;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}
function redactCredentials(text, options = {}) {
  if (typeof text !== "string" || !text) return text;
  const {
    pemReplacement = "[redacted-private-key]",
    tokenReplacement = "[redacted]",
    keyReplacement = tokenReplacement,
    bearerReplacement = null,
    redactBase64Blobs = false,
    sampleTruncated = false,
    minKeyLen = 8
  } = options;
  const minLen = Number.isFinite(minKeyLen) && minKeyLen >= 1 ? Math.floor(minKeyLen) : 8;
  const { bearerRe, authTokenHeaderRe, keyCiRe, tokenCiRe, googleKeyRe, awsKeyRe } = getPatternsForMinLen(minLen);
  let out = redactPemPrivateKeys(text, pemReplacement, { sampleTruncated });
  if (bearerReplacement !== null && bearerReplacement !== void 0) {
    out = out.replace(bearerRe, bearerReplacement);
  } else {
    out = out.replace(bearerRe, () => tokenReplacement);
  }
  out = out.replace(authTokenHeaderRe, (_m, prefix) => `${prefix}${tokenReplacement}`).replace(SLACK_WEBHOOK_RE, () => tokenReplacement).replace(keyCiRe, () => keyReplacement).replace(tokenCiRe, () => tokenReplacement).replace(googleKeyRe, () => keyReplacement).replace(awsKeyRe, () => keyReplacement).replace(BARE_JWT_RE, () => tokenReplacement).replace(URL_CREDENTIAL_RE, (_m, prefix, at) => `${prefix}${tokenReplacement}${at}`).replace(EXPLICIT_AWS_SECRET_RE, (_m, g1, g2) => `${g1 ?? g2}${keyReplacement}`);
  out = replaceExplicitClientSecrets(out, keyReplacement);
  if (redactBase64Blobs === true) {
    const protectedTags = [
      pemReplacement,
      tokenReplacement,
      keyReplacement,
      typeof bearerReplacement === "string" ? bearerReplacement.replace(/\$1/g, "") : null,
      "[redacted-blob]"
    ].filter((tag) => typeof tag === "string" && tag.length > 60);
    const redactBlob = (match, offset, full) => {
      if (match.length <= 60) return match;
      if (/^[a-z]+$/.test(match) || /^(.)\1+$/.test(match)) return match;
      if (overlapsProtectedTag(full, offset, match.length, protectedTags)) return match;
      return "[redacted-blob]";
    };
    out = out.replace(BASE64_BLOB_RE, (match, _g1, offset, full) => redactBlob(match, offset, full));
    out = out.replace(
      /(\b[A-Za-z_][A-Za-z0-9_.-]{0,127}=)([A-Za-z0-9+/]{40,}={0,2})(?![A-Za-z0-9+/=])/g,
      (match, prefix, blob, offset, full) => prefix + redactBlob(blob, offset + prefix.length, full)
    );
  }
  return out;
}
function containsSecretCredential(text) {
  if (typeof text !== "string" || !text) return false;
  return PEM_PRIVATE_KEY_TEST_RE.test(text) || BEARER_TOKEN_TEST_RE.test(text) || AUTH_TOKEN_HEADER_TEST_RE.test(text) || SLACK_WEBHOOK_TEST_RE.test(text) || SECRET_TOKEN_CI_TEST_RE.test(text) || SECRET_TOKEN_CS_TEST_RE.test(text) || BARE_JWT_TEST_RE.test(text) || URL_CREDENTIAL_TEST_RE.test(text) || containsExplicitSecret(text) || EXPLICIT_AWS_SECRET_TEST_RE.test(text);
}
function hasSecretPrefix(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return PEM_PRIVATE_KEY_TEST_RE.test(trimmed) || SECRET_PREFIX_RE.test(trimmed) || STRICT_SECRET_PREFIX_RE.test(trimmed);
}
function redactErrorText(text, maxLen = 2e3) {
  const raw = typeof text === "string" ? text : String(text ?? "");
  if (!raw) return "";
  const redacted = redactCredentials(raw, {
    pemReplacement: "[redacted-private-key]",
    tokenReplacement: "[redacted]",
    bearerReplacement: "$1[redacted]"
  });
  return Number.isFinite(maxLen) && maxLen > 0 ? redacted.slice(0, maxLen) : redacted;
}
function safeErrorText(error, fallback = "unknown error", { includeCode = true } = {}) {
  const formatInner = (value, seen) => {
    if (value == null) return "";
    if (typeof value === "string") return value;
    if (typeof value !== "object") return String(value);
    if (seen.has(value)) return "";
    seen.add(value);
    const code = typeof value.code === "string" && value.code.trim() ? value.code.trim() : typeof value.failureCode === "string" && value.failureCode.trim() ? value.failureCode.trim() : "";
    const directMsg = typeof value.message === "string" && value.message.trim() ? value.message.trim() : typeof value.detail === "string" && value.detail.trim() ? value.detail.trim() : typeof value.reason === "string" && value.reason.trim() ? value.reason.trim() : typeof value.error === "string" && value.error.trim() ? value.error.trim() : "";
    const nested = !directMsg && value.error && typeof value.error === "object" ? formatInner(value.error, seen) : !directMsg && value.failure && typeof value.failure === "object" ? formatInner(value.failure, seen) : "";
    const msg = directMsg || nested;
    if (msg) {
      return includeCode && code && !msg.startsWith(`${code}:`) ? `${code}: ${msg}` : msg;
    }
    const name2 = typeof value.name === "string" && value.name.trim() && value.name !== "Object" ? value.name.trim() : typeof value.type === "string" && value.type.trim() ? value.type.trim() : "";
    const rawStatus = value.status ?? value.statusCode ?? value.httpStatus;
    const status = typeof rawStatus === "number" && Number.isFinite(rawStatus) ? `status=${rawStatus}` : typeof rawStatus === "string" && /^\d{3}$/.test(rawStatus.trim()) ? `status=${rawStatus.trim()}` : "";
    const summaryParts = [code, name2, status].filter(Boolean);
    if (summaryParts.length > 0) return summaryParts.join(" ");
    if (value.cause !== void 0) {
      const fromCause = formatInner(value.cause, seen);
      if (fromCause) return fromCause;
    }
    if (Array.isArray(value)) {
      const joined = value.slice(0, 4).map((item) => formatInner(item, seen)).filter(Boolean).join("; ");
      if (joined) return joined;
    }
    try {
      const serialized = JSON.stringify(value);
      if (serialized && serialized !== "{}" && serialized !== "[]") return serialized;
    } catch {
    }
    return "";
  };
  let raw = "";
  try {
    raw = formatInner(error, /* @__PURE__ */ new Set());
  } catch {
    raw = "";
  }
  const cleaned = (typeof raw === "string" ? raw : "").trim() || fallback;
  return redactErrorText(cleaned);
}

// lib/transaction-host.js
var HOST_FINGERPRINTS = {
  "session": {
    "append": [
      "f434d8e94303e06be3f3ecddb599f90c7bff421eeb4ca3920611f68925565751",
      "f90d8979863a27976e0e03bda3254ce5f3a07bc830edeae81e0d60c22127bdaf"
    ],
    "commit": [
      "8eee8bb4669ebd6e095704c40965cb44b93e599d0138be06f776b15a57fe5051",
      "aa7b3c131487b25e078a342e2e5d4b8afe4e59ad308b23a2e2b306f821b68b19"
    ],
    "publicationEntry": "5911ed4cef7de7b69d5fb57da657215a00a9528e3a144961df57fac7eab15bd6"
  },
  "surface": {
    "validateNext": "e8a6063e0309af191f2c8e3cb6a8e3032a467849491854781dc0150e28eac6eb",
    "_processDelta": "e9aeb7cc40961a937f2d919f84acb58a63d24c62eb49db943b14866e71eb75a7"
  },
  "backend": {
    "open": [
      "4a9b09f882a15c402bc07809aadd56a5c56338d146065d8bc9ba6fa58816d450",
      "79c988dfadfdd41153169f9d40aceefd658b9ad938b7ccdc6449e9713fb0f49e"
    ],
    "encodeEventBatch": "fc3cff5eaac5f2e1ac81e08034983a1f803faca7a5ceaeee76cd8348d403e16a",
    "readStoredLog": "64dad5470fc318fa215e55b15a32216826daf9cd3927aab8f46c7da87a995861",
    "decodeStoredLog": "47e9e101e6c07d263c68ae79d86e85a6f45756c95be81ea8a5f48905830ece34",
    "acquireLease": "4a06d1ec0b52691f6a8831bc57645c01323360edd12789ad0f4c2d252e3a48b8",
    "findLog": "4ad82fe5e5bcab8960793b5da04e489f048e83d26a24c25307163b297e6113ad",
    "persistBatch": "227e0f3b840751bb672f401bdfe8600bac4593f63b05e6822a99b965c9830ef7"
  },
  "handle": {
    "run": "acfab5319099452d174470d07ea94a5e14aba287f07eddceec72d18878cf52f9",
    "enqueueLive": "bd14662c1f08e3bfe210e1415d8d18fdbd256d4fdc1287b3f2f5f505906ee4b1",
    "persistContiguous": "283f4de9c0aa8c0df8c0425081408ad689be4dd520e39257d8b7a504db83f7f4",
    "read": "53bc47892a55dbde60afb652093c5f21974f1150cbe5ee762e830e84b0974877",
    "close": "beb89d9c30645186f394525558c0b745d0818ba1cca073aa316efe0dd95fbeb7"
  }
};
var REGEX_PREFIX_WORDS = /* @__PURE__ */ new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "yield",
  "await",
  "else",
  "of"
]);
var REGEX_PREFIX_CHARS = /* @__PURE__ */ new Set([
  "",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "!",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">"
]);
var ASI_KEYWORDS = /* @__PURE__ */ new Set(["return", "throw", "break", "continue", "yield"]);
var isLineTerminator = (ch) => ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
function normalizeHostMethodSource(src) {
  const text = String(src ?? "");
  const tokens = [];
  const templateBraceDepths = [];
  let i = 0;
  let lastSig = "";
  const canStartRegex = () => REGEX_PREFIX_CHARS.has(lastSig) || REGEX_PREFIX_WORDS.has(lastSig);
  const scanTemplateChunk = (startQuote) => {
    let lit = startQuote;
    while (i < text.length) {
      const ch = text[i];
      lit += ch;
      if (ch === "\\" && i + 1 < text.length) {
        lit += text[++i];
      } else if (ch === "$" && text[i + 1] === "{") {
        lit += "{";
        i += 2;
        tokens.push({ type: "lit", value: lit });
        templateBraceDepths.push(0);
        lastSig = "{";
        return;
      } else if (ch === "`") {
        i += 1;
        tokens.push({ type: "lit", value: lit });
        lastSig = "`";
        return;
      }
      i += 1;
    }
    tokens.push({ type: "lit", value: lit });
    lastSig = "`";
  };
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (/\s/.test(c)) {
      let newline = false;
      while (i < text.length && /\s/.test(text[i])) {
        if (isLineTerminator(text[i])) newline = true;
        i += 1;
      }
      tokens.push({ type: "ws", newline });
      continue;
    }
    if (c === "/" && n === "/") {
      i += 2;
      while (i < text.length && !isLineTerminator(text[i])) i += 1;
      tokens.push({ type: "ws", newline: true });
      continue;
    }
    if (c === "/" && n === "*") {
      let newline = false;
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (isLineTerminator(text[i])) newline = true;
        i += 1;
      }
      i += 2;
      tokens.push({ type: "ws", newline });
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c;
      let lit = c;
      i += 1;
      while (i < text.length) {
        const ch = text[i];
        lit += ch;
        if (ch === "\\" && i + 1 < text.length) {
          lit += text[++i];
        } else if (ch === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ type: "lit", value: lit });
      lastSig = q;
      continue;
    }
    if (c === "`") {
      i += 1;
      scanTemplateChunk("`");
      continue;
    }
    if (c === "/" && n !== "/" && n !== "*" && canStartRegex()) {
      let rx = c;
      i += 1;
      let inClass = false;
      while (i < text.length) {
        const ch = text[i];
        rx += ch;
        if (ch === "\\" && i + 1 < text.length) {
          rx += text[++i];
        } else if (ch === "[") {
          inClass = true;
        } else if (ch === "]") {
          inClass = false;
        } else if (ch === "/" && !inClass) {
          i += 1;
          while (i < text.length && /[a-z]/i.test(text[i])) rx += text[i++];
          break;
        }
        i += 1;
      }
      tokens.push({ type: "lit", value: rx });
      lastSig = "/";
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let word = "";
      while (i < text.length && /[A-Za-z0-9_$]/.test(text[i])) word += text[i++];
      tokens.push({ type: "word", value: word });
      lastSig = word;
      continue;
    }
    if (c === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] += 1;
    } else if (c === "}" && templateBraceDepths.length > 0) {
      if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
        templateBraceDepths.pop();
        i += 1;
        scanTemplateChunk("}");
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] -= 1;
    }
    tokens.push({ type: "punct", value: c });
    lastSig = c;
    i += 1;
  }
  const isWordChar = (ch) => Boolean(ch && /[A-Za-z0-9_$]/.test(ch));
  let out = "";
  let prevTok = null;
  let sawWs = null;
  for (const tok of tokens) {
    if (tok.type === "ws") {
      sawWs = { newline: Boolean(sawWs?.newline || tok.newline) };
      continue;
    }
    if (sawWs && prevTok) {
      if (sawWs.newline && prevTok.type === "word" && ASI_KEYWORDS.has(prevTok.value)) {
        out += "\n";
      } else {
        const prevEnd = prevTok.value.at(-1);
        const nextStart = tok.value[0];
        const needSpace = isWordChar(prevEnd) && isWordChar(nextStart) || prevEnd === "+" && nextStart === "+" || prevEnd === "-" && nextStart === "-" || prevEnd === "/" && (nextStart === "/" || nextStart === "*");
        if (needSpace) out += " ";
      }
    }
    out += tok.value;
    prevTok = tok;
    sawWs = null;
  }
  return out;
}
var HOST_NORMALIZED_FINGERPRINTS = {
  "session": {
    "append": [
      "0a5d34ede29f33476d94e3e08b2344f8a5c8d419d409eb760dfa65b9d4787aa3",
      "713afc30226dc9bb4c871b9907927d773f467fa64f990cf167e27bca79c00a21"
    ],
    "commit": [
      "de2ebf59a9336c6e75c12f2522cfb7f9a2c83ae76fcd643a331966cd17b6c916",
      "155f416a032e2adeb61e92f5d484e250cb8a5f2cc282a233fd5b073b608b745b"
    ],
    "publicationEntry": "fcb945bba56f8a130576be4f327569d5ffc5f8f2a130a8f0163335aa34ec8409"
  },
  "surface": {
    "validateNext": "72786bbcd1e645643c3e50c0ef37eb9f7effc8b03738839db1ea9cbc6c1db41b",
    "_processDelta": "626d2425742ae9963591144c3673c7f87c573d694edc62c7173bf5a76f3c3e7d"
  },
  "backend": {
    "open": [
      "7e60b89db746a6afd206d96b3bc5e745ef0994b6e2eec3a61bd9b5f3ca00482e",
      "e1d95bed4f91a193a1717c14fd87fbd4fa29a35392a9b0c7079f3d1e86caf8c8",
      "57445aeebc6ee168f8b41b90f9380bcee3db877f2fdc26b73a3445a8df74a6be"
    ],
    "encodeEventBatch": "bdb7f9c2314c0545cdcc41bdc25f683d2e59de74b7d9a51c1768bccbf9b6eb2e",
    "readStoredLog": "4f0087fcb311a1cfb0eae366b32401496dce810f3b57526cf83c80303eecf4ce",
    "decodeStoredLog": "3c11e76f7eeb44053f1dc795e79d0dd45f4ba09031bbb2eb611f01e51c0c0711",
    "acquireLease": "2c7b76d6f3c2453670b07cb7f905cb01d9312a6ffe8c3cab7e68e476bba22d6f",
    "findLog": "f54a30fe4c33724f9bca4da01152c68f16d68e70bc7e3e72553c62e288809593",
    "persistBatch": [
      "895b3078c92da08d8a733c1519e0b6cdcd2604c8a37227c89cf27abfae335f0a",
      "cf9d7368613ecef3abe15db3ad91a8d3dc62fa3e151cba188051ee09957d10ba"
    ]
  },
  "handle": {
    "run": "f16aa1f5e75487404551d0560280737626eb2fc3b4426526b804c03455ee1fba",
    "enqueueLive": "4dd0bc4d71c595351c74588b3849f32118c366eda326ced88c285d9e9e4dee7e",
    "persistContiguous": "14d1f5bb4bfab04555180b2f46e85155660c644d56df8e777c36ef7b175abe29",
    "read": "9d5389a3531db3658af3272ebcb0730793245b337fe33385062a40635e6d4518",
    "close": "d9fad510536d300ae26a50348b7967732533847546c0161300f4b2f04df4f4e2"
  }
};

// lib/state.js
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, openSync, writeFileSync, writeSync, ftruncateSync, fstatSync, fsyncSync, closeSync, renameSync as renameSync2, unlinkSync, statSync, existsSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { threadId } from "node:worker_threads";

// lib/settings-schema.js
var MIN_THRESHOLD_RATIO = 0.5;
var MAX_THRESHOLD_RATIO = 0.95;
var MIN_REDUCTION_RATIO = 0.05;
var MAX_REDUCTION_RATIO = 0.9;
var MAX_TOKENS_LIMIT = 1e6;
var LARGE_WINDOW_THRESHOLD_TOKENS = 512e3;
var DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS = 6e5;
var MIN_LARGE_WINDOW_SOFT_CAP_TOKENS = 65536;
var MAX_LARGE_WINDOW_SOFT_CAP_TOKENS = 4e6;
var MAX_IDLE_COMPACTION_MINUTES = 30 * 24 * 60;
var MIN_SUMMARY_CONCURRENCY = 1;
var MAX_SUMMARY_CONCURRENCY = 6;
var MIN_SUMMARY_CJK_TOKENS_PER_CHAR = 0.5;
var MAX_SUMMARY_CJK_TOKENS_PER_CHAR = 1.5;
var MAX_EXTRA_REFERENCE_SOURCE_KINDS = 64;
var MAX_EXTRA_REFERENCE_PREFIXES = 64;
var MIN_EXTRA_REFERENCE_PREFIX_LENGTH = 2;
var MAX_EXTRA_REFERENCE_PREFIX_LENGTH = 200;
var MIN_POST_COMPACT_REINJECT_MAX_FILES = 1;
var MAX_POST_COMPACT_REINJECT_MAX_FILES = 20;
var MIN_POST_COMPACT_REINJECT_MAX_BYTES = 1024;
var MAX_POST_COMPACT_REINJECT_MAX_BYTES = 262144;
var MIN_POST_COMPACT_REINJECT_MAX_FILE_BYTES = 512;
var MAX_POST_COMPACT_REINJECT_MAX_FILE_BYTES = 65536;
var MAX_REINJECT_EXCLUDE_GLOBS = 64;
var MAX_REINJECT_EXCLUDE_GLOB_CHARS = 256;
var MAX_REINJECT_WORKSPACE_OVERRIDES = 64;
var MAX_REINJECT_WORKSPACE_OVERRIDE_KEY_CHARS = 512;
var MIN_PERSISTED_OUTPUT_THRESHOLD_CHARS = 2048;
var MAX_PERSISTED_OUTPUT_THRESHOLD_CHARS = 1048576;
var MIN_PERSISTED_OUTPUT_HEAD_CHARS = 0;
var MAX_PERSISTED_OUTPUT_HEAD_CHARS = 8192;
var MIN_PERSISTED_OUTPUT_TAIL_CHARS = 0;
var MAX_PERSISTED_OUTPUT_TAIL_CHARS = 8192;
var MIN_MICROCOMPACT_KEEP_RECENT_TOOLS = 0;
var MAX_MICROCOMPACT_KEEP_RECENT_TOOLS = 50;
var MIN_MICROCOMPACT_THRESHOLD_CHARS = 500;
var MAX_MICROCOMPACT_THRESHOLD_CHARS = 262144;
var MIN_MICROCOMPACT_HEAD_CHARS = 0;
var MAX_MICROCOMPACT_HEAD_CHARS = 4096;
var MIN_MICROCOMPACT_TAIL_CHARS = 0;
var MAX_MICROCOMPACT_TAIL_CHARS = 4096;
var MIN_MICROCOMPACT_REPEATED_READ_MIN_CHARS = 500;
var MAX_MICROCOMPACT_REPEATED_READ_MIN_CHARS = 262144;
var MIN_SESSION_MEMORY_MIN_TOKENS = 4096;
var MAX_SESSION_MEMORY_MIN_TOKENS = 1e6;
var MIN_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS = 2048;
var MAX_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS = 5e5;
var MIN_SESSION_MEMORY_UPDATE_INTERVAL_TURNS = 1;
var MAX_SESSION_MEMORY_UPDATE_INTERVAL_TURNS = 100;
var MIN_SESSION_MEMORY_COOLDOWN_MS = 0;
var MAX_SESSION_MEMORY_COOLDOWN_MS = 36e5;
var MIN_SESSION_MEMORY_MAX_BYTES = 2048;
var MAX_SESSION_MEMORY_MAX_BYTES = 65536;
var MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION = 1;
var MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION = 100;
var MIN_WINDOW_FALLBACK = 4096;
var MAX_WINDOW_FALLBACK = 1e7;
var MIN_WINDOW_PROVIDER_MAP_TOKENS = 4096;
var MAX_WINDOW_PROVIDER_MAP_TOKENS = 1e7;
var MAX_WINDOW_PROVIDER_MAP_ENTRIES = 128;
var MAX_WINDOW_PROVIDER_MAP_KEY_CHARS = 160;
var MIN_CONTEXT_COLLAPSE_MIN_TOKENS = 8192;
var MAX_CONTEXT_COLLAPSE_MIN_TOKENS = 1e6;
var MIN_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS = 4096;
var MAX_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS = 5e5;
var MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS = 1024;
var MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS = 2e5;
var MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS = 1;
var MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS = 20;
var MIN_SNIP_KEEP_RECENT_TURNS = 1;
var MAX_SNIP_KEEP_RECENT_TURNS = 50;
var MIN_SNIP_KEEP_RECENT_TOKENS = 512;
var MAX_SNIP_KEEP_RECENT_TOKENS = 262144;
var MIN_SNIP_MIN_SAVINGS_TOKENS = 0;
var MAX_SNIP_MIN_SAVINGS_TOKENS = 131072;
var MIN_SNIP_MAX_SPANS_PER_RESCUE = 1;
var MAX_SNIP_MAX_SPANS_PER_RESCUE = 20;
var DEFAULT_ARCHIVE_WARN_BYTES = 512 * 1024 * 1024;
var MAX_ARCHIVE_WARN_BYTES = 100 * 1024 * 1024 * 1024;
var DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES = 16 * 1024 * 1024;
var MIN_MAX_SEARCH_CACHE_SESSION_BYTES = 1024 * 1024;
var MAX_MAX_SEARCH_CACHE_SESSION_BYTES = 128 * 1024 * 1024;
var DEFAULT_MAX_VISIBLE_ATTACHMENT_BYTES = 16 * 1024 * 1024;
var MAX_VISIBLE_ATTACHMENT_BYTES = 1024 * 1024 * 1024;
var DEFAULT_MAX_VISIBLE_IMAGES = 24;
var MAX_VISIBLE_IMAGES = 500;
var LANGUAGE_OPTIONS = Object.freeze(["auto", "zh", "en"]);
var REASONING_EFFORT_LADDER = Object.freeze([
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
  "none"
]);
var SUMMARY_REASONING_EFFORTS = Object.freeze([
  "auto",
  "low",
  "none",
  "inherit",
  "minimal",
  "medium",
  "high",
  "xhigh",
  "max"
]);
var PRESSURE_BREAKER_ACTIONS = Object.freeze(["confirm", "degrade", "block"]);
var AUDIT_EXHAUSTION_POLICIES = Object.freeze(["fallback", "block"]);
var AUDIT_COVERAGE_SCOPES = Object.freeze(["recent", "span-new", "all"]);
var SESSION_MEMORY_MODES = Object.freeze(["off", "jit", "continuous"]);
function resolveSessionMemoryMode(source) {
  if (source && typeof source === "object") {
    if (SESSION_MEMORY_MODES.includes(source.sessionMemoryMode)) {
      return source.sessionMemoryMode;
    }
    if (source.sessionMemoryEnabled === true) return "continuous";
    if (source.sessionMemoryEnabled === false) return "off";
  }
  return "jit";
}
var SUMMARY_RETRY_SETTINGS = Object.freeze({
  summaryRetryCount: Object.freeze({ min: 0, max: 4 }),
  summaryRetryDelayMs: Object.freeze({ min: 0, max: 3e4 }),
  summaryTimeoutMs: Object.freeze({ min: 5e3, max: 36e5 })
});
var HOT_BOOLEAN_TOGGLE_SPECS = Object.freeze([
  Object.freeze({
    key: "idleNonHumanWakeupEnabled",
    defaultValue: false,
    errorCode: "INVALID_IDLE_NON_HUMAN_WAKEUP_ENABLED",
    errorMessage: "compaction-weave: idleNonHumanWakeupEnabled must be a boolean"
  }),
  Object.freeze({
    key: "observationMaskingEnabled",
    defaultValue: true,
    errorCode: "INVALID_OBSERVATION_MASKING_ENABLED",
    errorMessage: "compaction-weave: observationMaskingEnabled must be a boolean"
  }),
  Object.freeze({
    key: "postCompactReinjectEnabled",
    defaultValue: true,
    errorCode: "INVALID_POST_COMPACT_REINJECT_ENABLED",
    errorMessage: "compaction-weave: postCompactReinjectEnabled must be a boolean"
  }),
  Object.freeze({
    key: "persistedOutputEnabled",
    defaultValue: true,
    errorCode: "INVALID_PERSISTED_OUTPUT_ENABLED",
    errorMessage: "compaction-weave: persistedOutputEnabled must be a boolean"
  }),
  Object.freeze({
    key: "microcompactEnabled",
    defaultValue: true,
    errorCode: "INVALID_MICROCOMPACT_ENABLED",
    errorMessage: "compaction-weave: microcompactEnabled must be a boolean"
  }),
  Object.freeze({
    key: "snipEnabled",
    defaultValue: true,
    errorCode: "INVALID_SNIP_ENABLED",
    errorMessage: "compaction-weave: snipEnabled must be a boolean"
  }),
  Object.freeze({
    key: "sessionMemoryEnabled",
    defaultValue: true,
    errorCode: "INVALID_SESSION_MEMORY_ENABLED",
    errorMessage: "compaction-weave: sessionMemoryEnabled must be a boolean"
  }),
  Object.freeze({
    key: "contextCollapseEnabled",
    defaultValue: false,
    errorCode: "INVALID_CONTEXT_COLLAPSE_ENABLED",
    errorMessage: "compaction-weave: contextCollapseEnabled must be a boolean"
  })
]);
var STANDALONE_BOOLEAN_SPECS = Object.freeze([
  Object.freeze({
    key: "auditBlockOnLoss",
    defaultValue: true,
    errorCode: "INVALID_AUDIT_BLOCK_ON_LOSS",
    errorMessage: "auditBlockOnLoss must be a boolean"
  }),
  Object.freeze({
    key: "auditProvenanceBlock",
    defaultValue: true,
    errorCode: "INVALID_AUDIT_PROVENANCE_BLOCK",
    errorMessage: "auditProvenanceBlock must be a boolean"
  }),
  Object.freeze({
    key: "cachePreservePrefix",
    defaultValue: true,
    errorCode: "INVALID_CACHE_PRESERVE_PREFIX",
    errorMessage: "cachePreservePrefix must be a boolean"
  }),
  Object.freeze({
    key: "slowCompactionNudgeDismissed",
    defaultValue: false,
    errorCode: "INVALID_SLOW_COMPACTION_NUDGE_DISMISSED",
    errorMessage: "slowCompactionNudgeDismissed must be a boolean"
  }),
  Object.freeze({
    key: "allowWindowMapAboveAdapter",
    defaultValue: false,
    errorCode: "INVALID_ALLOW_WINDOW_MAP_ABOVE_ADAPTER",
    errorMessage: "allowWindowMapAboveAdapter must be a boolean"
  })
]);
var HOT_NUMERIC_FIELD_SPECS = Object.freeze([
  Object.freeze({
    key: "largeWindowSoftCapTokens",
    defaultValue: DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS,
    min: MIN_LARGE_WINDOW_SOFT_CAP_TOKENS,
    max: MAX_LARGE_WINDOW_SOFT_CAP_TOKENS,
    integer: true,
    allowZero: true,
    acceptDigitString: true,
    clearOnNull: true,
    errorCode: "INVALID_LARGE_WINDOW_SOFT_CAP_TOKENS",
    errorMessage: `compaction-weave: largeWindowSoftCapTokens must be 0 or an integer between ${MIN_LARGE_WINDOW_SOFT_CAP_TOKENS} and ${MAX_LARGE_WINDOW_SOFT_CAP_TOKENS}`
  }),
  Object.freeze({
    key: "idleCompactionMinutes",
    defaultValue: 0,
    min: 0,
    max: MAX_IDLE_COMPACTION_MINUTES,
    integer: true,
    acceptDigitString: true,
    errorCode: "INVALID_IDLE_COMPACTION_MINUTES",
    errorMessage: `compaction-weave: idleCompactionMinutes must be an integer between 0 and ${MAX_IDLE_COMPACTION_MINUTES} (0 disables it)`
  }),
  Object.freeze({
    key: "summaryConcurrency",
    defaultValue: 2,
    min: MIN_SUMMARY_CONCURRENCY,
    max: MAX_SUMMARY_CONCURRENCY,
    integer: true,
    acceptDigitString: true,
    errorCode: "INVALID_SUMMARY_CONCURRENCY",
    errorMessage: `compaction-weave: summaryConcurrency must be an integer between ${MIN_SUMMARY_CONCURRENCY} and ${MAX_SUMMARY_CONCURRENCY}`
  }),
  Object.freeze({
    key: "summaryCjkTokensPerChar",
    defaultValue: 0.75,
    min: MIN_SUMMARY_CJK_TOKENS_PER_CHAR,
    max: MAX_SUMMARY_CJK_TOKENS_PER_CHAR,
    integer: false,
    roundHundredths: true,
    ignoreBlankOrNull: true,
    errorCode: "INVALID_SUMMARY_CJK_TOKENS_PER_CHAR",
    errorMessage: `compaction-weave: summaryCjkTokensPerChar must be a finite number between ${MIN_SUMMARY_CJK_TOKENS_PER_CHAR} and ${MAX_SUMMARY_CJK_TOKENS_PER_CHAR}`
  }),
  Object.freeze({
    key: "sessionMemoryMaxCallsPerSession",
    defaultValue: 8,
    min: MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION,
    max: MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION,
    integer: true,
    acceptDigitString: true,
    errorCode: "INVALID_SESSION_MEMORY_MAX_CALLS_PER_SESSION",
    errorMessage: `compaction-weave: sessionMemoryMaxCallsPerSession must be an integer between ${MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION} and ${MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION}`
  }),
  Object.freeze({
    key: "archiveWarnBytes",
    defaultValue: DEFAULT_ARCHIVE_WARN_BYTES,
    min: 1,
    max: MAX_ARCHIVE_WARN_BYTES,
    integer: true,
    allowZero: true,
    acceptDigitString: true,
    errorCode: "INVALID_ARCHIVE_WARN_BYTES",
    errorMessage: `compaction-weave: archiveWarnBytes must be an integer between 1 and ${MAX_ARCHIVE_WARN_BYTES}`
  }),
  Object.freeze({
    key: "maxVisibleAttachmentBytes",
    defaultValue: DEFAULT_MAX_VISIBLE_ATTACHMENT_BYTES,
    min: 1,
    max: MAX_VISIBLE_ATTACHMENT_BYTES,
    integer: true,
    allowZero: true,
    acceptDigitString: true,
    errorCode: "INVALID_MAX_VISIBLE_ATTACHMENT_BYTES",
    errorMessage: `compaction-weave: maxVisibleAttachmentBytes must be an integer between 1 and ${MAX_VISIBLE_ATTACHMENT_BYTES}`
  }),
  Object.freeze({
    key: "maxVisibleImages",
    defaultValue: DEFAULT_MAX_VISIBLE_IMAGES,
    min: 1,
    max: MAX_VISIBLE_IMAGES,
    integer: true,
    allowZero: true,
    acceptDigitString: true,
    errorCode: "INVALID_MAX_VISIBLE_IMAGES",
    errorMessage: `compaction-weave: maxVisibleImages must be an integer between 1 and ${MAX_VISIBLE_IMAGES}`
  })
]);
var HOT_ENUM_FIELD_SPECS = Object.freeze([
  Object.freeze({
    key: "summaryReasoningEffort",
    defaultValue: "auto",
    values: SUMMARY_REASONING_EFFORTS,
    errorCode: "INVALID_SUMMARY_REASONING_EFFORT",
    errorMessage: `compaction-weave: summaryReasoningEffort must be one of ${SUMMARY_REASONING_EFFORTS.join(", ")}`
  }),
  Object.freeze({
    key: "pressureBreakerAction",
    defaultValue: "confirm",
    values: PRESSURE_BREAKER_ACTIONS,
    errorCode: "INVALID_PRESSURE_BREAKER_ACTION",
    errorMessage: `compaction-weave: pressureBreakerAction must be one of ${PRESSURE_BREAKER_ACTIONS.join(", ")}`
  }),
  Object.freeze({
    key: "auditExhaustionPolicy",
    defaultValue: "fallback",
    values: AUDIT_EXHAUSTION_POLICIES,
    errorCode: "INVALID_AUDIT_EXHAUSTION_POLICY",
    errorMessage: `compaction-weave: auditExhaustionPolicy must be one of ${AUDIT_EXHAUSTION_POLICIES.join(", ")}`
  }),
  Object.freeze({
    key: "auditCoverageScope",
    defaultValue: "recent",
    values: AUDIT_COVERAGE_SCOPES,
    errorCode: "INVALID_AUDIT_COVERAGE_SCOPE",
    errorMessage: `compaction-weave: auditCoverageScope must be one of ${AUDIT_COVERAGE_SCOPES.join(", ")}`
  }),
  Object.freeze({
    key: "sessionMemoryMode",
    defaultValue: "jit",
    values: SESSION_MEMORY_MODES,
    errorCode: "INVALID_SESSION_MEMORY_MODE",
    errorMessage: `compaction-weave: sessionMemoryMode must be one of ${SESSION_MEMORY_MODES.join(", ")}`
  })
]);
var EXPERIENCE_PRESET_KEYS = Object.freeze([
  "thresholdRatio",
  "minimumReductionRatio",
  "summaryConcurrency",
  "summaryReasoningEffort",
  "idleCompactionMinutes",
  "observationMaskingEnabled",
  "persistedOutputEnabled",
  "microcompactEnabled",
  "postCompactReinjectEnabled",
  "snipEnabled",
  "sessionMemoryMode",
  "sessionMemoryEnabled",
  "sessionMemoryMaxCallsPerSession",
  "contextCollapseEnabled"
]);
var EXPERIENCE_PRESETS = Object.freeze([
  Object.freeze({
    id: "balanced",
    recommended: true,
    hasBackgroundCost: true,
    values: Object.freeze({
      thresholdRatio: 0.8,
      minimumReductionRatio: 0.2,
      summaryConcurrency: 2,
      summaryReasoningEffort: "auto",
      idleCompactionMinutes: 0,
      observationMaskingEnabled: true,
      persistedOutputEnabled: true,
      microcompactEnabled: true,
      postCompactReinjectEnabled: true,
      snipEnabled: true,
      sessionMemoryMode: "jit",
      sessionMemoryEnabled: true,
      sessionMemoryMaxCallsPerSession: 8,
      contextCollapseEnabled: false
    })
  }),
  Object.freeze({
    id: "cost-control",
    recommended: false,
    hasBackgroundCost: false,
    values: Object.freeze({
      thresholdRatio: 0.85,
      minimumReductionRatio: 0.25,
      summaryConcurrency: 1,
      summaryReasoningEffort: "low",
      idleCompactionMinutes: 30,
      observationMaskingEnabled: true,
      persistedOutputEnabled: true,
      microcompactEnabled: true,
      postCompactReinjectEnabled: false,
      snipEnabled: true,
      sessionMemoryMode: "off",
      sessionMemoryEnabled: false,
      sessionMemoryMaxCallsPerSession: 4,
      contextCollapseEnabled: false
    })
  }),
  Object.freeze({
    id: "fast-long",
    recommended: false,
    hasBackgroundCost: true,
    values: Object.freeze({
      thresholdRatio: 0.75,
      minimumReductionRatio: 0.2,
      summaryConcurrency: 3,
      summaryReasoningEffort: "auto",
      idleCompactionMinutes: 30,
      observationMaskingEnabled: true,
      persistedOutputEnabled: true,
      microcompactEnabled: true,
      postCompactReinjectEnabled: true,
      snipEnabled: true,
      sessionMemoryMode: "jit",
      sessionMemoryEnabled: true,
      sessionMemoryMaxCallsPerSession: 8,
      contextCollapseEnabled: false
    })
  })
]);

// lib/config.js
var DEFAULT_LARGE_WINDOW_REDUCTION_RATIO = 0.25;
var DEFAULT_CONFIG = Object.freeze({
  // ---- L2 触发 ----
  auto: true,
  idleCompactionMinutes: 0,
  // Independent of auto; 0 = disabled, checked on a new user turn only.
  idleCompactionMinTokens: 0,
  // Minimum context tokens before idle resume triggers compaction; 0 = auto.
  idleRetainTokens: 0,
  // Recent tail tokens preserved on idle resume compaction; 0 = full shrinkable prefix.
  thresholdRatio: 0.8,
  minimumReductionRatio: 0.2,
  // Target total-input reduction per automatic compaction.
  headroomTokens: 33e3,
  // Reserve room for the next response and tool results.
  cachePreservePrefix: true,
  cacheMaxCheckpoints: 4,
  cacheMinSavingsTokens: 4096,
  minGrowthTokens: 0,
  // 0 = 每次达线都压；>0 表示自上次压缩以来至少增长这么多才压
  // ---- L1 窗口 ----
  windowFallback: 2e5,
  windowClampMin: 65536,
  largeWindowSoftCapTokens: DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS,
  // { "provider/model": 1234567 }
  windowProviderMap: Object.freeze({}),
  allowWindowMapAboveAdapter: false,
  // ---- L3 摘要模型 ----
  summarizationProvider: null,
  summarizationModel: null,
  summarizationFallbacks: Object.freeze([]),
  maxTokens: 8192,
  // Dual-track complete-request limits: token budget uses conservative per-script
  // token estimation against `(window - output - headroom) * summaryInputRatio`;
  // byte hard cap independently bounds serialized UTF-8 payload size.
  summaryInputRatio: 0.85,
  summaryInputMaxBytes: 2097152,
  summaryCjkTokensPerChar: 0.75,
  // Legacy host-schema/spec compatibility placeholder (unused by runtime retry loops;
  // actual summary retries use `summaryRetryCount` / `summaryRetryDelayMs`).
  compactionRetries: 1,
  summaryTimeoutMs: 18e4,
  summaryRetryCount: 2,
  // Additional attempts per unfinished summary/page, including corrective requests.
  summaryRetryDelayMs: 1e3,
  // Exponential delay between attempts, capped at 30 seconds.
  summaryConcurrency: 2,
  // Bounded parallel chunk/page summaries (1 = strict serial, 1..6).
  summaryReasoningEffort: "auto",
  // 'auto' | 'low' | 'none' | 'inherit' | 'minimal' | 'medium' | 'high' | 'xhigh' | 'max'
  language: "auto",
  // 'auto' | 'zh' | 'en'
  // ---- L5 保留 ----
  retainRatio: 0.16,
  retainTokens: null,
  manualRetainRatio: null,
  manualRetainTokens: null,
  // Recent raw quotes are bounded and evicted oldest-first. Current requirements
  // remain audited independently; all original events remain in verified archives.
  preserveRecentMessages: 4,
  preserveRecentUserTokens: 960,
  // ---- L6 溢出 ----
  maxOverflowRetries: 1,
  reactiveStep: 1,
  maxSummaryChunks: 32,
  // Successful bounded chunks, separate from failure retries.
  // ---- L7 失败 ----
  failureThreshold: 3,
  pressureBreakerAction: "confirm",
  // 'confirm' | 'degrade' | 'block'
  // ---- 附加 ----
  proactiveEnabled: true,
  proactiveMinTokens: 8192,
  proactiveMinGrowthTokens: 4096,
  continuationEnabled: true,
  continuationMaxBytes: 98304,
  continuationMemoryBytes: 12288,
  // Bounded working notes; exact requirements remain separate.
  continuationMaxExtraCalls: 4,
  // Persistent extra-call allowance; only a new manual command may renew an exhausted budget.
  archiveEnabled: true,
  archiveDir: null,
  archiveWarnBytes: 512 * 1024 * 1024,
  maxSearchCacheSessionBytes: DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES,
  maxVisibleAttachmentBytes: 16 * 1024 * 1024,
  maxVisibleImages: 24,
  observationMaskingEnabled: true,
  observationMaskThresholdChars: 4e3,
  observationMaskHeadChars: 300,
  observationMaskTailChars: 300,
  auditEnabled: true,
  auditCoverageThreshold: 0.6,
  // ⚠️ 审计发现"约束行不见了"时，默认**中止这次压缩**，不是记条日志了事。
  // 只 warn 的后果是：约束真的丢了，用户却看到压缩"成功"，模型下一轮就按
  // 缺了约束的摘要干活 —— 这种损失在对话里是静默的，事后根本追不回来。
  // 可以显式关掉（`auditBlockOnLoss: false`）来换取"宁可压缩成功"的取舍，
  // 但那是一个需要用户自己做的决定，不是默认行为。
  auditBlockOnLoss: true,
  auditProvenanceBlock: true,
  auditExhaustionPolicy: "fallback",
  // 'fallback' | 'block'
  auditCoverageScope: "recent",
  // 'recent' | 'span-new' | 'all'
  extraReferenceSourceKinds: Object.freeze([]),
  extraReferencePrefixes: Object.freeze([]),
  diskLivenessCheck: true,
  postCompactReinjectEnabled: true,
  postCompactReinjectMaxFiles: 5,
  postCompactReinjectMaxBytes: 24576,
  postCompactReinjectMaxFileBytes: 6144,
  postCompactReinjectExcludeGlobs: Object.freeze([]),
  postCompactReinjectWorkspaceOverrides: Object.freeze({}),
  persistedOutputEnabled: true,
  persistedOutputThresholdChars: 32768,
  persistedOutputHeadChars: 1200,
  persistedOutputTailChars: 1200,
  microcompactEnabled: true,
  microcompactKeepRecentTools: 4,
  microcompactThresholdChars: 2e3,
  microcompactHeadChars: 200,
  microcompactTailChars: 200,
  microcompactRepeatedReadMinChars: 2e3,
  idleFullSummaryEnabled: true,
  idleNonHumanWakeupEnabled: false,
  sessionMemoryMode: "jit",
  // 'off' | 'jit' | 'continuous' (single effective source)
  sessionMemoryEnabled: true,
  sessionMemoryMinTokens: 24576,
  sessionMemoryUpdateIntervalTokens: 16384,
  sessionMemoryUpdateIntervalTurns: 4,
  sessionMemoryCooldownMs: 6e4,
  sessionMemoryMaxBytes: 12288,
  // Per-compaction-cycle background call fuse (resets `callsUsed` to 0 after a committed
  // Weave checkpoint while preserving monotonic `totalCallsUsed`).
  sessionMemoryMaxCallsPerSession: 8,
  contextCollapseEnabled: false,
  contextCollapseMinTokens: 49152,
  contextCollapseMaxSpanTokens: 32768,
  contextCollapseKeepRecentTokens: 8192,
  contextCollapseKeepRecentTurns: 2,
  snipEnabled: true,
  snipKeepRecentTurns: 2,
  snipKeepRecentTokens: 8192,
  snipMinSavingsTokens: 1024,
  snipMaxSpansPerRescue: 4,
  strictHostFingerprints: false,
  debug: false
});
var OFFICIAL_KEYS = /* @__PURE__ */ new Set([
  "auto",
  "thresholdRatio",
  "headroomTokens",
  "retainRatio",
  "retainTokens",
  "summarizationProvider",
  "summarizationModel",
  "summarizationFallbacks",
  "maxTokens",
  "compactionRetries",
  "maxOverflowRetries",
  "modelPolicies"
]);
var KNOWN_KEYS = /* @__PURE__ */ new Set([...OFFICIAL_KEYS, ...Object.keys(DEFAULT_CONFIG)]);
var EXPLICIT_CONFIG_KEYS = /* @__PURE__ */ Symbol.for("dsh-compaction-weave.explicitConfigKeys");
var EXPLICIT_TRACKED_KEYS = Object.freeze([
  "largeWindowSoftCapTokens",
  "minimumReductionRatio",
  "sessionMemoryMode",
  "sessionMemoryEnabled",
  "preserveRecentMessages",
  "preserveRecentUserTokens",
  "manualRetainRatio",
  "manualRetainTokens",
  "postCompactReinjectMaxFiles",
  "postCompactReinjectMaxBytes",
  "postCompactReinjectMaxFileBytes",
  "persistedOutputThresholdChars"
]);
function resolveEffectiveMinimumReductionRatio(policy, spec) {
  const configured = policy?.minimumReductionRatio ?? DEFAULT_CONFIG.minimumReductionRatio;
  const trueWindow = spec?.safetyWindow ?? spec?.contextWindow ?? 0;
  if (trueWindow >= LARGE_WINDOW_THRESHOLD_TOKENS && configured === DEFAULT_CONFIG.minimumReductionRatio && !policy?.[EXPLICIT_CONFIG_KEYS]?.has("minimumReductionRatio")) {
    return DEFAULT_LARGE_WINDOW_REDUCTION_RATIO;
  }
  return configured;
}
var RESERVED_EXTRA_SOURCE_KINDS = /* @__PURE__ */ new Set(["user", "compact-checkpoint"]);
function assertBooleanValue(value, name2) {
  if (typeof value !== "boolean") {
    throw new Error(`compaction-weave: ${name2} must be a boolean`);
  }
  return value;
}
function assertBoundedInteger(value, name2, min, max) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`compaction-weave: ${name2} must be an integer between ${min} and ${max}`);
  }
  return value;
}
function normalizePostCompactReinjectEnabled(value = DEFAULT_CONFIG.postCompactReinjectEnabled) {
  return assertBooleanValue(value, "postCompactReinjectEnabled");
}
function normalizeObservationMaskingEnabled(value = DEFAULT_CONFIG.observationMaskingEnabled) {
  return assertBooleanValue(value, "observationMaskingEnabled");
}
function normalizePostCompactReinjectMaxFiles(value = DEFAULT_CONFIG.postCompactReinjectMaxFiles) {
  return assertBoundedInteger(
    value,
    "postCompactReinjectMaxFiles",
    MIN_POST_COMPACT_REINJECT_MAX_FILES,
    MAX_POST_COMPACT_REINJECT_MAX_FILES
  );
}
function normalizePostCompactReinjectMaxBytes(value = DEFAULT_CONFIG.postCompactReinjectMaxBytes) {
  return assertBoundedInteger(
    value,
    "postCompactReinjectMaxBytes",
    MIN_POST_COMPACT_REINJECT_MAX_BYTES,
    MAX_POST_COMPACT_REINJECT_MAX_BYTES
  );
}
function normalizePostCompactReinjectMaxFileBytes(value = DEFAULT_CONFIG.postCompactReinjectMaxFileBytes) {
  return assertBoundedInteger(
    value,
    "postCompactReinjectMaxFileBytes",
    MIN_POST_COMPACT_REINJECT_MAX_FILE_BYTES,
    MAX_POST_COMPACT_REINJECT_MAX_FILE_BYTES
  );
}
function normalizePostCompactReinjectExcludeGlobs(value = DEFAULT_CONFIG.postCompactReinjectExcludeGlobs) {
  if (!Array.isArray(value)) {
    throw new Error("compaction-weave: postCompactReinjectExcludeGlobs must be an array of non-empty strings");
  }
  if (value.length > MAX_REINJECT_EXCLUDE_GLOBS) {
    throw new Error(
      `compaction-weave: postCompactReinjectExcludeGlobs may contain at most ${MAX_REINJECT_EXCLUDE_GLOBS} entries`
    );
  }
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== "string") {
      throw new Error(`compaction-weave: postCompactReinjectExcludeGlobs[${i}] must be a non-empty string`);
    }
    if (raw.includes("\0")) {
      throw new Error(`compaction-weave: postCompactReinjectExcludeGlobs[${i}] must not contain NUL bytes`);
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_REINJECT_EXCLUDE_GLOB_CHARS) {
      throw new Error(
        `compaction-weave: postCompactReinjectExcludeGlobs[${i}] trimmed length must be between 1 and ${MAX_REINJECT_EXCLUDE_GLOB_CHARS}`
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return Object.freeze(out);
}
function normalizeWorkspaceOverrideKey(rawKey) {
  if (typeof rawKey !== "string") {
    throw new Error("compaction-weave: postCompactReinjectWorkspaceOverrides keys must be non-empty strings");
  }
  if (rawKey.includes("\0")) {
    throw new Error("compaction-weave: postCompactReinjectWorkspaceOverrides keys must not contain NUL bytes");
  }
  let normalized = rawKey.trim().replace(/[\\/]+/g, "/");
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  if (!normalized || normalized.length > MAX_REINJECT_WORKSPACE_OVERRIDE_KEY_CHARS) {
    throw new Error(
      `compaction-weave: postCompactReinjectWorkspaceOverrides key length must be between 1 and ${MAX_REINJECT_WORKSPACE_OVERRIDE_KEY_CHARS}`
    );
  }
  return normalized;
}
function normalizePostCompactReinjectWorkspaceOverrides(value = DEFAULT_CONFIG.postCompactReinjectWorkspaceOverrides) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("compaction-weave: postCompactReinjectWorkspaceOverrides must be a plain object mapping workspace paths to booleans");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_REINJECT_WORKSPACE_OVERRIDES) {
    throw new Error(
      `compaction-weave: postCompactReinjectWorkspaceOverrides may contain at most ${MAX_REINJECT_WORKSPACE_OVERRIDES} entries`
    );
  }
  const out = {};
  for (const [rawKey, rawVal] of entries) {
    if (typeof rawVal !== "boolean") {
      throw new Error(`compaction-weave: postCompactReinjectWorkspaceOverrides["${rawKey}"] must be a boolean`);
    }
    const key = normalizeWorkspaceOverrideKey(rawKey);
    out[key] = rawVal;
  }
  return Object.freeze(out);
}
function normalizePersistedOutputEnabled(value = DEFAULT_CONFIG.persistedOutputEnabled) {
  return assertBooleanValue(value, "persistedOutputEnabled");
}
function normalizePersistedOutputThresholdChars(value = DEFAULT_CONFIG.persistedOutputThresholdChars) {
  return assertBoundedInteger(
    value,
    "persistedOutputThresholdChars",
    MIN_PERSISTED_OUTPUT_THRESHOLD_CHARS,
    MAX_PERSISTED_OUTPUT_THRESHOLD_CHARS
  );
}
function normalizePersistedOutputHeadChars(value = DEFAULT_CONFIG.persistedOutputHeadChars) {
  return assertBoundedInteger(
    value,
    "persistedOutputHeadChars",
    MIN_PERSISTED_OUTPUT_HEAD_CHARS,
    MAX_PERSISTED_OUTPUT_HEAD_CHARS
  );
}
function normalizePersistedOutputTailChars(value = DEFAULT_CONFIG.persistedOutputTailChars) {
  return assertBoundedInteger(
    value,
    "persistedOutputTailChars",
    MIN_PERSISTED_OUTPUT_TAIL_CHARS,
    MAX_PERSISTED_OUTPUT_TAIL_CHARS
  );
}
function normalizeMicrocompactEnabled(value = DEFAULT_CONFIG.microcompactEnabled) {
  return assertBooleanValue(value, "microcompactEnabled");
}
function normalizeMicrocompactKeepRecentTools(value = DEFAULT_CONFIG.microcompactKeepRecentTools) {
  return assertBoundedInteger(
    value,
    "microcompactKeepRecentTools",
    MIN_MICROCOMPACT_KEEP_RECENT_TOOLS,
    MAX_MICROCOMPACT_KEEP_RECENT_TOOLS
  );
}
function normalizeMicrocompactThresholdChars(value = DEFAULT_CONFIG.microcompactThresholdChars) {
  return assertBoundedInteger(
    value,
    "microcompactThresholdChars",
    MIN_MICROCOMPACT_THRESHOLD_CHARS,
    MAX_MICROCOMPACT_THRESHOLD_CHARS
  );
}
function normalizeMicrocompactHeadChars(value = DEFAULT_CONFIG.microcompactHeadChars) {
  return assertBoundedInteger(
    value,
    "microcompactHeadChars",
    MIN_MICROCOMPACT_HEAD_CHARS,
    MAX_MICROCOMPACT_HEAD_CHARS
  );
}
function normalizeMicrocompactTailChars(value = DEFAULT_CONFIG.microcompactTailChars) {
  return assertBoundedInteger(
    value,
    "microcompactTailChars",
    MIN_MICROCOMPACT_TAIL_CHARS,
    MAX_MICROCOMPACT_TAIL_CHARS
  );
}
function normalizeMicrocompactRepeatedReadMinChars(value = DEFAULT_CONFIG.microcompactRepeatedReadMinChars) {
  return assertBoundedInteger(
    value,
    "microcompactRepeatedReadMinChars",
    MIN_MICROCOMPACT_REPEATED_READ_MIN_CHARS,
    MAX_MICROCOMPACT_REPEATED_READ_MIN_CHARS
  );
}
function normalizeIdleFullSummaryEnabled(value = DEFAULT_CONFIG.idleFullSummaryEnabled) {
  return assertBooleanValue(value, "idleFullSummaryEnabled");
}
function normalizeIdleNonHumanWakeupEnabled(value = DEFAULT_CONFIG.idleNonHumanWakeupEnabled) {
  return assertBooleanValue(value, "idleNonHumanWakeupEnabled");
}
function normalizeSessionMemoryMode(value = DEFAULT_CONFIG.sessionMemoryMode) {
  if (typeof value !== "string" || !SESSION_MEMORY_MODES.includes(value)) {
    throw new Error(`compaction-weave: sessionMemoryMode must be one of ${SESSION_MEMORY_MODES.join(", ")}`);
  }
  return value;
}
function normalizeSessionMemoryEnabled(value = DEFAULT_CONFIG.sessionMemoryEnabled) {
  return assertBooleanValue(value, "sessionMemoryEnabled");
}
function normalizeSessionMemoryMinTokens(value = DEFAULT_CONFIG.sessionMemoryMinTokens) {
  return assertBoundedInteger(
    value,
    "sessionMemoryMinTokens",
    MIN_SESSION_MEMORY_MIN_TOKENS,
    MAX_SESSION_MEMORY_MIN_TOKENS
  );
}
function normalizeSessionMemoryUpdateIntervalTokens(value = DEFAULT_CONFIG.sessionMemoryUpdateIntervalTokens) {
  return assertBoundedInteger(
    value,
    "sessionMemoryUpdateIntervalTokens",
    MIN_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS,
    MAX_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS
  );
}
function normalizeSessionMemoryUpdateIntervalTurns(value = DEFAULT_CONFIG.sessionMemoryUpdateIntervalTurns) {
  return assertBoundedInteger(
    value,
    "sessionMemoryUpdateIntervalTurns",
    MIN_SESSION_MEMORY_UPDATE_INTERVAL_TURNS,
    MAX_SESSION_MEMORY_UPDATE_INTERVAL_TURNS
  );
}
function normalizeSessionMemoryCooldownMs(value = DEFAULT_CONFIG.sessionMemoryCooldownMs) {
  return assertBoundedInteger(
    value,
    "sessionMemoryCooldownMs",
    MIN_SESSION_MEMORY_COOLDOWN_MS,
    MAX_SESSION_MEMORY_COOLDOWN_MS
  );
}
function normalizeSessionMemoryMaxBytes(value = DEFAULT_CONFIG.sessionMemoryMaxBytes) {
  return assertBoundedInteger(
    value,
    "sessionMemoryMaxBytes",
    MIN_SESSION_MEMORY_MAX_BYTES,
    MAX_SESSION_MEMORY_MAX_BYTES
  );
}
function normalizeSessionMemoryMaxCallsPerSession(value = DEFAULT_CONFIG.sessionMemoryMaxCallsPerSession) {
  return assertBoundedInteger(
    value,
    "sessionMemoryMaxCallsPerSession",
    MIN_SESSION_MEMORY_MAX_CALLS_PER_SESSION,
    MAX_SESSION_MEMORY_MAX_CALLS_PER_SESSION
  );
}
function normalizeContextCollapseEnabled(value = DEFAULT_CONFIG.contextCollapseEnabled) {
  return assertBooleanValue(value, "contextCollapseEnabled");
}
function normalizeContextCollapseMinTokens(value = DEFAULT_CONFIG.contextCollapseMinTokens) {
  return assertBoundedInteger(
    value,
    "contextCollapseMinTokens",
    MIN_CONTEXT_COLLAPSE_MIN_TOKENS,
    MAX_CONTEXT_COLLAPSE_MIN_TOKENS
  );
}
function normalizeContextCollapseMaxSpanTokens(value = DEFAULT_CONFIG.contextCollapseMaxSpanTokens) {
  return assertBoundedInteger(
    value,
    "contextCollapseMaxSpanTokens",
    MIN_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS,
    MAX_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS
  );
}
function normalizeContextCollapseKeepRecentTokens(value = DEFAULT_CONFIG.contextCollapseKeepRecentTokens) {
  return assertBoundedInteger(
    value,
    "contextCollapseKeepRecentTokens",
    MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS,
    MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS
  );
}
function normalizeContextCollapseKeepRecentTurns(value = DEFAULT_CONFIG.contextCollapseKeepRecentTurns) {
  return assertBoundedInteger(
    value,
    "contextCollapseKeepRecentTurns",
    MIN_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS,
    MAX_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS
  );
}
function normalizeSnipEnabled(value = DEFAULT_CONFIG.snipEnabled) {
  return assertBooleanValue(value, "snipEnabled");
}
function normalizeSnipKeepRecentTurns(value = DEFAULT_CONFIG.snipKeepRecentTurns) {
  return assertBoundedInteger(
    value,
    "snipKeepRecentTurns",
    MIN_SNIP_KEEP_RECENT_TURNS,
    MAX_SNIP_KEEP_RECENT_TURNS
  );
}
function normalizeSnipKeepRecentTokens(value = DEFAULT_CONFIG.snipKeepRecentTokens) {
  return assertBoundedInteger(
    value,
    "snipKeepRecentTokens",
    MIN_SNIP_KEEP_RECENT_TOKENS,
    MAX_SNIP_KEEP_RECENT_TOKENS
  );
}
function normalizeSnipMinSavingsTokens(value = DEFAULT_CONFIG.snipMinSavingsTokens) {
  return assertBoundedInteger(
    value,
    "snipMinSavingsTokens",
    MIN_SNIP_MIN_SAVINGS_TOKENS,
    MAX_SNIP_MIN_SAVINGS_TOKENS
  );
}
function normalizeSnipMaxSpansPerRescue(value = DEFAULT_CONFIG.snipMaxSpansPerRescue) {
  return assertBoundedInteger(
    value,
    "snipMaxSpansPerRescue",
    MIN_SNIP_MAX_SPANS_PER_RESCUE,
    MAX_SNIP_MAX_SPANS_PER_RESCUE
  );
}
function normalizeArchiveWarnBytes(value = DEFAULT_CONFIG.archiveWarnBytes) {
  if (value === 0) return 0;
  return assertBoundedInteger(value, "archiveWarnBytes", 1, MAX_ARCHIVE_WARN_BYTES);
}
function normalizeMaxVisibleAttachmentBytes(value = DEFAULT_CONFIG.maxVisibleAttachmentBytes) {
  if (value === 0) return 0;
  return assertBoundedInteger(value, "maxVisibleAttachmentBytes", 1, MAX_VISIBLE_ATTACHMENT_BYTES);
}
function normalizeMaxVisibleImages(value = DEFAULT_CONFIG.maxVisibleImages) {
  if (value === 0) return 0;
  return assertBoundedInteger(value, "maxVisibleImages", 1, MAX_VISIBLE_IMAGES);
}
function normalizeIdleCompactionMinutes(value = DEFAULT_CONFIG.idleCompactionMinutes) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_IDLE_COMPACTION_MINUTES) {
    throw new Error(`compaction-weave: idleCompactionMinutes must be an integer between 0 and ${MAX_IDLE_COMPACTION_MINUTES} (0 disables it)`);
  }
  return value;
}
function normalizeSummaryConcurrency(value = DEFAULT_CONFIG.summaryConcurrency) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_SUMMARY_CONCURRENCY || value > MAX_SUMMARY_CONCURRENCY) {
    throw new Error(
      `compaction-weave: summaryConcurrency must be an integer between ${MIN_SUMMARY_CONCURRENCY} and ${MAX_SUMMARY_CONCURRENCY}`
    );
  }
  return value;
}
function normalizeSummaryReasoningEffort(value = DEFAULT_CONFIG.summaryReasoningEffort) {
  if (typeof value !== "string" || !SUMMARY_REASONING_EFFORTS.includes(value)) {
    throw new Error(
      `compaction-weave: summaryReasoningEffort must be one of ${SUMMARY_REASONING_EFFORTS.join(", ")}`
    );
  }
  return value;
}
function normalizeSummaryCjkTokensPerChar(value = DEFAULT_CONFIG.summaryCjkTokensPerChar) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_SUMMARY_CJK_TOKENS_PER_CHAR || value > MAX_SUMMARY_CJK_TOKENS_PER_CHAR) {
    throw new Error(
      `compaction-weave: summaryCjkTokensPerChar must be a finite number between ${MIN_SUMMARY_CJK_TOKENS_PER_CHAR} and ${MAX_SUMMARY_CJK_TOKENS_PER_CHAR}`
    );
  }
  return Math.round(value * 100) / 100;
}
function normalizePressureBreakerAction(value = DEFAULT_CONFIG.pressureBreakerAction) {
  if (typeof value !== "string" || !PRESSURE_BREAKER_ACTIONS.includes(value)) {
    throw new Error(
      `compaction-weave: pressureBreakerAction must be one of ${PRESSURE_BREAKER_ACTIONS.join(", ")}`
    );
  }
  return value;
}
function normalizeAuditExhaustionPolicy(value = DEFAULT_CONFIG.auditExhaustionPolicy) {
  if (typeof value !== "string" || !AUDIT_EXHAUSTION_POLICIES.includes(value)) {
    throw new Error(
      `compaction-weave: auditExhaustionPolicy must be one of ${AUDIT_EXHAUSTION_POLICIES.join(", ")}`
    );
  }
  return value;
}
function normalizeAuditCoverageScope(value = DEFAULT_CONFIG.auditCoverageScope) {
  if (typeof value !== "string" || !AUDIT_COVERAGE_SCOPES.includes(value)) {
    throw new Error(
      `compaction-weave: auditCoverageScope must be one of ${AUDIT_COVERAGE_SCOPES.join(", ")}`
    );
  }
  return value;
}
var MAX_SUMMARIZATION_FALLBACKS = 4;
function normalizeSummarizationFallbacks(value = DEFAULT_CONFIG.summarizationFallbacks, name2 = "summarizationFallbacks") {
  if (value === void 0 || value === null) return Object.freeze([]);
  if (!Array.isArray(value)) {
    throw new Error(`compaction-weave: ${name2} must be an array of { provider, model } objects`);
  }
  if (value.length > MAX_SUMMARIZATION_FALLBACKS) {
    throw new Error(`compaction-weave: ${name2} may contain at most ${MAX_SUMMARIZATION_FALLBACKS} entries`);
  }
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`compaction-weave: ${name2}[${i}] must be a { provider, model } object`);
    }
    for (const key of Object.keys(item)) {
      if (key !== "provider" && key !== "model") {
        throw new Error(`compaction-weave: ${name2}[${i}]: unknown key "${key}"`);
      }
    }
    if (typeof item.provider !== "string" || item.provider.trim().length === 0) {
      throw new Error(`compaction-weave: ${name2}[${i}].provider must be a non-empty string`);
    }
    if (typeof item.model !== "string" || item.model.trim().length === 0) {
      throw new Error(`compaction-weave: ${name2}[${i}].model must be a non-empty string`);
    }
    const provider = item.provider.trim();
    const model = item.model.trim();
    const routeKey = `${provider}/${model}`;
    if (!seen.has(routeKey)) {
      seen.add(routeKey);
      out.push(Object.freeze({ provider, model }));
    }
  }
  return Object.freeze(out);
}
function normalizeExtraReferenceSourceKinds(value = DEFAULT_CONFIG.extraReferenceSourceKinds) {
  if (!Array.isArray(value)) {
    throw new Error("compaction-weave: extraReferenceSourceKinds must be an array of non-empty strings");
  }
  if (value.length > MAX_EXTRA_REFERENCE_SOURCE_KINDS) {
    throw new Error(`compaction-weave: extraReferenceSourceKinds may contain at most ${MAX_EXTRA_REFERENCE_SOURCE_KINDS} entries`);
  }
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new Error(`compaction-weave: extraReferenceSourceKinds[${i}] must be a non-empty string`);
    }
    if (/[<>"'&\u0000-\u001f\u007f-\u009f]/u.test(raw)) {
      throw new Error(`compaction-weave: extraReferenceSourceKinds[${i}] contains XML metacharacters or control characters`);
    }
    const trimmed = raw.trim();
    if (RESERVED_EXTRA_SOURCE_KINDS.has(trimmed)) {
      throw new Error(`compaction-weave: extraReferenceSourceKinds cannot include reserved kind "${trimmed}"`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return Object.freeze(out);
}
function normalizeExtraReferencePrefixes(value = DEFAULT_CONFIG.extraReferencePrefixes) {
  if (!Array.isArray(value)) {
    throw new Error("compaction-weave: extraReferencePrefixes must be an array of non-empty strings");
  }
  if (value.length > MAX_EXTRA_REFERENCE_PREFIXES) {
    throw new Error(`compaction-weave: extraReferencePrefixes may contain at most ${MAX_EXTRA_REFERENCE_PREFIXES} entries`);
  }
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== "string") {
      throw new Error(`compaction-weave: extraReferencePrefixes[${i}] must be a non-empty string`);
    }
    const trimmed = raw.trim();
    if (trimmed.length < MIN_EXTRA_REFERENCE_PREFIX_LENGTH || trimmed.length > MAX_EXTRA_REFERENCE_PREFIX_LENGTH) {
      throw new Error(
        `compaction-weave: extraReferencePrefixes[${i}] trimmed length must be between ${MIN_EXTRA_REFERENCE_PREFIX_LENGTH} and ${MAX_EXTRA_REFERENCE_PREFIX_LENGTH}`
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return Object.freeze(out);
}
function num(value, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  let v = integer ? Math.round(value) : value;
  if (v < min) v = min;
  if (v > max) v = max;
  return v;
}
function bool(value, fallback) {
  if (value === "false") return false;
  if (value === "true") return true;
  return typeof value === "boolean" ? value : fallback;
}
function normalizeMaxTokens(value, fallback) {
  if (value === void 0 || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new Error(`compaction-weave: maxTokens (${String(value)}) must be a positive integer`);
  }
  return Math.min(value, 1e6);
}
function optionalLimit(value, name2, bounds) {
  if (value === void 0 || value === null || value === 0) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`compaction-weave: ${name2} (${String(value)}) must be an integer or null`);
  }
  if (typeof bounds.min === "number" && value < bounds.min) {
    throw new Error(`compaction-weave: ${name2} (${String(value)}) must be an integer >= ${bounds.min}`);
  }
  if (typeof bounds.max === "number" && value > bounds.max) {
    throw new Error(`compaction-weave: ${name2} (${String(value)}) must be an integer <= ${bounds.max}`);
  }
  return value;
}
function str(value, fallback) {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}
function ratio(value, fallback) {
  return num(value, fallback, { min: 0.01, max: 0.99 });
}
function isValidProviderMapKey(key) {
  if (typeof key !== "string" || key.length === 0 || key !== key.trim()) return false;
  if (key.endsWith("/*")) {
    const prefix = key.slice(0, -2);
    return prefix.length > 0 && !prefix.startsWith("/") && !prefix.endsWith("/") && !prefix.includes("*");
  }
  return !key.includes("*") && key.includes("/") && !key.startsWith("/") && !key.endsWith("/");
}
function normalizeWindowFallbackSetting(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`compaction-weave: windowFallback (${String(value)}) must be an integer between ${MIN_WINDOW_FALLBACK} and ${MAX_WINDOW_FALLBACK}`);
  }
  if (value < MIN_WINDOW_FALLBACK || value > MAX_WINDOW_FALLBACK) {
    throw new Error(`compaction-weave: windowFallback (${value}) must be an integer between ${MIN_WINDOW_FALLBACK} and ${MAX_WINDOW_FALLBACK}`);
  }
  return value;
}
function normalizeWindowProviderMapSetting(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("compaction-weave: windowProviderMap must be an object mapping provider/model keys to token integers");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_WINDOW_PROVIDER_MAP_ENTRIES) {
    throw new Error(`compaction-weave: windowProviderMap may contain at most ${MAX_WINDOW_PROVIDER_MAP_ENTRIES} entries`);
  }
  const out = {};
  for (const [k, v] of entries) {
    if (!isValidProviderMapKey(k) || k.length > MAX_WINDOW_PROVIDER_MAP_KEY_CHARS) {
      throw new Error(`compaction-weave: windowProviderMap contains invalid or oversized key "${String(k).slice(0, 48)}"`);
    }
    if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v) || v < MIN_WINDOW_PROVIDER_MAP_TOKENS || v > MAX_WINDOW_PROVIDER_MAP_TOKENS) {
      throw new Error(`compaction-weave: windowProviderMap["${k}"] must be an integer between ${MIN_WINDOW_PROVIDER_MAP_TOKENS} and ${MAX_WINDOW_PROVIDER_MAP_TOKENS}`);
    }
    out[k] = v;
  }
  return Object.freeze(out);
}
function normalizeProviderMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return Object.freeze({});
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidProviderMapKey(k)) continue;
    const n = num(v, NaN, { min: 1, integer: true });
    if (Number.isFinite(n)) out[k] = n;
  }
  return Object.freeze(out);
}
var MODEL_POLICY_KEYS = /* @__PURE__ */ new Set([
  "provider",
  "model",
  "thresholdRatio",
  "minimumReductionRatio",
  "largeWindowSoftCapTokens",
  "headroomTokens",
  "retainRatio",
  "retainTokens",
  "manualRetainRatio",
  "manualRetainTokens",
  "summarizationProvider",
  "summarizationModel",
  "summarizationFallbacks",
  "maxTokens",
  "compactionRetries",
  "maxOverflowRetries",
  "summaryConcurrency",
  "summaryReasoningEffort",
  "summaryCjkTokensPerChar",
  "auditCoverageScope",
  "observationMaskingEnabled",
  "postCompactReinjectEnabled",
  "postCompactReinjectMaxFiles",
  "postCompactReinjectMaxBytes",
  "postCompactReinjectMaxFileBytes",
  "postCompactReinjectExcludeGlobs",
  "postCompactReinjectWorkspaceOverrides",
  "snipEnabled",
  "snipKeepRecentTurns",
  "snipKeepRecentTokens",
  "snipMinSavingsTokens",
  "snipMaxSpansPerRescue"
]);
function assertRatio(name2, value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`compaction-weave: ${name2} must be a number in (0, 1]`);
  }
}
function assertInteger(name2, value, min) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < min) {
    throw new Error(`compaction-weave: ${name2} must be an integer >= ${min}`);
  }
}
function resolveLargeWindowSoftCapTokens(value, name2 = "largeWindowSoftCapTokens") {
  if (value === void 0) return DEFAULT_CONFIG.largeWindowSoftCapTokens;
  if (value === 0) return 0;
  if (!Number.isInteger(value) || value < MIN_LARGE_WINDOW_SOFT_CAP_TOKENS || value > MAX_LARGE_WINDOW_SOFT_CAP_TOKENS) {
    throw new Error(`compaction-weave: ${name2} must be 0 or an integer between ${MIN_LARGE_WINDOW_SOFT_CAP_TOKENS} and ${MAX_LARGE_WINDOW_SOFT_CAP_TOKENS}`);
  }
  return value;
}
function normalizeNullableManualRetainRatio(name2, value) {
  if (value === void 0 || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 0.99) {
    throw new Error(`compaction-weave: ${name2} must be null or a finite number in [0, 0.99]`);
  }
  return value;
}
function normalizeNullableManualRetainTokens(name2, value) {
  if (value === void 0 || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`compaction-weave: ${name2} must be null or a non-negative integer`);
  }
  return value;
}
function normalizeModelPolicies(raw) {
  if (raw === void 0 || raw === null) return Object.freeze([]);
  if (!Array.isArray(raw)) {
    throw new Error("compaction-weave: modelPolicies must be an array");
  }
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    const name2 = `modelPolicies[${index}]`;
    const item = raw[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`compaction-weave: ${name2} must be an object`);
    }
    for (const key2 of Object.keys(item)) {
      if (!MODEL_POLICY_KEYS.has(key2)) {
        throw new Error(`compaction-weave: ${name2}: unknown key "${key2}"`);
      }
    }
    const provider = item.provider;
    const model = item.model;
    if (typeof provider !== "string" || provider.length === 0) {
      throw new Error(`compaction-weave: ${name2}.provider must be a non-empty string`);
    }
    if (typeof model !== "string" || model.length === 0) {
      throw new Error(`compaction-weave: ${name2}.model must be a non-empty string`);
    }
    const key = `${provider}/${model}`;
    if (seen.has(key)) {
      throw new Error(`compaction-weave: duplicate model policy for ${key}`);
    }
    seen.add(key);
    const policy = { provider, model };
    if (item.thresholdRatio !== void 0) {
      assertRatio(`${name2}.thresholdRatio`, item.thresholdRatio);
      policy.thresholdRatio = item.thresholdRatio;
    }
    if (item.largeWindowSoftCapTokens !== void 0) {
      policy.largeWindowSoftCapTokens = resolveLargeWindowSoftCapTokens(item.largeWindowSoftCapTokens, `${name2}.largeWindowSoftCapTokens`);
    }
    if (item.minimumReductionRatio !== void 0) {
      const ratio2 = item.minimumReductionRatio;
      if (!Number.isFinite(ratio2) || ratio2 < MIN_REDUCTION_RATIO || ratio2 > MAX_REDUCTION_RATIO) {
        throw new Error(`compaction-weave: ${name2}.minimumReductionRatio must be a number between ${MIN_REDUCTION_RATIO} and ${MAX_REDUCTION_RATIO}`);
      }
      policy.minimumReductionRatio = ratio2;
    }
    if (item.headroomTokens !== void 0) {
      assertInteger(`${name2}.headroomTokens`, item.headroomTokens, 0);
      policy.headroomTokens = item.headroomTokens;
    }
    if (item.retainRatio !== void 0 && item.retainTokens !== void 0) {
      throw new Error(`compaction-weave: ${name2}: retainRatio and retainTokens are mutually exclusive`);
    }
    if (item.retainRatio !== void 0) {
      assertRatio(`${name2}.retainRatio`, item.retainRatio);
      policy.retainRatio = item.retainRatio;
    }
    if (item.retainTokens !== void 0) {
      assertInteger(`${name2}.retainTokens`, item.retainTokens, 0);
      policy.retainTokens = item.retainTokens;
    }
    if (item.manualRetainRatio !== void 0 && item.manualRetainRatio !== null && item.manualRetainTokens !== void 0 && item.manualRetainTokens !== null) {
      throw new Error(`compaction-weave: ${name2}: manualRetainRatio and manualRetainTokens are mutually exclusive`);
    }
    if (item.manualRetainRatio !== void 0) {
      policy.manualRetainRatio = normalizeNullableManualRetainRatio(`${name2}.manualRetainRatio`, item.manualRetainRatio);
    }
    if (item.manualRetainTokens !== void 0) {
      policy.manualRetainTokens = normalizeNullableManualRetainTokens(`${name2}.manualRetainTokens`, item.manualRetainTokens);
    }
    if (item.maxTokens !== void 0) {
      assertInteger(`${name2}.maxTokens`, item.maxTokens, 1);
      policy.maxTokens = normalizeMaxTokens(item.maxTokens, DEFAULT_CONFIG.maxTokens);
    }
    if (item.compactionRetries !== void 0) {
      assertInteger(`${name2}.compactionRetries`, item.compactionRetries, 0);
      policy.compactionRetries = item.compactionRetries;
    }
    if (item.maxOverflowRetries !== void 0) {
      assertInteger(`${name2}.maxOverflowRetries`, item.maxOverflowRetries, 0);
      policy.maxOverflowRetries = item.maxOverflowRetries;
    }
    if (item.summaryConcurrency !== void 0) {
      policy.summaryConcurrency = normalizeSummaryConcurrency(item.summaryConcurrency);
    }
    if (item.summaryReasoningEffort !== void 0) {
      policy.summaryReasoningEffort = normalizeSummaryReasoningEffort(item.summaryReasoningEffort);
    }
    if (item.summaryCjkTokensPerChar !== void 0) {
      policy.summaryCjkTokensPerChar = normalizeSummaryCjkTokensPerChar(item.summaryCjkTokensPerChar);
    }
    if (item.auditCoverageScope !== void 0) {
      policy.auditCoverageScope = normalizeAuditCoverageScope(item.auditCoverageScope);
    }
    if (item.observationMaskingEnabled !== void 0) {
      policy.observationMaskingEnabled = normalizeObservationMaskingEnabled(item.observationMaskingEnabled);
    }
    if (item.postCompactReinjectEnabled !== void 0) {
      policy.postCompactReinjectEnabled = normalizePostCompactReinjectEnabled(item.postCompactReinjectEnabled);
    }
    if (item.postCompactReinjectMaxFiles !== void 0) {
      policy.postCompactReinjectMaxFiles = normalizePostCompactReinjectMaxFiles(item.postCompactReinjectMaxFiles);
    }
    if (item.postCompactReinjectMaxBytes !== void 0) {
      policy.postCompactReinjectMaxBytes = normalizePostCompactReinjectMaxBytes(item.postCompactReinjectMaxBytes);
    }
    if (item.postCompactReinjectMaxFileBytes !== void 0) {
      policy.postCompactReinjectMaxFileBytes = normalizePostCompactReinjectMaxFileBytes(item.postCompactReinjectMaxFileBytes);
    }
    if (item.postCompactReinjectExcludeGlobs !== void 0) {
      policy.postCompactReinjectExcludeGlobs = normalizePostCompactReinjectExcludeGlobs(item.postCompactReinjectExcludeGlobs);
    }
    if (item.postCompactReinjectWorkspaceOverrides !== void 0) {
      policy.postCompactReinjectWorkspaceOverrides = normalizePostCompactReinjectWorkspaceOverrides(
        item.postCompactReinjectWorkspaceOverrides
      );
    }
    if (item.snipEnabled !== void 0) {
      policy.snipEnabled = normalizeSnipEnabled(item.snipEnabled);
    }
    if (item.snipKeepRecentTurns !== void 0) {
      policy.snipKeepRecentTurns = normalizeSnipKeepRecentTurns(item.snipKeepRecentTurns);
    }
    if (item.snipKeepRecentTokens !== void 0) {
      policy.snipKeepRecentTokens = normalizeSnipKeepRecentTokens(item.snipKeepRecentTokens);
    }
    if (item.snipMinSavingsTokens !== void 0) {
      policy.snipMinSavingsTokens = normalizeSnipMinSavingsTokens(item.snipMinSavingsTokens);
    }
    if (item.snipMaxSpansPerRescue !== void 0) {
      policy.snipMaxSpansPerRescue = normalizeSnipMaxSpansPerRescue(item.snipMaxSpansPerRescue);
    }
    const sumProvider = item.summarizationProvider;
    const sumModel = item.summarizationModel;
    if (sumProvider !== void 0 || sumModel !== void 0) {
      if (typeof sumProvider !== "string" || typeof sumModel !== "string" || sumProvider.length === 0 !== (sumModel.length === 0)) {
        throw new Error(
          `compaction-weave: ${name2}: summarizationProvider and summarizationModel must be set together as an empty or non-empty pair`
        );
      }
      policy.summarizationProvider = sumProvider;
      policy.summarizationModel = sumModel;
    }
    if (item.summarizationFallbacks !== void 0) {
      policy.summarizationFallbacks = normalizeSummarizationFallbacks(
        item.summarizationFallbacks,
        `${name2}.summarizationFallbacks`
      );
    }
    out.push(Object.freeze(policy));
  }
  return Object.freeze(out);
}
function validateModelPolicyRetention(policies, config) {
  if (policies.length === 0) return;
  const baseThreshold = config.thresholdRatio;
  const baseRetainTokens = config.retainTokens === null ? void 0 : config.retainTokens;
  const baseRetainRatio = baseRetainTokens === void 0 ? config.retainRatio : void 0;
  for (let index = 0; index < policies.length; index += 1) {
    const policy = policies[index];
    const name2 = `modelPolicies[${index}]`;
    const thresholdRatio = policy.thresholdRatio ?? baseThreshold;
    let retainRatio;
    let retainTokens;
    if (policy.retainTokens !== void 0) {
      retainTokens = policy.retainTokens;
    } else if (policy.retainRatio !== void 0) {
      retainRatio = policy.retainRatio;
    } else {
      retainTokens = baseRetainTokens;
      retainRatio = baseRetainRatio;
    }
    if (retainTokens !== void 0) continue;
    if (retainRatio !== void 0 && retainRatio >= thresholdRatio) {
      throw new Error(
        `compaction-weave: ${name2}: retainRatio (${retainRatio}) must be less than the resolved thresholdRatio (${thresholdRatio})`
      );
    }
  }
}
function resolveConfig(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const unknown = [];
  for (const key of Object.keys(input)) {
    if (!KNOWN_KEYS.has(key)) unknown.push(key);
  }
  if (input.retainRatio !== void 0 && input.retainTokens !== void 0 && input.retainTokens !== null) {
    throw new Error("compaction-weave: retainRatio and retainTokens are mutually exclusive");
  }
  if (input.manualRetainRatio !== void 0 && input.manualRetainRatio !== null && input.manualRetainTokens !== void 0 && input.manualRetainTokens !== null) {
    throw new Error("compaction-weave: manualRetainRatio and manualRetainTokens are mutually exclusive");
  }
  const modelPolicies = normalizeModelPolicies(input.modelPolicies);
  const config = {
    auto: bool(input.auto, DEFAULT_CONFIG.auto),
    idleCompactionMinutes: normalizeIdleCompactionMinutes(input.idleCompactionMinutes),
    idleCompactionMinTokens: num(input.idleCompactionMinTokens, DEFAULT_CONFIG.idleCompactionMinTokens, { min: 0, integer: true }),
    idleRetainTokens: num(input.idleRetainTokens, DEFAULT_CONFIG.idleRetainTokens, { min: 0, integer: true }),
    proactiveEnabled: bool(input.proactiveEnabled, DEFAULT_CONFIG.proactiveEnabled),
    proactiveMinTokens: num(input.proactiveMinTokens, DEFAULT_CONFIG.proactiveMinTokens, { min: 1024, integer: true }),
    proactiveMinGrowthTokens: num(input.proactiveMinGrowthTokens, DEFAULT_CONFIG.proactiveMinGrowthTokens, { min: 512, integer: true }),
    continuationEnabled: bool(input.continuationEnabled, DEFAULT_CONFIG.continuationEnabled),
    continuationMaxBytes: num(input.continuationMaxBytes, DEFAULT_CONFIG.continuationMaxBytes, { min: 4096, max: 262144, integer: true }),
    continuationMemoryBytes: num(input.continuationMemoryBytes, DEFAULT_CONFIG.continuationMemoryBytes, { min: 2048, max: 24576, integer: true }),
    continuationMaxExtraCalls: num(input.continuationMaxExtraCalls, DEFAULT_CONFIG.continuationMaxExtraCalls, { min: 0, max: 32, integer: true }),
    thresholdRatio: ratio(input.thresholdRatio, DEFAULT_CONFIG.thresholdRatio),
    minimumReductionRatio: num(input.minimumReductionRatio, DEFAULT_CONFIG.minimumReductionRatio, {
      min: MIN_REDUCTION_RATIO,
      max: MAX_REDUCTION_RATIO
    }),
    headroomTokens: num(input.headroomTokens, DEFAULT_CONFIG.headroomTokens, {
      min: 0,
      integer: true
    }),
    minGrowthTokens: num(input.minGrowthTokens, DEFAULT_CONFIG.minGrowthTokens, {
      min: 0,
      integer: true
    }),
    windowFallback: num(input.windowFallback, DEFAULT_CONFIG.windowFallback, {
      min: 1024,
      integer: true
    }),
    windowClampMin: num(input.windowClampMin, DEFAULT_CONFIG.windowClampMin, {
      min: 1024,
      integer: true
    }),
    windowProviderMap: normalizeProviderMap(input.windowProviderMap),
    allowWindowMapAboveAdapter: bool(input.allowWindowMapAboveAdapter, DEFAULT_CONFIG.allowWindowMapAboveAdapter),
    largeWindowSoftCapTokens: resolveLargeWindowSoftCapTokens(input.largeWindowSoftCapTokens),
    summarizationProvider: str(input.summarizationProvider, null),
    summarizationModel: str(input.summarizationModel, null),
    summarizationFallbacks: normalizeSummarizationFallbacks(input.summarizationFallbacks),
    maxTokens: normalizeMaxTokens(input.maxTokens, DEFAULT_CONFIG.maxTokens),
    summaryInputRatio: num(input.summaryInputRatio, DEFAULT_CONFIG.summaryInputRatio, { min: 0.05, max: 1 }),
    summaryInputMaxBytes: num(input.summaryInputMaxBytes, DEFAULT_CONFIG.summaryInputMaxBytes, { min: 4096, max: 16777216, integer: true }),
    summaryCjkTokensPerChar: normalizeSummaryCjkTokensPerChar(input.summaryCjkTokensPerChar),
    // Compatibility placeholder retained for host config normalization & resolveCompactSpec; not used at runtime.
    compactionRetries: num(input.compactionRetries, DEFAULT_CONFIG.compactionRetries, {
      min: 0,
      max: 8,
      integer: true
    }),
    summaryRetryCount: num(input.summaryRetryCount, DEFAULT_CONFIG.summaryRetryCount, {
      min: SUMMARY_RETRY_SETTINGS.summaryRetryCount.min,
      max: SUMMARY_RETRY_SETTINGS.summaryRetryCount.max,
      integer: true
    }),
    summaryRetryDelayMs: num(input.summaryRetryDelayMs, DEFAULT_CONFIG.summaryRetryDelayMs, {
      min: SUMMARY_RETRY_SETTINGS.summaryRetryDelayMs.min,
      max: SUMMARY_RETRY_SETTINGS.summaryRetryDelayMs.max,
      integer: true
    }),
    summaryTimeoutMs: num(input.summaryTimeoutMs, DEFAULT_CONFIG.summaryTimeoutMs, {
      min: SUMMARY_RETRY_SETTINGS.summaryTimeoutMs.min,
      max: SUMMARY_RETRY_SETTINGS.summaryTimeoutMs.max,
      integer: true
    }),
    summaryConcurrency: normalizeSummaryConcurrency(input.summaryConcurrency),
    summaryReasoningEffort: normalizeSummaryReasoningEffort(input.summaryReasoningEffort),
    language: LANGUAGE_OPTIONS.includes(input.language) ? input.language : "auto",
    retainRatio: ratio(input.retainRatio, DEFAULT_CONFIG.retainRatio),
    retainTokens: typeof input.retainTokens === "number" && Number.isFinite(input.retainTokens) ? num(input.retainTokens, null, { min: 0, integer: true }) : null,
    manualRetainRatio: normalizeNullableManualRetainRatio("manualRetainRatio", input.manualRetainRatio),
    manualRetainTokens: normalizeNullableManualRetainTokens("manualRetainTokens", input.manualRetainTokens),
    // 旧配置 0 使用自动预算并记录迁移警告。原话超预算按最旧优先归档；
    // 仍有效的要求独立审计，不能随原话预算被静默删除。
    preserveRecentMessages: optionalLimit(input.preserveRecentMessages ?? DEFAULT_CONFIG.preserveRecentMessages, "preserveRecentMessages", {
      min: 1,
      max: 1e5,
      integer: true
    }),
    preserveRecentUserTokens: optionalLimit(input.preserveRecentUserTokens ?? DEFAULT_CONFIG.preserveRecentUserTokens, "preserveRecentUserTokens", {
      min: 1,
      integer: true
    }),
    maxOverflowRetries: num(input.maxOverflowRetries, DEFAULT_CONFIG.maxOverflowRetries, {
      min: 0,
      max: 8,
      integer: true
    }),
    reactiveStep: num(input.reactiveStep, DEFAULT_CONFIG.reactiveStep, {
      min: 1,
      max: 8,
      integer: true
    }),
    failureThreshold: num(input.failureThreshold, DEFAULT_CONFIG.failureThreshold, {
      min: 1,
      max: 20,
      integer: true
    }),
    pressureBreakerAction: normalizePressureBreakerAction(input.pressureBreakerAction),
    maxSummaryChunks: num(input.maxSummaryChunks, DEFAULT_CONFIG.maxSummaryChunks, { min: 1, max: 128, integer: true }),
    cachePreservePrefix: bool(input.cachePreservePrefix, DEFAULT_CONFIG.cachePreservePrefix),
    cacheMaxCheckpoints: num(input.cacheMaxCheckpoints, DEFAULT_CONFIG.cacheMaxCheckpoints, { min: 1, max: 8, integer: true }),
    cacheMinSavingsTokens: num(input.cacheMinSavingsTokens, DEFAULT_CONFIG.cacheMinSavingsTokens, { min: 1024, integer: true }),
    archiveEnabled: bool(input.archiveEnabled, DEFAULT_CONFIG.archiveEnabled),
    archiveDir: str(input.archiveDir, null),
    archiveWarnBytes: normalizeArchiveWarnBytes(input.archiveWarnBytes),
    maxSearchCacheSessionBytes: num(
      input.maxSearchCacheSessionBytes,
      DEFAULT_CONFIG.maxSearchCacheSessionBytes,
      { min: MIN_MAX_SEARCH_CACHE_SESSION_BYTES, max: MAX_MAX_SEARCH_CACHE_SESSION_BYTES, integer: true }
    ),
    maxVisibleAttachmentBytes: normalizeMaxVisibleAttachmentBytes(input.maxVisibleAttachmentBytes),
    maxVisibleImages: normalizeMaxVisibleImages(input.maxVisibleImages),
    observationMaskingEnabled: bool(input.observationMaskingEnabled, DEFAULT_CONFIG.observationMaskingEnabled),
    observationMaskThresholdChars: num(input.observationMaskThresholdChars, DEFAULT_CONFIG.observationMaskThresholdChars, { min: 128, integer: true }),
    observationMaskHeadChars: num(input.observationMaskHeadChars, DEFAULT_CONFIG.observationMaskHeadChars, { min: 0, max: 4096, integer: true }),
    observationMaskTailChars: num(input.observationMaskTailChars, DEFAULT_CONFIG.observationMaskTailChars, { min: 0, max: 4096, integer: true }),
    auditEnabled: bool(input.auditEnabled, DEFAULT_CONFIG.auditEnabled),
    auditCoverageThreshold: num(
      input.auditCoverageThreshold,
      DEFAULT_CONFIG.auditCoverageThreshold,
      { min: 0, max: 1 }
    ),
    auditBlockOnLoss: bool(input.auditBlockOnLoss, DEFAULT_CONFIG.auditBlockOnLoss),
    auditProvenanceBlock: bool(input.auditProvenanceBlock, DEFAULT_CONFIG.auditProvenanceBlock),
    auditExhaustionPolicy: normalizeAuditExhaustionPolicy(input.auditExhaustionPolicy),
    auditCoverageScope: normalizeAuditCoverageScope(input.auditCoverageScope),
    extraReferenceSourceKinds: normalizeExtraReferenceSourceKinds(input.extraReferenceSourceKinds),
    extraReferencePrefixes: normalizeExtraReferencePrefixes(input.extraReferencePrefixes),
    diskLivenessCheck: bool(input.diskLivenessCheck, DEFAULT_CONFIG.diskLivenessCheck),
    postCompactReinjectEnabled: normalizePostCompactReinjectEnabled(input.postCompactReinjectEnabled),
    postCompactReinjectMaxFiles: normalizePostCompactReinjectMaxFiles(input.postCompactReinjectMaxFiles),
    postCompactReinjectMaxBytes: normalizePostCompactReinjectMaxBytes(input.postCompactReinjectMaxBytes),
    postCompactReinjectMaxFileBytes: normalizePostCompactReinjectMaxFileBytes(input.postCompactReinjectMaxFileBytes),
    postCompactReinjectExcludeGlobs: normalizePostCompactReinjectExcludeGlobs(input.postCompactReinjectExcludeGlobs),
    postCompactReinjectWorkspaceOverrides: normalizePostCompactReinjectWorkspaceOverrides(
      input.postCompactReinjectWorkspaceOverrides
    ),
    persistedOutputEnabled: normalizePersistedOutputEnabled(input.persistedOutputEnabled),
    persistedOutputThresholdChars: normalizePersistedOutputThresholdChars(input.persistedOutputThresholdChars),
    persistedOutputHeadChars: normalizePersistedOutputHeadChars(input.persistedOutputHeadChars),
    persistedOutputTailChars: normalizePersistedOutputTailChars(input.persistedOutputTailChars),
    microcompactEnabled: normalizeMicrocompactEnabled(input.microcompactEnabled),
    microcompactKeepRecentTools: normalizeMicrocompactKeepRecentTools(input.microcompactKeepRecentTools),
    microcompactThresholdChars: normalizeMicrocompactThresholdChars(input.microcompactThresholdChars),
    microcompactHeadChars: normalizeMicrocompactHeadChars(input.microcompactHeadChars),
    microcompactTailChars: normalizeMicrocompactTailChars(input.microcompactTailChars),
    microcompactRepeatedReadMinChars: normalizeMicrocompactRepeatedReadMinChars(input.microcompactRepeatedReadMinChars),
    idleFullSummaryEnabled: normalizeIdleFullSummaryEnabled(input.idleFullSummaryEnabled),
    idleNonHumanWakeupEnabled: normalizeIdleNonHumanWakeupEnabled(input.idleNonHumanWakeupEnabled),
    sessionMemoryMode: input.sessionMemoryMode !== void 0 ? normalizeSessionMemoryMode(input.sessionMemoryMode) : input.sessionMemoryEnabled !== void 0 ? normalizeSessionMemoryEnabled(input.sessionMemoryEnabled) ? "continuous" : "off" : DEFAULT_CONFIG.sessionMemoryMode,
    sessionMemoryEnabled: (() => {
      const legacyProvided = input.sessionMemoryEnabled !== void 0;
      const legacyVal = legacyProvided ? normalizeSessionMemoryEnabled(input.sessionMemoryEnabled) : void 0;
      if (input.sessionMemoryMode !== void 0) {
        return normalizeSessionMemoryMode(input.sessionMemoryMode) !== "off";
      }
      return legacyProvided ? legacyVal : DEFAULT_CONFIG.sessionMemoryEnabled;
    })(),
    sessionMemoryMinTokens: normalizeSessionMemoryMinTokens(input.sessionMemoryMinTokens),
    sessionMemoryUpdateIntervalTokens: normalizeSessionMemoryUpdateIntervalTokens(input.sessionMemoryUpdateIntervalTokens),
    sessionMemoryUpdateIntervalTurns: normalizeSessionMemoryUpdateIntervalTurns(input.sessionMemoryUpdateIntervalTurns),
    sessionMemoryCooldownMs: normalizeSessionMemoryCooldownMs(input.sessionMemoryCooldownMs),
    sessionMemoryMaxBytes: normalizeSessionMemoryMaxBytes(input.sessionMemoryMaxBytes),
    sessionMemoryMaxCallsPerSession: normalizeSessionMemoryMaxCallsPerSession(input.sessionMemoryMaxCallsPerSession),
    contextCollapseEnabled: normalizeContextCollapseEnabled(input.contextCollapseEnabled),
    contextCollapseMinTokens: normalizeContextCollapseMinTokens(input.contextCollapseMinTokens),
    contextCollapseMaxSpanTokens: normalizeContextCollapseMaxSpanTokens(input.contextCollapseMaxSpanTokens),
    contextCollapseKeepRecentTokens: normalizeContextCollapseKeepRecentTokens(input.contextCollapseKeepRecentTokens),
    contextCollapseKeepRecentTurns: normalizeContextCollapseKeepRecentTurns(input.contextCollapseKeepRecentTurns),
    snipEnabled: normalizeSnipEnabled(input.snipEnabled),
    snipKeepRecentTurns: normalizeSnipKeepRecentTurns(input.snipKeepRecentTurns),
    snipKeepRecentTokens: normalizeSnipKeepRecentTokens(input.snipKeepRecentTokens),
    snipMinSavingsTokens: normalizeSnipMinSavingsTokens(input.snipMinSavingsTokens),
    snipMaxSpansPerRescue: normalizeSnipMaxSpansPerRescue(input.snipMaxSpansPerRescue),
    strictHostFingerprints: bool(input.strictHostFingerprints, DEFAULT_CONFIG.strictHostFingerprints),
    debug: bool(input.debug, DEFAULT_CONFIG.debug),
    // 官方按 provider/model 的覆盖策略。这里必须**保留**它（而不是收下就扔），
    // 由 `resolveTargetPolicy` 在解析出真实路由后再合并。
    modelPolicies
  };
  if (config.retainRatio >= config.thresholdRatio) {
    config.retainRatio = Math.min(0.5, config.thresholdRatio * 0.5);
  }
  validateModelPolicyRetention(config.modelPolicies, config);
  const explicitKeys = /* @__PURE__ */ new Set();
  for (const key of EXPLICIT_TRACKED_KEYS) {
    if (input[key] !== void 0) explicitKeys.add(key);
  }
  Object.defineProperty(config, EXPLICIT_CONFIG_KEYS, { value: explicitKeys, enumerable: false });
  return { config: Object.freeze(config), unknown, migrations: ["preserveRecentMessages", "preserveRecentUserTokens"].filter((key) => input[key] === 0).map((key) => `${key}=0 migrated to the automatic recent-quote budget`) };
}
function resolveCompactSpec(policy, contextWindow, reservedCompletionTokens) {
  const messageBudgetTokens = contextWindow - reservedCompletionTokens;
  if (messageBudgetTokens <= 0) {
    throw Object.assign(
      new Error(
        `compaction-weave: contextWindow ${contextWindow} leaves no message budget after reserving ${reservedCompletionTokens} completion tokens`
      ),
      { code: "COMPACTION_INVALID_BUDGET", contextWindow, reservedCompletionTokens }
    );
  }
  const retainTokens = policy.retainTokens ?? Math.floor(messageBudgetTokens * policy.retainRatio);
  const rawHeadroom = policy.headroomTokens;
  const ratioMode = policy.retainTokens === null || policy.retainTokens === void 0;
  const maxHeadroomForBudget = messageBudgetTokens <= 66e3 ? Math.floor(messageBudgetTokens * 0.25) : Math.min(
    Math.floor(messageBudgetTokens * 0.5),
    16500 + Math.floor((messageBudgetTokens - 66e3) * 0.5)
  );
  let effectiveHeadroom = rawHeadroom <= 0 ? 0 : Math.min(rawHeadroom, maxHeadroomForBudget);
  if (ratioMode && messageBudgetTokens - effectiveHeadroom <= retainTokens && Math.floor(contextWindow * policy.thresholdRatio) > retainTokens) {
    effectiveHeadroom = Math.max(0, Math.min(effectiveHeadroom, messageBudgetTokens - retainTokens - 1));
  }
  const pressureBudgetTokens = messageBudgetTokens - effectiveHeadroom;
  const thresholdTokens = Math.floor(
    Math.min(contextWindow * policy.thresholdRatio, pressureBudgetTokens)
  );
  if (retainTokens >= thresholdTokens) {
    throw Object.assign(
      new Error(
        `compaction-weave: retainTokens (${retainTokens}) must be less than threshold tokens ${thresholdTokens}`
      ),
      {
        code: "COMPACTION_RETAIN_EXCEEDS_THRESHOLD",
        contextWindow,
        reservedCompletionTokens,
        retainTokens,
        thresholdTokens
      }
    );
  }
  return {
    contextWindow,
    messageBudgetTokens,
    pressureBudgetTokens,
    thresholdTokens,
    retainTokens,
    maxTokens: policy.maxTokens,
    compactionRetries: policy.compactionRetries,
    maxOverflowRetries: policy.maxOverflowRetries
  };
}
function resolveTargetPolicy(config, provider, model) {
  const policies = config.modelPolicies;
  if (!Array.isArray(policies) || policies.length === 0) return config;
  for (const policy of policies) {
    if (!policy || typeof policy !== "object") continue;
    if (policy.provider !== provider || policy.model !== model) continue;
    const merged = { ...config };
    for (const key of Object.keys(policy)) {
      if (key === "provider" || key === "model") continue;
      if (policy[key] === void 0) continue;
      merged[key] = policy[key];
    }
    if (policy.retainTokens !== void 0) {
      delete merged.retainRatio;
    } else if (policy.retainRatio !== void 0) {
      delete merged.retainTokens;
    }
    if (policy.manualRetainTokens !== void 0 && policy.manualRetainTokens !== null) {
      merged.manualRetainRatio = null;
    } else if (policy.manualRetainRatio !== void 0 && policy.manualRetainRatio !== null) {
      merged.manualRetainTokens = null;
    }
    if (policy.summarizationProvider === "" && policy.summarizationModel === "" && policy.summarizationFallbacks === void 0) {
      merged.summarizationFallbacks = Object.freeze([]);
    }
    const effectiveMode = resolveSessionMemoryMode({
      ...policy.sessionMemoryMode !== void 0 ? { sessionMemoryMode: policy.sessionMemoryMode } : {},
      ...policy.sessionMemoryEnabled !== void 0 ? { sessionMemoryEnabled: policy.sessionMemoryEnabled } : {},
      ...policy.sessionMemoryMode === void 0 && policy.sessionMemoryEnabled === void 0 ? { sessionMemoryMode: merged.sessionMemoryMode, sessionMemoryEnabled: merged.sessionMemoryEnabled } : {}
    });
    merged.sessionMemoryMode = effectiveMode;
    merged.sessionMemoryEnabled = effectiveMode !== "off";
    const explicitKeys = new Set(config?.[EXPLICIT_CONFIG_KEYS] ?? []);
    if (policy[EXPLICIT_CONFIG_KEYS]) {
      for (const key of policy[EXPLICIT_CONFIG_KEYS]) explicitKeys.add(key);
    }
    for (const key of EXPLICIT_TRACKED_KEYS) {
      if (policy[key] !== void 0) explicitKeys.add(key);
    }
    Object.defineProperty(merged, EXPLICIT_CONFIG_KEYS, { value: explicitKeys, enumerable: false });
    return merged;
  }
  return config;
}
var CLAMPED_NUMERIC_BOUNDS = Object.freeze([
  ["continuationMaxBytes", 4096, 262144],
  ["continuationMemoryBytes", 2048, 24576],
  ["continuationMaxExtraCalls", 0, 32],
  ["maxSearchCacheSessionBytes", MIN_MAX_SEARCH_CACHE_SESSION_BYTES, MAX_MAX_SEARCH_CACHE_SESSION_BYTES]
]);
function collectClampedConfigWarnings(raw, resolved) {
  if (!raw || typeof raw !== "object" || !resolved || typeof resolved !== "object") return [];
  const warnings = [];
  for (const [key, min, max] of CLAMPED_NUMERIC_BOUNDS) {
    const requested = raw[key];
    const applied = resolved[key];
    if (typeof requested === "number" && Number.isFinite(requested) && typeof applied === "number" && requested !== applied) {
      warnings.push({ key, requested, applied, min, max });
    }
  }
  return warnings;
}

// lib/window.js
var persistent = /* @__PURE__ */ new Map();
function forgetLockedWindow(sessionId, provider, model) {
  if (typeof sessionId !== "string") return;
  const stable = JSON.stringify([sessionId]);
  const hasRoute = typeof provider === "string" && provider.length > 0 && typeof model === "string" && model.length > 0;
  if (!hasRoute) {
    persistent.delete(stable);
    return;
  }
  const existing = persistent.get(stable);
  if (!existing || typeof existing !== "object") return;
  const rk = keyOf(provider, model);
  if (existing.byRoute && typeof existing.byRoute === "object" && Object.hasOwn(existing.byRoute, rk)) {
    const nextByRoute = { ...existing.byRoute };
    delete nextByRoute[rk];
    const remainingKeys = Object.keys(nextByRoute);
    if (remainingKeys.length === 0 && existing.provider === provider && existing.model === model) {
      persistent.delete(stable);
      return;
    }
    if (existing.provider === provider && existing.model === model && remainingKeys.length > 0) {
      const nextPrimary = nextByRoute[remainingKeys[remainingKeys.length - 1]];
      persistent.set(stable, { ...nextPrimary, byRoute: nextByRoute });
      return;
    }
    persistent.set(stable, { ...existing, byRoute: nextByRoute });
    return;
  }
  if (existing.provider === provider && existing.model === model) {
    persistent.delete(stable);
  }
}
function keyOf(provider, model) {
  return `${provider ?? "?"}/${model ?? "?"}`;
}
function isPositiveFiniteWindow(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
function lookupProviderWindow(providerMap, provider, model) {
  if (!providerMap || typeof providerMap !== "object" || Array.isArray(providerMap)) return null;
  const p = typeof provider === "string" && provider.length > 0 && provider === provider.trim() && !provider.includes("*") ? provider : "";
  if (!p) return null;
  const m = typeof model === "string" && model.length > 0 && model === model.trim() && !model.includes("*") ? model : "";
  if (m) {
    const exactKey = `${p}/${m}`;
    if (Object.hasOwn(providerMap, exactKey) && isPositiveFiniteWindow(providerMap[exactKey])) {
      return { value: providerMap[exactKey], matchKind: "exact" };
    }
  }
  const wildcardKey = `${p}/*`;
  if (Object.hasOwn(providerMap, wildcardKey) && isPositiveFiniteWindow(providerMap[wildcardKey])) {
    return { value: providerMap[wildcardKey], matchKind: "provider-wildcard" };
  }
  return null;
}
function projectLockedWindow({
  previous = null,
  provider = void 0,
  model = void 0,
  adapterWindow = void 0,
  providerMap = null,
  fallback = 2e5,
  clampMin = 65536,
  allowWindowMapAboveAdapter = false
} = {}) {
  const hasRoute = typeof provider === "string" && provider.length > 0 && typeof model === "string" && model.length > 0;
  const matched = lookupProviderWindow(providerMap, provider, model);
  const exactMapped = matched?.matchKind === "exact" ? matched.value : void 0;
  const wildcardMapped = matched?.matchKind === "provider-wildcard" ? matched.value : void 0;
  const overrideAboveAdapter = allowWindowMapAboveAdapter === true && exactMapped !== void 0;
  const validAdapter = isPositiveFiniteWindow(adapterWindow) ? Math.round(adapterWindow) : void 0;
  const source = exactMapped !== void 0 ? "config" : validAdapter !== void 0 ? "adapter" : wildcardMapped !== void 0 ? "config" : "fallback";
  const currentIsTrusted = source === "config" || source === "adapter";
  const fallbackFloor = Math.max(fallback, clampMin);
  const candidate = exactMapped ?? validAdapter ?? wildcardMapped ?? fallbackFloor;
  if (!isPositiveFiniteWindow(candidate)) throw new Error("invalid context window");
  const prevCeiling = isPositiveFiniteWindow(previous?.adapterCeiling) ? Math.round(previous.adapterCeiling) : previous?.source === "adapter" && isPositiveFiniteWindow(previous.window) ? Math.round(previous.window) : void 0;
  const nextAdapterCeiling = validAdapter !== void 0 && prevCeiling !== void 0 ? Math.min(validAdapter, prevCeiling) : validAdapter ?? prevCeiling;
  const safetyValues = [matched?.value, validAdapter, nextAdapterCeiling].filter(isPositiveFiniteWindow);
  const safetyCandidate = overrideAboveAdapter ? exactMapped : safetyValues.length > 0 ? Math.min(...safetyValues) : fallbackFloor;
  let nextEntry;
  const routeFields = hasRoute ? { provider, model } : previous?.provider && previous?.model ? { provider: previous.provider, model: previous.model } : {};
  const exactMappedField = exactMapped === safetyCandidate ? { mappedWindow: exactMapped } : {};
  const wildcardField = exactMapped === void 0 && wildcardMapped !== void 0 ? { wildcardMapped: true } : {};
  const overrideField = overrideAboveAdapter ? { overrideAboveAdapter: true } : {};
  const ceilingField = nextAdapterCeiling !== void 0 ? { adapterCeiling: nextAdapterCeiling } : {};
  if (!previous) {
    nextEntry = {
      window: candidate,
      firstResolved: candidate,
      safetyWindow: safetyCandidate,
      source,
      trusted: currentIsTrusted,
      ...hasRoute ? { provider, model } : {},
      ...exactMappedField,
      ...wildcardField,
      ...overrideField,
      ...ceilingField
    };
  } else if (isUntrustedWindowRecord(previous, fallbackFloor, hasRoute)) {
    if (currentIsTrusted) {
      nextEntry = {
        window: candidate,
        firstResolved: candidate,
        safetyWindow: safetyCandidate,
        source,
        trusted: true,
        ...hasRoute ? { provider, model } : {},
        ...exactMappedField,
        ...wildcardField,
        ...overrideField,
        ...ceilingField
      };
    } else {
      const cappedSafety = nextAdapterCeiling !== void 0 ? Math.min(previous.safetyWindow, nextAdapterCeiling) : previous.safetyWindow;
      const cappedWindow = nextAdapterCeiling !== void 0 ? Math.min(previous.window, nextAdapterCeiling) : previous.window;
      nextEntry = {
        window: cappedWindow,
        firstResolved: previous.firstResolved,
        safetyWindow: cappedSafety,
        source: "fallback",
        trusted: false,
        ...hasRoute ? { provider, model } : {},
        ...ceilingField
      };
    }
  } else if (!currentIsTrusted) {
    if (previous.wildcardMapped === true && wildcardMapped === void 0 && exactMapped === void 0) {
      const relaxedWindow = nextAdapterCeiling !== void 0 ? Math.min(fallbackFloor, nextAdapterCeiling) : fallbackFloor;
      nextEntry = {
        window: relaxedWindow,
        firstResolved: relaxedWindow,
        safetyWindow: relaxedWindow,
        source: "fallback",
        trusted: false,
        ...routeFields,
        ...ceilingField
      };
    } else if (previous.overrideAboveAdapter === true && !overrideAboveAdapter) {
      const clamped = nextAdapterCeiling !== void 0 ? nextAdapterCeiling : fallbackFloor;
      nextEntry = {
        window: clamped,
        firstResolved: clamped,
        safetyWindow: clamped,
        source: nextAdapterCeiling !== void 0 ? "locked" : "fallback",
        trusted: nextAdapterCeiling !== void 0,
        ...routeFields,
        ...ceilingField
      };
    } else {
      nextEntry = {
        window: previous.window,
        firstResolved: previous.firstResolved,
        safetyWindow: previous.safetyWindow,
        source: previous.source === "config" && previous.mappedWindow == null ? "config" : "locked",
        trusted: true,
        ...routeFields,
        ...previous.mappedWindow != null ? { mappedWindow: previous.mappedWindow } : {},
        ...previous.wildcardMapped === true ? { wildcardMapped: true } : {},
        ...previous.overrideAboveAdapter === true ? { overrideAboveAdapter: true } : {},
        ...ceilingField
      };
    }
  } else {
    const hasLegacyCeilingRisk = previous.mappedWindow == null && previous.adapterCeiling == null && isPositiveFiniteWindow(previous.safetyWindow) && isPositiveFiniteWindow(previous.window) && previous.safetyWindow < previous.window && validAdapter === void 0;
    const overrideChanged = Boolean(previous.overrideAboveAdapter) !== overrideAboveAdapter;
    const wildcardRemoved = previous.wildcardMapped === true && wildcardMapped === void 0 && exactMapped === void 0;
    const exactMapChanged = !hasLegacyCeilingRisk && (overrideChanged || exactMapped !== void 0 && (previous.wildcardMapped || previous.mappedWindow !== exactMappedField.mappedWindow) || exactMapped === void 0 && (previous.mappedWindow != null || previous.source === "config"));
    if (wildcardRemoved) {
      nextEntry = {
        window: candidate,
        firstResolved: candidate,
        safetyWindow: safetyCandidate,
        source,
        trusted: currentIsTrusted,
        ...routeFields,
        ...exactMappedField,
        ...overrideField,
        ...ceilingField
      };
    } else if (exactMapChanged) {
      const nextWindow = overrideAboveAdapter ? exactMapped : previous.overrideAboveAdapter === true ? safetyCandidate : Math.max(previous.window, safetyCandidate);
      nextEntry = {
        window: nextWindow,
        firstResolved: nextWindow,
        safetyWindow: safetyCandidate,
        source: "locked",
        trusted: true,
        ...routeFields,
        ...exactMappedField,
        ...wildcardField,
        ...overrideField,
        ...ceilingField
      };
    } else {
      nextEntry = {
        window: previous.window,
        firstResolved: previous.firstResolved,
        safetyWindow: Math.min(previous.safetyWindow, safetyCandidate),
        source: "locked",
        trusted: true,
        ...routeFields,
        ...hasLegacyCeilingRisk ? {} : exactMappedField,
        ...wildcardField,
        ...overrideField,
        ...ceilingField
      };
    }
  }
  return { entry: nextEntry, matched, fallbackFloor };
}
function resolveScaledReservedCompletionTokens({ safetyWindow, adapterWindow, rawReserved, matchedMap }) {
  if (matchedMap?.value !== safetyWindow || !Number.isFinite(safetyWindow) || safetyWindow <= 0 || !Number.isFinite(adapterWindow) || adapterWindow <= safetyWindow || adapterWindow <= rawReserved || !Number.isFinite(rawReserved) || rawReserved <= 0) {
    return rawReserved;
  }
  let scaled;
  if (Number.isSafeInteger(rawReserved) && Number.isSafeInteger(safetyWindow) && Number.isSafeInteger(adapterWindow)) {
    const product = rawReserved * safetyWindow;
    scaled = Number.isSafeInteger(product) ? Math.floor(product / adapterWindow) : Number(BigInt(rawReserved) * BigInt(safetyWindow) / BigInt(adapterWindow));
  } else {
    scaled = Math.floor(rawReserved / adapterWindow * safetyWindow);
  }
  return Math.min(rawReserved, Math.max(0, scaled), Math.max(0, safetyWindow - 1));
}
function resolveEffectiveCompactSpec({ policy, safetyWindow, adapterWindow, rawReserved, matchedMap, windowSource }) {
  const hardReserved = resolveScaledReservedCompletionTokens({ safetyWindow, adapterWindow, rawReserved, matchedMap });
  const hardSpec = {
    ...resolveCompactSpec(policy, safetyWindow, hardReserved),
    workingWindow: safetyWindow,
    largeWindowSoftCapApplied: false
  };
  const workingWindow = policy.largeWindowSoftCapTokens ?? DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS;
  if (windowSource === "config" || matchedMap || !Number.isInteger(workingWindow) || workingWindow <= 0 || safetyWindow < LARGE_WINDOW_THRESHOLD_TOKENS || safetyWindow <= workingWindow) return hardSpec;
  const workingReserved = resolveScaledReservedCompletionTokens({
    safetyWindow: workingWindow,
    adapterWindow: safetyWindow,
    rawReserved,
    matchedMap: { value: workingWindow, matchKind: "soft-cap" }
  });
  try {
    const softSpec = resolveCompactSpec(policy, workingWindow, workingReserved);
    if (softSpec.thresholdTokens >= hardSpec.thresholdTokens) return hardSpec;
    return {
      ...hardSpec,
      pressureBudgetTokens: softSpec.pressureBudgetTokens,
      thresholdTokens: softSpec.thresholdTokens,
      retainTokens: softSpec.retainTokens,
      workingWindow,
      largeWindowSoftCapApplied: true
    };
  } catch (error) {
    if (error.code === "COMPACTION_RETAIN_EXCEEDS_THRESHOLD") return hardSpec;
    throw error;
  }
}
function evaluateWindowBudgetGuard({
  provider = null,
  model = null,
  liveAdapterWindow = null,
  adapterWindow = null,
  rawReserved = null,
  effectiveFallback = null,
  clampMin = 65536,
  effectiveMap = null,
  lockedEntry = null,
  allowWindowMapAboveAdapter = false
} = {}) {
  if (typeof rawReserved !== "number" || !Number.isFinite(rawReserved) || rawReserved < 0) {
    return null;
  }
  const validAdapter = isPositiveFiniteWindow(liveAdapterWindow) ? Math.round(liveAdapterWindow) : isPositiveFiniteWindow(adapterWindow) ? Math.round(adapterWindow) : void 0;
  const safeClampMin = isPositiveFiniteWindow(clampMin) ? Math.round(clampMin) : 65536;
  const fallbackNum = isPositiveFiniteWindow(effectiveFallback) ? Math.round(effectiveFallback) : 2e5;
  const previous = lockedEntry && typeof lockedEntry === "object" ? lockedEntry : null;
  const { entry, matched, fallbackFloor } = projectLockedWindow({
    previous,
    provider: provider ?? void 0,
    model: model ?? void 0,
    adapterWindow: validAdapter,
    providerMap: effectiveMap,
    fallback: fallbackNum,
    clampMin: safeClampMin,
    allowWindowMapAboveAdapter: allowWindowMapAboveAdapter === true
  });
  const windowUsed = isPositiveFiniteWindow(entry?.safetyWindow) ? Math.round(entry.safetyWindow) : null;
  if (!isPositiveFiniteWindow(windowUsed)) {
    return null;
  }
  const matchedKey = matched ? matched.matchKind === "exact" ? `${provider}/${model}` : `${provider}/*` : null;
  const effectiveReserved = resolveScaledReservedCompletionTokens({
    safetyWindow: windowUsed,
    adapterWindow: validAdapter,
    rawReserved,
    matchedMap: matched
  });
  const scaled = effectiveReserved !== rawReserved;
  const targetKind = matched ? "map" : validAdapter !== void 0 ? "adapter" : "fallback";
  return {
    targetKind,
    matchedKey,
    matchedValue: matched ? matched.value : null,
    window: windowUsed,
    fallbackFloor,
    fallbackBudget: fallbackFloor - rawReserved,
    rawReserved,
    effectiveReserved,
    scaled,
    effectiveBudget: windowUsed - effectiveReserved
  };
}
function isPollutedWindowRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  if (rec.source === "fallback" || rec.trusted === false) return true;
  return rec.provider === void 0 && rec.model === void 0 && rec.byRoute === void 0 && rec.trusted === void 0 && rec.safetyWindow === 2e5 && (rec.source === "fallback" || rec.source === "locked");
}
function isUntrustedWindowRecord(rec, fallbackFloor, hasRoute) {
  if (!rec || typeof rec !== "object") return false;
  if (rec.source === "fallback" || rec.trusted === false) return true;
  return Boolean(
    hasRoute && rec.provider === void 0 && rec.model === void 0 && rec.byRoute === void 0 && rec.trusted === void 0 && (rec.safetyWindow === fallbackFloor || rec.safetyWindow === 2e5) && (rec.source === "fallback" || rec.source === "locked")
  );
}
function extractRouteRecord(stored, provider, model) {
  if (!stored || typeof stored !== "object") return void 0;
  const hasRoute = typeof provider === "string" && provider.length > 0 && typeof model === "string" && model.length > 0;
  if (!hasRoute) return stored;
  const rk = keyOf(provider, model);
  if (stored.byRoute && typeof stored.byRoute === "object") {
    if (Object.hasOwn(stored.byRoute, rk)) return stored.byRoute[rk];
    if (typeof stored.provider === "string" && stored.provider.length > 0 && typeof stored.model === "string" && stored.model.length > 0) {
      return stored.provider === provider && stored.model === model ? stored : void 0;
    }
    return stored.provider === void 0 && stored.model === void 0 ? stored : void 0;
  }
  if (typeof stored.provider === "string" && stored.provider.length > 0 && typeof stored.model === "string" && stored.model.length > 0) {
    return stored.provider === provider && stored.model === model ? stored : void 0;
  }
  return stored;
}
function resolveLockedRouteWindow(stored, provider, model) {
  const entry = extractRouteRecord(stored, provider, model);
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.safetyWindow === "number" && Number.isFinite(entry.safetyWindow) && entry.safetyWindow > 0) {
    return entry;
  }
  return null;
}

// lib/collections.js
function setBoundedMap(map, key, value, maxSize = 512) {
  if (!map) return;
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    map.delete(map.keys().next().value);
  }
}
function addBoundedSet(set, key, maxSize = 512) {
  if (!set) return;
  set.delete(key);
  set.add(key);
  while (set.size > maxSize) {
    set.delete(set.values().next().value);
  }
}

// lib/state.js
var STALE_UNPARSEABLE_LOCK_MS = 5e3;
var STALE_FOREIGN_WORKER_LOCK_MS = 3e4;
var RESUMABLE_VERSION = 1;
var RESUMABLE_STATUSES = /* @__PURE__ */ new Set(["running", "paused", "interrupted", "paused_budget", "paused_failure"]);
var SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,80}$/;
var SAFE_DIAGNOSTIC_ID_RE = /^[A-Za-z0-9_.-]{1,120}$/;
var SAFE_TRIGGER_RE = /^[A-Za-z0-9_.-]{1,64}$/;
var SHA256_RE = /^[a-f0-9]{64}$/;
function normalizeFailureCode(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SAFE_CODE_RE.test(trimmed) ? trimmed : null;
}
function normalizeDiagnosticId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SAFE_DIAGNOSTIC_ID_RE.test(trimmed) ? trimmed : null;
}
function normalizeDiagnosticPath(value) {
  if (typeof value !== "string") return null;
  if (/[\r\n]/.test(value)) return null;
  const cleaned = redactCredentials(value, {
    pemReplacement: "[redacted-private-key]",
    tokenReplacement: "[redacted]"
  }).trim();
  if (!cleaned || cleaned.length > 512) return null;
  return cleaned;
}
function normalizeBreakerFields(data) {
  return {
    ...data,
    breakerBypassed: data?.breakerBypassed === true,
    lastFailureCode: normalizeFailureCode(data?.lastFailureCode),
    lastDiagnosticId: normalizeDiagnosticId(data?.lastDiagnosticId),
    lastDiagnosticPath: normalizeDiagnosticPath(data?.lastDiagnosticPath)
  };
}
function clearBreakerState(state = {}) {
  const base = isPlainObject(state) ? { ...state } : {};
  delete base.lastFailureCode;
  delete base.lastFailureAt;
  delete base.lastDiagnosticId;
  delete base.lastDiagnosticPath;
  delete base.bypassed;
  delete base.bypassedAt;
  return {
    ...base,
    failures: 0,
    stopped: false,
    breakerBypassed: false
  };
}
function publicBreakerSummary(state, pressureBreakerAction = "confirm") {
  return {
    stopped: Boolean(state?.stopped),
    failures: Number.isSafeInteger(state?.failures) && state.failures >= 0 ? state.failures : 0,
    breakerBypassed: state?.breakerBypassed === true,
    pressureBreakerAction: typeof pressureBreakerAction === "string" && pressureBreakerAction ? pressureBreakerAction : "confirm",
    lastFailureCode: normalizeFailureCode(state?.lastFailureCode),
    lastDiagnosticId: normalizeDiagnosticId(state?.lastDiagnosticId),
    lastDiagnosticPath: normalizeDiagnosticPath(state?.lastDiagnosticPath)
  };
}
function sanitizeErrorMessage(value, maxLen = 320) {
  if (value === null || value === void 0) return null;
  if (typeof value !== "string") return null;
  const cleaned = redactCredentials(value, {
    pemReplacement: "[redacted-private-key]",
    tokenReplacement: "[redacted]"
  }).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}\u2026` : cleaned;
}
function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function validateNonNegIntArray(raw, { unique = false, maxLen = 2e5 } = {}) {
  if (!Array.isArray(raw) || raw.length > maxLen) return null;
  const out = [];
  const seen = unique ? /* @__PURE__ */ new Set() : null;
  for (const item of raw) {
    if (!Number.isSafeInteger(item) || item < 0) return null;
    if (seen) {
      if (seen.has(item)) return null;
      seen.add(item);
    }
    out.push(item);
  }
  return out;
}
function cloneSafeMeta(raw) {
  if (raw === null || raw === void 0) return null;
  if (!isPlainObject(raw)) return void 0;
  try {
    const json = JSON.stringify(raw);
    if (!json || Buffer.byteLength(json, "utf8") > 16384) return void 0;
    const parsed = JSON.parse(json);
    return isPlainObject(parsed) ? parsed : void 0;
  } catch {
    return void 0;
  }
}
function validateResumableCompaction(raw) {
  try {
    if (!isPlainObject(raw) || raw.version !== RESUMABLE_VERSION) return null;
    if (typeof raw.jobId !== "string") return null;
    const jobId = raw.jobId.trim();
    if (!jobId || jobId.length > 160) return null;
    if (typeof raw.trigger !== "string") return null;
    const trigger = raw.trigger.trim();
    if (!SAFE_TRIGGER_RE.test(trigger)) return null;
    if (typeof raw.status !== "string" || !RESUMABLE_STATUSES.has(raw.status)) return null;
    let interruptReason = null;
    if (raw.interruptReason !== null && raw.interruptReason !== void 0 && raw.interruptReason !== "") {
      if (typeof raw.interruptReason !== "string" || raw.interruptReason.trim().length > 80) return null;
      interruptReason = raw.interruptReason.trim();
    }
    if (typeof raw.createdAt !== "string" || !raw.createdAt.trim() || raw.createdAt.length > 64) return null;
    if (typeof raw.updatedAt !== "string" || !raw.updatedAt.trim() || raw.updatedAt.length > 64) return null;
    const remainingSeqs = validateNonNegIntArray(raw.remainingSeqs, { unique: true, maxLen: 2e5 });
    if (!remainingSeqs) return null;
    let remainingSourceSha256 = null;
    if (raw.remainingSourceSha256 !== null && raw.remainingSourceSha256 !== void 0) {
      if (typeof raw.remainingSourceSha256 !== "string" || !SHA256_RE.test(raw.remainingSourceSha256)) return null;
      remainingSourceSha256 = raw.remainingSourceSha256;
    }
    const intFields = ["initialTotalNodes", "completedNodes", "completedChunks", "waveCount", "consecutiveFailures"];
    const ints = {};
    for (const key of intFields) {
      const v = raw[key];
      if (!Number.isSafeInteger(v) || v < 0) return null;
      ints[key] = v;
    }
    const initialTotalTokens = raw.initialTotalTokens;
    const completedTokens = raw.completedTokens;
    if (typeof initialTotalTokens !== "number" || !Number.isFinite(initialTotalTokens) || initialTotalTokens < 0 || typeof completedTokens !== "number" || !Number.isFinite(completedTokens) || completedTokens < 0) {
      return null;
    }
    const batchCheckpointSeqs = raw.batchCheckpointSeqs === void 0 ? [] : validateNonNegIntArray(raw.batchCheckpointSeqs, { unique: false, maxLen: 4096 });
    if (!batchCheckpointSeqs) return null;
    if (typeof raw.allowForeignFallback !== "boolean") return null;
    const checkpointMeta = cloneSafeMeta(raw.checkpointMeta);
    if (checkpointMeta === void 0) return null;
    let originalBackupId = null;
    if (raw.originalBackupId !== null && raw.originalBackupId !== void 0 && raw.originalBackupId !== "") {
      if (typeof raw.originalBackupId !== "string" || raw.originalBackupId.trim().length > 160) return null;
      originalBackupId = raw.originalBackupId.trim();
    }
    let lastErrorCode = null;
    if (raw.lastErrorCode !== null && raw.lastErrorCode !== void 0 && raw.lastErrorCode !== "") {
      if (typeof raw.lastErrorCode !== "string" || !SAFE_CODE_RE.test(raw.lastErrorCode.trim())) return null;
      lastErrorCode = raw.lastErrorCode.trim();
    }
    const lastErrorMessage = sanitizeErrorMessage(raw.lastErrorMessage, 320);
    let focusInstruction = null;
    if (raw.focusInstruction !== null && raw.focusInstruction !== void 0 && raw.focusInstruction !== "") {
      if (typeof raw.focusInstruction !== "string") return null;
      const trimmedFocus = raw.focusInstruction.trim();
      if (trimmedFocus.length > 500) return null;
      focusInstruction = trimmedFocus || null;
    }
    const softenCoverageForFocus = raw.softenCoverageForFocus === true;
    const pauseAutoResume = raw.pauseAutoResume === true;
    return {
      version: RESUMABLE_VERSION,
      jobId,
      trigger,
      status: raw.status,
      interruptReason,
      createdAt: raw.createdAt.trim(),
      updatedAt: raw.updatedAt.trim(),
      remainingSeqs,
      remainingSourceSha256,
      initialTotalNodes: ints.initialTotalNodes,
      completedNodes: ints.completedNodes,
      initialTotalTokens,
      completedTokens,
      completedChunks: ints.completedChunks,
      waveCount: ints.waveCount,
      batchCheckpointSeqs,
      allowForeignFallback: raw.allowForeignFallback,
      checkpointMeta,
      originalBackupId,
      consecutiveFailures: ints.consecutiveFailures,
      lastErrorCode,
      lastErrorMessage,
      focusInstruction,
      softenCoverageForFocus,
      pauseAutoResume
    };
  } catch {
    return null;
  }
}
function hasOrphanedPending(state) {
  return state?.continuationPending !== void 0 && !validateResumableCompaction(state.resumableCompaction);
}
function assertRetryAllowed(state) {
  if (hasOrphanedPending(state)) {
    throw Object.assign(new Error("Resume or discard the orphaned checkpoint before retrying compaction."), {
      code: "ORPHAN_PENDING_CONFIRMATION_REQUIRED"
    });
  }
}
function clearResumableCompaction(store, sessionId) {
  if (!store || typeof store.read !== "function" || typeof store.update !== "function" || typeof sessionId !== "string" || !sessionId) {
    return false;
  }
  const current = store.read(sessionId);
  if (!Object.hasOwn(current, "resumableCompaction") || current.resumableCompaction === void 0) {
    return false;
  }
  let removed = false;
  store.update(sessionId, (state) => {
    if (!Object.hasOwn(state, "resumableCompaction") || state.resumableCompaction === void 0) {
      return state;
    }
    removed = true;
    const next = { ...state };
    delete next.resumableCompaction;
    return next;
  });
  return removed;
}
function publicResumableSummary(job, { stopped = false, failureThreshold = 3 } = {}) {
  const valid = validateResumableCompaction(job);
  if (!valid || valid.status === "running") return null;
  const remainingNodes = valid.remainingSeqs.length;
  const remainingTokens = Math.max(0, valid.initialTotalTokens - valid.completedTokens);
  const cap = remainingNodes > 0 ? 99 : 100;
  let overallPercent = 0;
  if (valid.initialTotalTokens > 0) {
    overallPercent = Math.max(0, Math.min(cap, Math.round(valid.completedTokens / valid.initialTotalTokens * 100)));
  } else if (valid.initialTotalNodes > 0) {
    overallPercent = Math.max(0, Math.min(cap, Math.round(valid.completedNodes / valid.initialTotalNodes * 100)));
  }
  const limit = Number.isInteger(failureThreshold) && failureThreshold >= 1 ? failureThreshold : 3;
  const canAutoResume = valid.trigger !== "migration" && valid.status === "interrupted" && valid.pauseAutoResume !== true && valid.consecutiveFailures < limit && !stopped;
  return {
    jobId: valid.jobId,
    trigger: valid.trigger,
    status: valid.status,
    interruptReason: valid.interruptReason,
    overallPercent,
    completedChunks: valid.completedChunks,
    remainingNodes,
    remainingTokens,
    initialTotalTokens: valid.initialTotalTokens,
    completedTokens: valid.completedTokens,
    updatedAt: valid.updatedAt,
    canAutoResume,
    lastErrorCode: valid.lastErrorCode,
    lastErrorMessage: sanitizeErrorMessage(valid.lastErrorMessage, 240)
  };
}
function resolvePendingStatusState({ loaded, errorCode } = {}) {
  if (!loaded) return { verificationState: "unverified_unloaded", sourceChanged: false, lastErrorCode: null };
  if (!errorCode) return { verificationState: "verified_valid", sourceChanged: false, lastErrorCode: null };
  if (errorCode === "CONTINUATION_PENDING_RANGE") {
    return { verificationState: "range_conflict", sourceChanged: false, lastErrorCode: errorCode };
  }
  const invalid = errorCode === "CONTINUATION_PENDING_INVALID";
  return {
    verificationState: invalid ? "invalid" : "source_changed",
    sourceChanged: true,
    lastErrorCode: invalid ? errorCode : "CONTINUATION_PENDING_SOURCE_CHANGED"
  };
}
function publicOrphanedPendingSummary(sessionState, {
  verificationState = "unverified_unloaded",
  sourceChanged = false,
  lastErrorCode = null,
  lastErrorMessage = null
} = resolvePendingStatusState()) {
  const pending = sessionState?.continuationPending;
  if (pending === void 0) return null;
  const seqs = Array.isArray(pending?.seqs) ? pending.seqs.filter((seq) => Number.isSafeInteger(seq) && seq >= 0) : [];
  const rawId = typeof pending?.id === "string" ? pending.id.trim() : "";
  const jobId = /^[A-Za-z0-9_.:-]{1,120}$/.test(rawId) ? rawId : "orphaned-pending";
  const minSeq = seqs.reduce((min, seq) => Math.min(min, seq), Infinity);
  const maxSeq = seqs.reduce((max, seq) => Math.max(max, seq), -Infinity);
  return {
    jobId,
    trigger: "pressure",
    status: "paused_failure",
    interruptReason: sourceChanged ? "source_changed" : "orphaned_pending",
    overallPercent: 0,
    completedChunks: 0,
    remainingNodes: seqs.length,
    remainingTokens: null,
    initialTotalTokens: null,
    completedTokens: null,
    updatedAt: null,
    canAutoResume: false,
    verificationState,
    lastErrorCode,
    lastErrorMessage: sanitizeErrorMessage(lastErrorMessage, 240),
    sourceChanged,
    orphanedPending: true,
    // Source verification alone cannot establish that the writer and journal are clear.
    discardOnly: true,
    ...seqs.length ? { seqRange: [minSeq, maxSeq] } : {}
  };
}
var ACTIVE_LOCK_TOKENS = globalThis[/* @__PURE__ */ Symbol.for("compaction-weave.activeLockTokens")] ??= /* @__PURE__ */ new Set();
function sameFileIdentity(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}
function inspectStaleLockAction(lockPath) {
  let stat6;
  let raw;
  try {
    stat6 = statSync(lockPath, { bigint: true });
    raw = readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { action: "retry", stat: null };
    return { action: "locked", stat: null };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (isPlainObject(parsed) && parsed.released === true) {
    return { action: "unlink", stat: stat6 };
  }
  const validSchema = isPlainObject(parsed) && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 && (parsed.threadId === void 0 || Number.isSafeInteger(parsed.threadId) && parsed.threadId >= 0) && (parsed.at === void 0 || typeof parsed.at === "string" && Number.isFinite(Date.parse(parsed.at))) && (parsed.token === void 0 || typeof parsed.token === "string" && parsed.token.length > 0);
  if (!validSchema) {
    const ageMs = Date.now() - Number(stat6.mtimeMs);
    return { action: Number.isFinite(ageMs) && ageMs >= STALE_UNPARSEABLE_LOCK_MS ? "unlink" : "locked", stat: stat6 };
  }
  if (parsed.pid === process.pid) {
    if (parsed.threadId === threadId && typeof parsed.token === "string" && parsed.token.length > 0) {
      return { action: ACTIVE_LOCK_TOKENS.has(parsed.token) ? "locked" : "unlink", stat: stat6 };
    }
    const mtimeAgeMs = Date.now() - Number(stat6.mtimeMs);
    const parsedAtMs = typeof parsed.at === "string" ? Date.parse(parsed.at) : Number.NaN;
    const parsedAgeMs = Number.isFinite(parsedAtMs) ? Date.now() - parsedAtMs : Number.NaN;
    const ageMs = Number.isFinite(mtimeAgeMs) && Number.isFinite(parsedAgeMs) ? Math.max(mtimeAgeMs, parsedAgeMs) : Number.isFinite(mtimeAgeMs) ? mtimeAgeMs : parsedAgeMs;
    return { action: Number.isFinite(ageMs) && ageMs >= STALE_FOREIGN_WORKER_LOCK_MS ? "unlink" : "locked", stat: stat6 };
  }
  try {
    process.kill(parsed.pid, 0);
    return { action: "locked", stat: stat6 };
  } catch (error) {
    if (error?.code === "ESRCH") return { action: "unlink", stat: stat6 };
    return { action: "locked", stat: stat6 };
  }
}
function reclaimStaleFile(targetPath, expectedStat, makeLockedError) {
  try {
    const preStat = statSync(targetPath, { bigint: true });
    if (!sameFileIdentity(preStat, expectedStat)) {
      throw makeLockedError(new Error("lock file identity changed before stale reclaim"));
    }
  } catch (error) {
    if (error?.code === "ENOENT") return;
    if (error?.code === "STATE_LOCKED") throw error;
    throw makeLockedError(error);
  }
  const staleTmp = `${targetPath}.dead.${process.pid}.${randomUUID()}`;
  try {
    renameSync2(targetPath, staleTmp);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    if (error?.code === "EBUSY") throw makeLockedError(error);
    throw makeLockedError(error);
  }
  try {
    const movedStat = statSync(staleTmp, { bigint: true });
    if (!sameFileIdentity(movedStat, expectedStat)) {
      if (!existsSync(targetPath)) {
        try {
          renameSync2(staleTmp, targetPath);
        } catch {
        }
      }
      throw makeLockedError(new Error("lock file identity changed during stale reclaim"));
    }
    unlinkSync(staleTmp);
  } catch (error) {
    if (error?.code === "STATE_LOCKED") throw error;
    if (error?.code !== "ENOENT") throw makeLockedError(error);
  }
}
function releaseOwnedLock(targetPath, fd, token, ownerStat) {
  try {
    if (fd !== void 0) {
      try {
        closeSync(fd);
      } catch {
      }
    }
    let unlinked = false;
    try {
      const curStat = statSync(targetPath, { bigint: true });
      if (!sameFileIdentity(curStat, ownerStat)) return;
      unlinkSync(targetPath);
      unlinked = true;
    } catch (unlinkErr) {
      if (unlinkErr?.code === "ENOENT") return;
    }
    if (!unlinked) {
      let markFd;
      try {
        markFd = openSync(targetPath, "r+");
        if (sameFileIdentity(fstatSync(markFd, { bigint: true }), ownerStat)) {
          ftruncateSync(markFd, 0);
          writeSync(markFd, JSON.stringify({ released: true, pid: process.pid, token, at: (/* @__PURE__ */ new Date()).toISOString() }), 0, "utf8");
        }
      } catch {
      } finally {
        if (markFd !== void 0) {
          try {
            closeSync(markFd);
          } catch {
          }
        }
      }
    }
  } finally {
    if (token) ACTIVE_LOCK_TOKENS.delete(token);
  }
}
function withExclusiveFileLock(lock, fn, { makeLockedError, staleUnparseableMs = STALE_UNPARSEABLE_LOCK_MS } = {}) {
  let lockFd;
  let lockToken = null;
  let lockOwnerStat = null;
  const toLockedError = typeof makeLockedError === "function" ? makeLockedError : (cause) => {
    const locked = new Error(`compaction state is locked; preserve and inspect the lock after all writers stop: ${lock}`);
    locked.code = "STATE_LOCKED";
    locked.cause = cause;
    return locked;
  };
  const acquireOwnedLock = () => {
    const fd = openSync(lock, "wx", 384);
    const token = randomUUID();
    ACTIVE_LOCK_TOKENS.add(token);
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, threadId, token, at: (/* @__PURE__ */ new Date()).toISOString() }));
      const ownerStat = fstatSync(fd, { bigint: true });
      lockFd = fd;
      lockToken = token;
      lockOwnerStat = ownerStat;
    } catch (err) {
      ACTIVE_LOCK_TOKENS.delete(token);
      try {
        closeSync(fd);
      } catch {
      }
      try {
        unlinkSync(lock);
      } catch {
      }
      throw err;
    }
  };
  try {
    try {
      acquireOwnedLock();
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const inspected = inspectStaleLockAction(lock);
      if (inspected.action === "locked" && staleUnparseableMs !== STALE_UNPARSEABLE_LOCK_MS && inspected.stat) {
        const ageMs = Date.now() - Number(inspected.stat.mtimeMs);
        if (Number.isFinite(ageMs) && ageMs >= staleUnparseableMs) {
          inspected.action = "unlink";
        }
      }
      if (inspected.action === "locked") throw toLockedError(error);
      if (inspected.action === "unlink") {
        const reclaimGate = `${lock}.reclaim`;
        let reclaimFd;
        let reclaimToken = null;
        let reclaimOwnerStat = null;
        const acquireReclaimGate = () => {
          const fd = openSync(reclaimGate, "wx", 384);
          const token = randomUUID();
          ACTIVE_LOCK_TOKENS.add(token);
          try {
            writeFileSync(fd, JSON.stringify({ pid: process.pid, threadId, token, at: (/* @__PURE__ */ new Date()).toISOString() }));
            const ownerStat = fstatSync(fd, { bigint: true });
            reclaimFd = fd;
            reclaimToken = token;
            reclaimOwnerStat = ownerStat;
          } catch (err) {
            ACTIVE_LOCK_TOKENS.delete(token);
            try {
              closeSync(fd);
            } catch {
            }
            try {
              unlinkSync(reclaimGate);
            } catch {
            }
            throw err;
          }
        };
        try {
          acquireReclaimGate();
        } catch (gateError) {
          if (gateError?.code !== "EEXIST") throw toLockedError(gateError);
          const gateCheck = inspectStaleLockAction(reclaimGate);
          if (gateCheck.action === "locked") throw toLockedError(gateError);
          if (gateCheck.action === "unlink") {
            reclaimStaleFile(reclaimGate, gateCheck.stat, toLockedError);
          }
          try {
            acquireReclaimGate();
          } catch (retryGateErr) {
            throw toLockedError(retryGateErr);
          }
        }
        try {
          if (!sameFileIdentity(statSync(reclaimGate, { bigint: true }), reclaimOwnerStat)) {
            throw toLockedError(error);
          }
          const rechecked = inspectStaleLockAction(lock);
          if (rechecked.action === "locked") throw toLockedError(error);
          if (rechecked.action === "unlink") {
            reclaimStaleFile(lock, rechecked.stat, toLockedError);
          }
          if (!sameFileIdentity(statSync(reclaimGate, { bigint: true }), reclaimOwnerStat)) {
            throw toLockedError(error);
          }
          try {
            acquireOwnedLock();
          } catch (retryError) {
            if (retryError.code === "EEXIST") throw toLockedError(retryError);
            throw retryError;
          }
        } finally {
          releaseOwnedLock(reclaimGate, reclaimFd, reclaimToken, reclaimOwnerStat);
        }
      } else {
        try {
          acquireOwnedLock();
        } catch (retryError) {
          if (retryError.code === "EEXIST") throw toLockedError(retryError);
          throw retryError;
        }
      }
      return fn();
    }
    return fn();
  } finally {
    if (lockFd !== void 0) {
      releaseOwnedLock(lock, lockFd, lockToken, lockOwnerStat);
    }
  }
}
var SessionStateStore = class {
  constructor(root) {
    this.root = resolve(root);
    this._readCache = /* @__PURE__ */ new Map();
    this._stepCache = new AsyncLocalStorage();
  }
  withStepReadCache(fn) {
    if (this._stepCache.getStore()) return fn();
    return this._stepCache.run(/* @__PURE__ */ new Map(), fn);
  }
  file(id) {
    if (typeof id !== "string" || !id) {
      throw Object.assign(new Error("durable compaction state requires a session id"), { code: "STATE_INVALID" });
    }
    return join(this.root, createHash("sha256").update(id).digest("hex") + ".json");
  }
  read(id, { bypassCache = false } = {}) {
    const file = this.file(id);
    const stepMap = !bypassCache ? this._stepCache.getStore() : null;
    if (stepMap && stepMap.has(id)) {
      return structuredClone(stepMap.get(id));
    }
    let stamp = null;
    if (!bypassCache) {
      try {
        const st = statSync(file, { bigint: true });
        stamp = `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
        const cached = this._readCache.get(id);
        if (cached && cached.stamp === stamp) {
          const cloned = structuredClone(cached.data);
          stepMap?.set(id, structuredClone(cloned));
          return cloned;
        }
      } catch (err) {
        this._readCache.delete(id);
        if (err?.code === "ENOENT") {
          const empty = normalizeBreakerFields({ failures: 0, stopped: false });
          stepMap?.set(id, structuredClone(empty));
          return empty;
        }
        throw Object.assign(new Error(`compaction state unreadable: ${err.message}`), { code: "STATE_UNAVAILABLE", cause: err });
      }
    }
    let record;
    try {
      record = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      this._readCache.delete(id);
      if (e.code === "ENOENT") {
        const empty = normalizeBreakerFields({ failures: 0, stopped: false });
        stepMap?.set(id, structuredClone(empty));
        return empty;
      }
      throw Object.assign(new Error(`compaction state unreadable: ${e.message}`), { code: "STATE_UNAVAILABLE", cause: e });
    }
    if (!record || typeof record !== "object" || record.kind !== "compaction-weave/state" || record.version !== 1 || record.sessionId !== id || !record.data || typeof record.data !== "object" || record.checksum !== createHash("sha256").update(JSON.stringify(record.data)).digest("hex")) {
      this._readCache.delete(id);
      stepMap?.delete(id);
      throw Object.assign(new Error("compaction state identity or checksum mismatch"), { code: "STATE_INVALID" });
    }
    if (!Number.isSafeInteger(record.data.failures) || record.data.failures < 0 || typeof record.data.stopped !== "boolean") {
      this._readCache.delete(id);
      stepMap?.delete(id);
      throw Object.assign(new Error("compaction state has invalid failure counters"), { code: "STATE_INVALID" });
    }
    const normalized = normalizeBreakerFields(record.data);
    if (!bypassCache && stamp !== null) {
      setBoundedMap(this._readCache, id, { stamp, data: structuredClone(normalized) }, 128);
      stepMap?.set(id, structuredClone(normalized));
    }
    return normalized;
  }
  _withLock(id, fn) {
    mkdirSync(this.root, { recursive: true, mode: 448 });
    const file = this.file(id), lock = file + ".lock";
    return withExclusiveFileLock(lock, () => fn(file));
  }
  _writeRecordSync(file, id, data) {
    const temp = file + "." + randomUUID() + ".tmp";
    let fd;
    try {
      const record = { kind: "compaction-weave/state", version: 1, sessionId: id, data, checksum: createHash("sha256").update(JSON.stringify(data)).digest("hex") };
      fd = openSync(temp, "wx", 384);
      writeFileSync(fd, JSON.stringify(record) + "\n");
      fsyncSync(fd);
      closeSync(fd);
      fd = void 0;
      atomicReplaceSync(temp, file, { storageTarget: `state/${basename(file)}` });
    } finally {
      if (fd !== void 0) closeSync(fd);
      try {
        unlinkSync(temp);
      } catch {
      }
      this._readCache.delete(id);
      this._stepCache.getStore()?.delete(id);
    }
  }
  update(id, change) {
    return this._withLock(id, (file) => {
      const existed = existsSync(file);
      const prev = this.read(id, { bypassCache: true });
      const prevJson = existed ? JSON.stringify(prev) : null;
      const data = change(prev);
      if (existed && JSON.stringify(data) === prevJson) {
        return data;
      }
      this._writeRecordSync(file, id, data);
      return data;
    });
  }
  resetBreaker(id, { rebuildOnInvalid = true, clearWindow = false } = {}) {
    return this._withLock(id, (file) => {
      try {
        const previous = this.read(id, { bypassCache: true });
        const hadBreakerState = Boolean(
          previous.stopped || previous.failures > 0 || previous.breakerBypassed || previous.lastFailureCode || previous.lastFailureAt || previous.lastDiagnosticId || previous.lastDiagnosticPath || previous.bypassed || previous.bypassedAt
        );
        const windowCleared = Boolean(
          previous.window && (clearWindow === true || isPollutedWindowRecord(previous.window))
        );
        if (!hadBreakerState && !windowCleared) {
          return {
            reset: false,
            rebuilt: false,
            windowCleared: false,
            previousFailures: 0,
            wasStopped: false,
            state: previous
          };
        }
        const next = clearBreakerState(previous);
        if (windowCleared) {
          delete next.window;
        }
        this._writeRecordSync(file, id, next);
        return {
          reset: true,
          rebuilt: false,
          windowCleared,
          previousFailures: previous.failures,
          wasStopped: previous.stopped,
          state: normalizeBreakerFields(next)
        };
      } catch (error) {
        if (rebuildOnInvalid === true && (error?.code === "STATE_INVALID" || error?.code === "STATE_UNAVAILABLE" && error?.cause instanceof SyntaxError)) {
          const next = clearBreakerState({ failures: 0, stopped: false });
          this._writeRecordSync(file, id, next);
          return {
            reset: true,
            rebuilt: true,
            windowCleared: true,
            previousErrorCode: error.code,
            previousFailures: null,
            wasStopped: null,
            state: normalizeBreakerFields(next)
          };
        }
        throw error;
      } finally {
        this._readCache.delete(id);
      }
    });
  }
};

// lib/continuation-pending.js
import { createHash as createHash2, randomUUID as randomUUID2 } from "node:crypto";
var fail = (code, message) => Object.assign(new Error(message), { code });
var hash = (value) => createHash2("sha256").update(JSON.stringify(value)).digest("hex");
function isPendingDigest(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function assertPendingStructure(pending) {
  const { progressHistory = [], policyRestarts = [] } = pending ?? {};
  if (pending?.version !== 1 || typeof pending.id !== "string" || !pending.id.trim() || !Array.isArray(pending.seqs) || !pending.seqs.length || pending.seqs.some((seq) => !Number.isSafeInteger(seq) || seq < 0) || new Set(pending.seqs).size !== pending.seqs.length || !isPendingDigest(pending.sourceSha256) || pending.budgetTokens !== void 0 && (!Number.isFinite(pending.budgetTokens) || pending.budgetTokens <= 0) || pending.progressKey !== void 0 && !isPendingDigest(pending.progressKey) || !Array.isArray(progressHistory) || !progressHistory.every(isPendingDigest) || !Array.isArray(policyRestarts) || policyRestarts.some((id) => typeof id !== "string")) {
    throw fail("CONTINUATION_PENDING_INVALID", "Saved continuation range is invalid; original context and progress retained.");
  }
}
function sourceHash(session, seqs) {
  return hash(seqs.map((seq) => [seq, session.deriveEventMessage(session.eventAt(seq))]));
}
function assertPendingSource(session, pending) {
  const nodes = session.surface.nodes, start = nodes.indexOf(pending.seqs[0]);
  if (start < 0 || pending.seqs.some((seq, i) => nodes[start + i] !== seq) || sourceHash(session, pending.seqs) !== pending.sourceSha256) throw fail("CONTINUATION_PENDING_SOURCE_CHANGED", "Saved continuation source changed; refusing to restart paid pages or overwrite another range. Original history and receipts retained.");
}
function clearPendingContinuation(store, sessionId) {
  const id = typeof sessionId === "string" ? sessionId : sessionId?.id;
  if (!store || typeof store.read !== "function" || typeof store.update !== "function" || typeof id !== "string" || !id) {
    return false;
  }
  const current = store.read(id);
  if (!Object.hasOwn(current, "continuationPending") || current.continuationPending === void 0) {
    return false;
  }
  let removed = false;
  store.update(id, (state) => {
    if (!Object.hasOwn(state, "continuationPending") || state.continuationPending === void 0) {
      return state;
    }
    removed = true;
    const next = { ...state };
    delete next.continuationPending;
    return next;
  });
  return removed;
}

// lib/session-backup.js
import * as fs from "node:fs";
import { createHash as createHash4, randomBytes, randomUUID as randomUUID3 } from "node:crypto";
import { basename as basename2, dirname, join as join3, resolve as resolve2 } from "node:path";
import { homedir } from "node:os";
import { zstdCompressSync } from "node:zlib";

// lib/storage-path.js
import { createHash as createHash3 } from "node:crypto";
import { existsSync as existsSync2, readdirSync, openSync as openSync2, readSync, readFileSync as readFileSync2, closeSync as closeSync2, renameSync as renameSync3, statSync as statSync2 } from "node:fs";
import { join as join2 } from "node:path";
import { zstdDecompressSync } from "node:zlib";
var MAX_SPAN_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
var ARCHIVE_PLANNING_BYTES = Math.floor(MAX_SPAN_UNCOMPRESSED_BYTES * 0.75);
var legacySegment = (value) => String(value).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
function sessionDirectory(root, sessionId, kind) {
  if (typeof sessionId !== "string" || sessionId.length === 0) throw new Error("storage requires a nonempty session id");
  const target = join2(root, "s-" + createHash3("sha256").update(sessionId).digest("hex"));
  if (existsSync2(target)) return target;
  const name2 = legacySegment(sessionId);
  if (!name2 || name2 === "." || name2 === ".." || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name2)) return target;
  const legacy = join2(root, name2);
  if (!existsSync2(legacy)) return target;
  const owned = [], foreign = [];
  const files = readdirSync(legacy);
  for (const name3 of files) {
    const isArchiveZstd = kind === "archive" && name3.endsWith(".jsonl.zstd");
    const isArchivePlain = kind === "archive" && name3.endsWith(".jsonl");
    const isTarget = kind === "archive" ? isArchiveZstd || isArchivePlain : name3.endsWith(".json");
    if (name3 === "index.jsonl" || !isTarget) continue;
    const path = join2(legacy, name3);
    const fd = openSync2(path, "r");
    let record;
    try {
      if (isArchiveZstd) {
        const text = zstdDecompressSync(readFileSync2(path), {
          maxOutputLength: MAX_SPAN_UNCOMPRESSED_BYTES
        }).toString("utf8");
        record = JSON.parse(text.split("\n", 1)[0]);
      } else {
        const bytes = Buffer.alloc(Math.min(65536, statSync2(path).size));
        const length = readSync(fd, bytes, 0, bytes.length, 0);
        const text = bytes.subarray(0, length).toString("utf8");
        if (kind === "archive") record = JSON.parse(text.split("\n", 1)[0]);
        else {
          if (statSync2(path).size > bytes.length) {
            const full = Buffer.alloc(statSync2(path).size);
            let offset = 0;
            while (offset < full.length) {
              const read = readSync(fd, full, offset, full.length - offset, offset);
              if (!read) throw new Error("short legacy journal");
              offset += read;
            }
            record = JSON.parse(full.toString("utf8"));
          } else record = JSON.parse(text);
        }
      }
    } finally {
      closeSync2(fd);
    }
    if (record?.sessionId === sessionId) owned.push(name3);
    else foreign.push(name3);
  }
  if (owned.length && foreign.length) throw new Error("legacy storage contains mixed session identities; retain it for recovery");
  if (foreign.length) return target;
  if (!owned.length && files.length) throw new Error("legacy storage ownership cannot be established; retain its index and files");
  try {
    renameSync3(legacy, target);
  } catch (error) {
    if (!(error.code === "ENOENT" && existsSync2(target))) throw error;
  }
  return target;
}

// lib/version.js
import { constants, readFileSync as readFileSync3 } from "node:fs";
import { open } from "node:fs/promises";
var MANIFEST_URL = new URL("../package.json", import.meta.url);
var MAX_MANIFEST_BYTES = 64 * 1024;
function safePluginVersion(value) {
  if (typeof value !== "string" || value.length > 64) return null;
  const match = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?$/.exec(value);
  if (!match || match[1]?.split(".").some((id) => /^0\d+$/.test(id))) return null;
  if (match[1] && (hasSecretPrefix(value) || containsSecretCredential(value))) return null;
  return value;
}
function manifestVersion(text) {
  const pkg = JSON.parse(text);
  return pkg?.name === "dsh-compaction-weave" ? safePluginVersion(pkg.version) : null;
}
var PLUGIN_VERSION = true ? "0.9.1" : sourceVersion();
async function readInstalledVersion() {
  let file;
  try {
    file = await open(MANIFEST_URL, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat6 = await file.stat();
    if (!stat6.isFile() || stat6.size < 1 || stat6.size > MAX_MANIFEST_BYTES) return null;
    const buffer = Buffer.alloc(stat6.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stat6.size) return null;
    return manifestVersion(buffer.toString("utf8", 0, bytesRead));
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {
    });
  }
}

// lib/session-backup.js
var ROOT_DIR_NAME = "dsh-compaction-weave";
var BACKUP_DIR_NAME = "backups";
var MANIFEST_KIND = "compaction-weave/session-backup";
var PENDING_RESTORE_KIND = "compaction-weave/pending-restore";
var FORMAT_VERSION = 1;
var COPY_CHUNK_BYTES = 1024 * 1024;
var GENERATION_FILENAME_RE = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/;
var SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]{1,160}$/;
function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  return join3(homedir(), ".dsh");
}
function defaultBackupRoot() {
  return join3(dshHome(), "storages", ROOT_DIR_NAME, BACKUP_DIR_NAME);
}
function sha256Hex(value) {
  return createHash4("sha256").update(value).digest("hex");
}
function makeError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}
function timestampSlug(now = /* @__PURE__ */ new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
}
function generateBackupId(now = /* @__PURE__ */ new Date()) {
  return `bkp-${timestampSlug(now)}-${randomBytes(4).toString("hex")}`;
}
function encodingOfFilename(filename) {
  return typeof filename === "string" && filename.endsWith(".zstd") ? "zstd" : "none";
}
function formatVersionOfFilename(filename, fallback = null) {
  if (typeof filename !== "string") return fallback;
  const match = GENERATION_FILENAME_RE.exec(filename);
  if (!match) return fallback;
  return match[1] === void 0 ? 0 : Number(match[1]);
}
function isSafeFilename(name2) {
  return typeof name2 === "string" && SAFE_SEGMENT_RE.test(name2) && name2 !== "." && name2 !== ".." && !name2.includes("/") && !name2.includes("\\");
}
function fileDigestSync(filePath) {
  const fd = fs.openSync(filePath, "r");
  const hash2 = createHash4("sha256");
  const chunk = Buffer.alloc(COPY_CHUNK_BYTES);
  let bytes = 0;
  try {
    for (; ; ) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, bytes);
      if (!read) break;
      hash2.update(chunk.subarray(0, read));
      bytes += read;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { bytes, sha256: hash2.digest("hex") };
}
function copySynced(sourcePath, destinationPath) {
  const input = fs.openSync(sourcePath, "r");
  const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
  const hash2 = createHash4("sha256");
  let output;
  let position = 0;
  try {
    output = fs.openSync(destinationPath, "wx", 384);
    for (; ; ) {
      const size = fs.readSync(input, buffer, 0, buffer.length, position);
      if (!size) break;
      hash2.update(buffer.subarray(0, size));
      let written = 0;
      while (written < size) {
        written += fs.writeSync(output, buffer, written, size - written, position + written);
      }
      position += size;
    }
    fs.fsyncSync(output);
  } finally {
    if (output !== void 0) fs.closeSync(output);
    fs.closeSync(input);
  }
  return { bytes: position, sha256: hash2.digest("hex") };
}
function writeSyncedBuffer(destinationPath, buffer) {
  const sha256 = createHash4("sha256").update(buffer).digest("hex");
  let fd;
  try {
    fd = fs.openSync(destinationPath, "wx", 384);
    let written = 0;
    while (written < buffer.length) {
      written += fs.writeSync(fd, buffer, written, buffer.length - written, written);
    }
    fs.fsyncSync(fd);
  } finally {
    if (fd !== void 0) fs.closeSync(fd);
  }
  return { bytes: buffer.length, sha256 };
}
function serializeSqliteSessionSnapshot(session, statResult) {
  const header = safeCloneHeader(session?.header ?? statResult?.header) ?? {
    version: 4,
    id: typeof session?.id === "string" ? session.id : void 0
  };
  let rawEvents;
  if (typeof session?.snapshotEvents === "function") {
    rawEvents = session.snapshotEvents();
  } else {
    rawEvents = [];
    const endSeq = typeof session?.seq === "number" && session.seq >= 0 ? session.seq : -1;
    const startSeq = typeof session?.baseSeq === "number" && Number.isFinite(session.baseSeq) ? session.baseSeq : 0;
    if (typeof session?.eventAt === "function") {
      for (let seq = startSeq; seq <= endSeq; seq += 1) {
        const ev = session.eventAt(seq);
        if (ev) rawEvents.push(ev);
      }
    }
  }
  const lines = [JSON.stringify(header)];
  for (const ev of rawEvents) {
    lines.push(JSON.stringify(ev));
  }
  return zstdCompressSync(Buffer.from(lines.join("\n") + "\n", "utf8"));
}
function writeAtomicJsonSync(targetPath, payload) {
  fs.mkdirSync(dirname(targetPath), { recursive: true, mode: 448 });
  const serialized = JSON.stringify(payload, null, 2) + "\n";
  const temp = `${targetPath}.${process.pid}.${randomUUID3()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, "wx", 384);
    fs.writeFileSync(fd, serialized, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = void 0;
    atomicReplaceSync(temp, targetPath, { storageTarget: `backup/${basename2(targetPath)}` });
  } finally {
    if (fd !== void 0) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch {
    }
  }
  return {
    bytes: Buffer.byteLength(serialized, "utf8"),
    sha256: sha256Hex(serialized)
  };
}
function appendSyncedLineSync(filePath, record) {
  fs.mkdirSync(dirname(filePath), { recursive: true, mode: 448 });
  const line = JSON.stringify(record) + "\n";
  const fd = fs.openSync(filePath, "a", 384);
  try {
    fs.writeFileSync(fd, line, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function atomicRestoreTargetFile(targetPath, backupRawLogPath) {
  fs.mkdirSync(dirname(targetPath), { recursive: true, mode: 448 });
  const temp = `${targetPath}.weave-restore-${randomUUID3()}.tmp`;
  try {
    copySynced(backupRawLogPath, temp);
    atomicReplaceSync(temp, targetPath, { storageTarget: `backup/${basename2(targetPath)}` });
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
    }
  }
}
function manifestBodyWithoutDigest(manifest) {
  const { manifestSha256: _ignored, ...rest } = manifest;
  return rest;
}
function computeManifestSha256(manifest) {
  return sha256Hex(JSON.stringify(manifestBodyWithoutDigest(manifest)));
}
function pendingRestoreBodyWithoutChecksum(record) {
  const { checksum: _ignored, ...rest } = record;
  return rest;
}
function computePendingRestoreChecksum(record) {
  return sha256Hex(JSON.stringify(pendingRestoreBodyWithoutChecksum(record)));
}
function isSqlitePersistence(persistence) {
  return Boolean(persistence && typeof persistence.findLog !== "function" && typeof persistence.persistBatch !== "function" && (typeof persistence.compactStorage === "function" || typeof persistence.markerPath === "function" || typeof persistence.selected === "function"));
}
async function sessionRestoreTarget(persistence, sessionId, signal) {
  signal?.throwIfAborted();
  if (typeof persistence?.stat === "function") {
    const stat6 = await persistence.stat(sessionId, signal ? { signal } : void 0);
    signal?.throwIfAborted();
    const location = stat6?.location;
    if (location?.kind === "jsonl" && typeof location.path === "string" && location.path) {
      return { kind: "jsonl", path: resolve2(location.path) };
    }
    if (location?.kind === "sqlite" || stat6 && !location && typeof persistence.findLog !== "function") {
      return { kind: "sqlite" };
    }
  } else if (typeof persistence?.selected === "function") {
    if (await persistence.selected(sessionId, signal)) return { kind: "sqlite" };
  } else if (typeof persistence?.findLog === "function") {
    const log = await persistence.findLog(sessionId, signal);
    const path = log?.sourcePath ?? log?.currentPath;
    if (typeof path === "string" && path) return { kind: "jsonl", path: resolve2(path) };
  }
  return { kind: "unknown" };
}
async function routedRestorePath(verified, sessionId, options) {
  const persistence = options.sessionPersistence ?? options.backend;
  if (!persistence || typeof persistence.findLog === "function") return null;
  if (!isSqlitePersistence(persistence) && typeof persistence.stat !== "function") return null;
  const target = await sessionRestoreTarget(persistence, sessionId, options.signal);
  if (target.kind === "sqlite") {
    throw makeError(
      "SQLITE_RESTORE_UNSUPPORTED",
      "The current session is stored in SQLite. A JSONL backup cannot replace the shared database.",
      { backupPath: verified.rawLogPath, backupId: verified.backupId }
    );
  }
  if (target.kind !== "jsonl") {
    throw makeError("BACKUP_RESTORE_UNAVAILABLE", "Cannot verify the current session storage location.");
  }
  return target.path;
}
async function resolveSessionLogPath({ session, sessionId, backend, sessionPersistence, logPath, signal }) {
  if (typeof logPath === "string" && logPath.length > 0) {
    return resolve2(logPath);
  }
  const id = sessionId ?? session?.id;
  if (backend && session?.header && typeof backend.locate === "function") {
    const located = backend.locate(session.header);
    if (located?.kind === "jsonl" && typeof located.path === "string" && fs.existsSync(located.path)) {
      return resolve2(located.path);
    }
  }
  if (backend && id && typeof backend.findLog === "function") {
    const selected = await backend.findLog(id, signal);
    const candidate = selected?.sourcePath ?? selected?.currentPath;
    if (typeof candidate === "string" && candidate.length > 0) {
      return resolve2(candidate);
    }
  }
  if (sessionPersistence && id && typeof sessionPersistence.stat === "function") {
    const st = await sessionPersistence.stat(id, signal ? { signal } : void 0);
    if (st?.location?.kind === "jsonl" && typeof st.location.path === "string") {
      return resolve2(st.location.path);
    }
  }
  if (backend && session?.header && typeof backend.locate === "function") {
    const located = backend.locate(session.header);
    if (located?.kind === "jsonl" && typeof located.path === "string") {
      return resolve2(located.path);
    }
  }
  return null;
}
function safeCloneHeader(header) {
  if (!header || typeof header !== "object") return null;
  try {
    return JSON.parse(JSON.stringify(header));
  } catch {
    return null;
  }
}
function sessionHasWeaveMigrationEvents(session) {
  if (!session || typeof session.eventAt !== "function") return false;
  const total = typeof session.seq === "number" && session.seq > 0 ? session.seq : 0;
  for (let seq = 0; seq < total; seq += 1) {
    const ev = session.eventAt(seq);
    if (!ev || typeof ev !== "object") continue;
    if (ev.data?.source?.migratedFrom === "billion-context") return true;
    const cid = ev.data?.compactionId ?? ev.data?.source?.compactionId;
    if (typeof cid === "string" && (cid.startsWith("weave-migrate-") || ev.type === "compaction/summary" && cid.startsWith("weave-"))) {
      return true;
    }
  }
  return false;
}
function readManifestSummarySync(backupDir, sessionId, backupId) {
  try {
    const m = JSON.parse(fs.readFileSync(join3(backupDir, "manifest.json"), "utf8"));
    if (!m || typeof m !== "object" || m.kind !== MANIFEST_KIND || m.version !== FORMAT_VERSION || m.sessionId !== sessionId || m.backupId !== backupId || typeof m.manifestSha256 !== "string" || m.manifestSha256 !== computeManifestSha256(m)) {
      return null;
    }
    return m;
  } catch {
    return null;
  }
}
function clearDirectoryFilesSync(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath);
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
  let removed = 0;
  for (const name2 of entries) {
    const full = join3(dirPath, name2);
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return removed;
}
function clearJournalDirectoryOrderedSync(dirPath, rmFn = fs.rmSync) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath);
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
  const jsonEntries = [];
  const auxEntries = [];
  for (const name2 of entries) {
    if (name2.endsWith(".json")) jsonEntries.push(name2);
    else auxEntries.push(name2);
  }
  let removed = 0;
  for (const name2 of jsonEntries) {
    const full = join3(dirPath, name2);
    try {
      rmFn(full, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  for (const name2 of auxEntries) {
    const full = join3(dirPath, name2);
    try {
      rmFn(full, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return removed;
}
var MAX_SUMMARY_CACHE_ENTRIES = 512;
var summaryCache = /* @__PURE__ */ new Map();
function summaryCacheKey(storeOrRoot, sessionId) {
  const root = typeof storeOrRoot === "string" ? resolve2(storeOrRoot) : storeOrRoot?.root ? resolve2(storeOrRoot.root) : defaultBackupRoot();
  return `${root}\0${sessionId}`;
}
function statToken(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch (error) {
    if (error?.code === "ENOENT") return "ENOENT";
    return `ERR:${error?.code ?? "UNKNOWN"}`;
  }
}
function backupSummarySignature(backupStore, sessionId) {
  const dir = backupStore.dirFor(sessionId);
  return [
    statToken(dir),
    statToken(backupStore.indexFile(sessionId)),
    statToken(backupStore.pendingRestoreFile(sessionId))
  ].join("|");
}
function invalidateBackupSummaryCache(storeOrRoot, sessionId) {
  const root = typeof storeOrRoot === "string" ? resolve2(storeOrRoot) : storeOrRoot?.root ? resolve2(storeOrRoot.root) : defaultBackupRoot();
  if (typeof sessionId === "string" && sessionId.length > 0) {
    summaryCache.delete(`${root}\0${sessionId}`);
    return;
  }
  const prefix = `${root}\0`;
  for (const key of summaryCache.keys()) {
    if (key.startsWith(prefix)) summaryCache.delete(key);
  }
}
function restoreWeaveStateCleanSync(backupStatePath, stateTarget, sessionId) {
  fs.mkdirSync(dirname(stateTarget), { recursive: true, mode: 448 });
  let sanitizedBytes = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(backupStatePath, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.kind === "compaction-weave/state" && parsed.version === 1 && parsed.sessionId === sessionId && parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)) {
      const nextData = {
        ...parsed.data,
        failures: 0,
        stopped: false,
        breakerBypassed: false
      };
      delete nextData.resumableCompaction;
      delete nextData.continuationPending;
      delete nextData.lastFailureCode;
      delete nextData.lastDiagnosticId;
      delete nextData.lastDiagnosticPath;
      const nextRecord = {
        ...parsed,
        data: nextData,
        checksum: sha256Hex(JSON.stringify(nextData))
      };
      sanitizedBytes = JSON.stringify(nextRecord) + "\n";
    }
  } catch {
    sanitizedBytes = null;
  }
  const temp = `${stateTarget}.${process.pid}.${randomUUID3()}.tmp`;
  let fd;
  try {
    if (sanitizedBytes !== null) {
      fd = fs.openSync(temp, "wx", 384);
      fs.writeFileSync(fd, sanitizedBytes, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = void 0;
    } else {
      copySynced(backupStatePath, temp);
    }
    atomicReplaceSync(temp, stateTarget, { storageTarget: `backup/${basename2(stateTarget)}` });
  } finally {
    if (fd !== void 0) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch {
    }
  }
}
function syncWeaveAuxStateOnRestore(store, sessionId, backupDir, manifest, options = {}) {
  const storageBase = dirname(store.root);
  const stateStore = options.stateStore;
  const siblingStateTarget = join3(storageBase, "state", `${sha256Hex(sessionId)}.json`);
  const stateTarget = stateStore && typeof stateStore.file === "function" ? stateStore.file(sessionId) : options.stateRoot ? join3(resolve2(options.stateRoot), `${sha256Hex(sessionId)}.json`) : fs.existsSync(siblingStateTarget) ? siblingStateTarget : null;
  if (stateTarget) {
    if (manifest.files.weaveState) {
      const backupStatePath = join3(backupDir, manifest.files.weaveState.filename);
      fs.mkdirSync(dirname(stateTarget), { recursive: true, mode: 448 });
      withExclusiveFileLock(`${stateTarget}.lock`, () => {
        restoreWeaveStateCleanSync(backupStatePath, stateTarget, sessionId);
        stateStore?._readCache?.delete?.(sessionId);
        stateStore?._stepCache?.getStore?.()?.delete?.(sessionId);
      });
    } else if (fs.existsSync(dirname(stateTarget))) {
      withExclusiveFileLock(`${stateTarget}.lock`, () => {
        try {
          fs.unlinkSync(stateTarget);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
        stateStore?._readCache?.delete?.(sessionId);
        stateStore?._stepCache?.getStore?.()?.delete?.(sessionId);
      });
    }
  }
  const journalDir = options.journal && typeof options.journal.dirFor === "function" ? options.journal.dirFor(sessionId) : join3(options.journalRoot ? resolve2(options.journalRoot) : join3(storageBase, "journal"), `s-${sha256Hex(sessionId)}`);
  clearJournalDirectoryOrderedSync(journalDir, options._rmSync);
  const contBase = options.continuationProgressRoot ? resolve2(options.continuationProgressRoot) : join3(storageBase, "continuation-progress");
  const sessionHash = sha256Hex(sessionId);
  clearDirectoryFilesSync(join3(contBase, sessionHash));
  clearDirectoryFilesSync(join3(contBase, `s-${sessionHash}`));
}
var SessionBackupStore = class _SessionBackupStore {
  /** @param {{ root?: string | null }} [options] */
  constructor(options = {}) {
    this.root = options.root ? resolve2(options.root) : defaultBackupRoot();
  }
  static alongside(archiveRoot) {
    if (typeof archiveRoot !== "string" || archiveRoot.length === 0) {
      return new _SessionBackupStore({});
    }
    return new _SessionBackupStore({ root: join3(dirname(archiveRoot), BACKUP_DIR_NAME) });
  }
  dirFor(sessionId) {
    return sessionDirectory(this.root, sessionId, "backup");
  }
  backupDir(sessionId, backupId) {
    if (!isSafeFilename(backupId)) {
      throw makeError("BACKUP_ID_INVALID", `Invalid backup id: ${String(backupId)}`);
    }
    return join3(this.dirFor(sessionId), backupId);
  }
  pendingRestoreFile(sessionId) {
    return join3(this.dirFor(sessionId), "pending-restore.json");
  }
  indexFile(sessionId) {
    return join3(this.dirFor(sessionId), "index.jsonl");
  }
  invalidateCache(sessionId) {
    invalidateBackupSummaryCache(this, sessionId);
  }
  create(options) {
    return createSessionBackup(this, options);
  }
  verify(sessionId, backupId, options) {
    return verifySessionBackup(this, sessionId, backupId, options);
  }
  list(sessionId) {
    return listSessionBackups(this, sessionId);
  }
  summarize(sessionId) {
    return summarizeBackups(this, sessionId);
  }
  restore(options) {
    return restoreSessionBackup(this, options);
  }
  readPendingRestore(sessionId) {
    return readPendingRestore(this, sessionId);
  }
  applyPendingRestoreBeforeOpen(sessionId, options) {
    return applyPendingRestoreBeforeOpen(this, sessionId, options);
  }
};
async function createSessionBackup(store, options = {}) {
  const backupStore = store instanceof SessionBackupStore ? store : new SessionBackupStore(store);
  const {
    session,
    sessions,
    backend,
    sessionPersistence,
    stateStore,
    stateRoot,
    logPath,
    reason = "manual",
    isBaseline: explicitBaseline,
    reuseIdentical = false,
    signal
  } = options;
  const sessionId = options.sessionId ?? session?.id;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw makeError("BILI_BACKUP_FAILED", "Session backup requires a non-empty sessionId.");
  }
  signal?.throwIfAborted();
  const flushed = session && typeof sessions?.flush === "function" ? await sessions.flush(session) : void 0;
  signal?.throwIfAborted();
  const resolvedPath = await resolveSessionLogPath({
    session,
    sessionId,
    backend,
    sessionPersistence,
    logPath,
    signal
  });
  if (flushed === false && resolvedPath && fs.existsSync(resolvedPath)) {
    throw makeError("BILI_BACKUP_FAILED", "Session flush was not handled. Cannot verify that the on-disk log is current.");
  }
  let sqliteStat = null;
  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    if (sessionPersistence && typeof sessionPersistence.stat === "function") {
      try {
        sqliteStat = await sessionPersistence.stat(sessionId, signal ? { signal } : void 0);
      } catch {
        sqliteStat = null;
      }
    }
    if (!sqliteStat || sqliteStat.location?.kind === "jsonl" || !session || typeof session.snapshotEvents !== "function" && typeof session.eventAt !== "function") {
      throw makeError(
        "BILI_BACKUP_FAILED",
        `Session log file could not be located on disk for session "${sessionId}".`
      );
    }
  }
  const isSqliteSnapshot = sqliteStat !== null;
  const rawLogFilename = isSqliteSnapshot ? "session-snapshot.jsonl.zstd" : basename2(resolvedPath);
  if (!isSafeFilename(rawLogFilename)) {
    throw makeError("BILI_BACKUP_FAILED", `Unsafe session log filename: ${rawLogFilename}`);
  }
  const encoding = isSqliteSnapshot ? "zstd" : encodingOfFilename(rawLogFilename);
  const formatVersion = isSqliteSnapshot ? session?.header?.version ?? sqliteStat?.header?.version ?? null : formatVersionOfFilename(rawLogFilename, session?.header?.version ?? null);
  const sourceLogPath = isSqliteSnapshot ? typeof sqliteStat.location?.path === "string" ? sqliteStat.location.path : null : resolvedPath;
  const performCopy = () => {
    signal?.throwIfAborted();
    const writer = backend?.tracker?.writers?.get?.(sessionId);
    if (writer && session) {
      if (typeof writer.state?.cursor === "number" && typeof session.seq === "number" && writer.state.cursor !== session.seq || Array.isArray(writer.buffered) && writer.buffered.length > 0) {
        throw makeError(
          "BILI_BACKUP_FAILED",
          "Live session has unflushed events; flush or wait until idle before backing up."
        );
      }
    }
    const snapshotPayload = isSqliteSnapshot ? serializeSqliteSessionSnapshot(session, sqliteStat) : null;
    const existingBackups = listSessionBackups(backupStore, sessionId);
    if (reuseIdentical === true && existingBackups.length > 0) {
      const liveDigest = isSqliteSnapshot ? { bytes: snapshotPayload.length, sha256: createHash4("sha256").update(snapshotPayload).digest("hex") } : fileDigestSync(resolvedPath);
      const matching = existingBackups.filter(
        (b) => b.present && b.rawLogFilename === rawLogFilename && b.encoding === encoding && b.sha256 === liveDigest.sha256 && b.bytes === liveDigest.bytes
      );
      if (matching.length > 0) {
        const chronologicalMatch = [...matching].reverse();
        const preferred = chronologicalMatch.find((b) => b.isBaseline === true) ?? chronologicalMatch.find((b) => b.reason === "bili-migration") ?? matching[0];
        const verifiedExisting = verifySessionBackup(backupStore, sessionId, preferred.backupId, {
          ...isSqliteSnapshot ? {} : { expectedSourcePath: resolvedPath, verifyTargetDigest: true },
          expectedSourceSha256: liveDigest.sha256
        });
        if (verifiedExisting.ok) {
          return {
            reused: true,
            backupId: verifiedExisting.backupId,
            backupDir: verifiedExisting.backupDir,
            backupPath: verifiedExisting.rawLogPath,
            manifestPath: join3(verifiedExisting.backupDir, "manifest.json"),
            manifest: verifiedExisting.manifest,
            expectedSha256: liveDigest.sha256
          };
        }
      }
    }
    const hasPriorBaseline = existingBackups.some(
      (b) => b.present && (b.isBaseline === true || b.reason === "bili-migration")
    );
    const isBaseline = typeof explicitBaseline === "boolean" ? explicitBaseline : String(reason) === "bili-migration" && !hasPriorBaseline && !sessionHasWeaveMigrationEvents(session);
    const sessionDir = backupStore.dirFor(sessionId);
    fs.mkdirSync(sessionDir, { recursive: true, mode: 448 });
    let backupId;
    let backupDir;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      backupId = generateBackupId();
      backupDir = backupStore.backupDir(sessionId, backupId);
      try {
        fs.mkdirSync(backupDir, { mode: 448 });
        break;
      } catch (error) {
        if (error?.code === "EEXIST") continue;
        throw error;
      }
    }
    const rawBackupPath = join3(backupDir, rawLogFilename);
    let copiedRaw;
    if (isSqliteSnapshot) {
      copiedRaw = writeSyncedBuffer(rawBackupPath, snapshotPayload);
    } else {
      const statBefore = fs.statSync(resolvedPath);
      copiedRaw = copySynced(resolvedPath, rawBackupPath);
      const statAfter = fs.statSync(resolvedPath);
      const stable = statBefore.size === copiedRaw.bytes && statAfter.size === copiedRaw.bytes && statBefore.mtimeMs === statAfter.mtimeMs;
      if (!stable) {
        const liveDigest = fileDigestSync(resolvedPath);
        if (liveDigest.sha256 !== copiedRaw.sha256 || liveDigest.bytes !== copiedRaw.bytes) {
          try {
            fs.rmSync(backupDir, { recursive: true, force: true });
          } catch {
          }
          throw makeError(
            "BILI_BACKUP_FAILED",
            "Session log changed concurrently while creating backup; retry once idle."
          );
        }
      }
    }
    let surfaceSnapshotMeta = null;
    if (session && typeof session === "object") {
      const snapshotFilename = "surface-snapshot.json";
      const snapshotPayloadMeta = {
        seq: typeof session.seq === "number" ? session.seq : null,
        nodes: Array.isArray(session.surface?.nodes) ? [...session.surface.nodes] : [],
        replaceGeneration: session.surface?.replaceGeneration ?? 0,
        header: safeCloneHeader(session.header)
      };
      const snap = writeAtomicJsonSync(join3(backupDir, snapshotFilename), snapshotPayloadMeta);
      surfaceSnapshotMeta = { filename: snapshotFilename, bytes: snap.bytes, sha256: snap.sha256 };
    }
    let weaveStateMeta = null;
    const stateFilePath = stateStore && typeof stateStore.file === "function" ? stateStore.file(sessionId) : stateRoot ? join3(resolve2(stateRoot), `${sha256Hex(sessionId)}.json`) : null;
    if (stateFilePath && fs.existsSync(stateFilePath)) {
      const stateFilename = "weave-state.json";
      const copiedState = copySynced(stateFilePath, join3(backupDir, stateFilename));
      weaveStateMeta = {
        filename: stateFilename,
        bytes: copiedState.bytes,
        sha256: copiedState.sha256
      };
    }
    const createdAt = (/* @__PURE__ */ new Date()).toISOString();
    const eventCount = typeof session?.seq === "number" ? session.seq : null;
    const surfaceNodeCount = Array.isArray(session?.surface?.nodes) ? session.surface.nodes.length : null;
    const manifestBase = {
      kind: MANIFEST_KIND,
      version: FORMAT_VERSION,
      backupId,
      sessionId,
      reason: String(reason),
      isBaseline,
      createdAt,
      pluginVersion: PLUGIN_VERSION,
      source: {
        kind: isSqliteSnapshot ? "sqlite-snapshot" : "jsonl",
        logPath: sourceLogPath,
        rawLogFilename,
        encoding,
        formatVersion,
        eventCount,
        surfaceNodeCount,
        replaceGeneration: session?.surface?.replaceGeneration ?? null,
        header: safeCloneHeader(session?.header ?? sqliteStat?.header)
      },
      files: {
        rawLog: {
          filename: rawLogFilename,
          bytes: copiedRaw.bytes,
          sha256: copiedRaw.sha256
        },
        surfaceSnapshot: surfaceSnapshotMeta,
        weaveState: weaveStateMeta
      }
    };
    const manifest = {
      ...manifestBase,
      manifestSha256: computeManifestSha256(manifestBase)
    };
    const manifestPath = join3(backupDir, "manifest.json");
    writeAtomicJsonSync(manifestPath, manifest);
    appendSyncedLineSync(backupStore.indexFile(sessionId), {
      backupId,
      sessionId,
      reason: manifest.reason,
      isBaseline,
      createdAt,
      encoding,
      rawLogFilename,
      bytes: copiedRaw.bytes,
      eventCount,
      surfaceNodeCount,
      sha256: copiedRaw.sha256,
      logPath: sourceLogPath
    });
    return {
      reused: false,
      backupId,
      backupDir,
      backupPath: rawBackupPath,
      manifestPath,
      manifest,
      expectedSha256: copiedRaw.sha256
    };
  };
  const liveWriter = backend?.tracker?.writers?.get?.(sessionId);
  const created = liveWriter && typeof liveWriter.run === "function" ? await liveWriter.run("weave-backup", performCopy) : performCopy();
  if (created.reused === true) {
    invalidateBackupSummaryCache(backupStore, sessionId);
    return {
      ok: true,
      reused: true,
      backupId: created.backupId,
      backupDir: created.backupDir,
      backupPath: created.backupPath,
      manifestPath: created.manifestPath,
      manifest: created.manifest
    };
  }
  invalidateBackupSummaryCache(backupStore, sessionId);
  const verified = verifySessionBackup(backupStore, sessionId, created.backupId, {
    ...isSqliteSnapshot ? {} : { expectedSourcePath: resolvedPath, verifyTargetDigest: true },
    expectedSourceSha256: created.expectedSha256
  });
  if (!verified.ok) {
    throw makeError(
      "BACKUP_VERIFICATION_FAILED",
      `Backup verification failed after creation (${verified.code}): ${verified.reason}`,
      { failureCode: "BILI_BACKUP_FAILED", backupId: created.backupId }
    );
  }
  return {
    ok: true,
    backupId: created.backupId,
    backupDir: created.backupDir,
    backupPath: created.backupPath,
    manifestPath: created.manifestPath,
    manifest: verified.manifest
  };
}
function verifySessionBackup(store, sessionId, backupId, options = {}) {
  const backupStore = store instanceof SessionBackupStore ? store : new SessionBackupStore(store);
  if (typeof sessionId !== "string" || !sessionId) {
    return { ok: false, code: "BACKUP_INVALID_SESSION", reason: "Missing sessionId." };
  }
  if (!isSafeFilename(backupId)) {
    return { ok: false, code: "BACKUP_ID_INVALID", reason: "Invalid backupId." };
  }
  const backupDir = backupStore.backupDir(sessionId, backupId);
  const manifestPath = join3(backupDir, "manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      code: error?.code === "ENOENT" ? "BACKUP_NOT_FOUND" : "BACKUP_MANIFEST_UNREADABLE",
      reason: `Manifest unreadable: ${error?.message ?? error}`
    };
  }
  if (!manifest || typeof manifest !== "object" || manifest.kind !== MANIFEST_KIND || manifest.version !== FORMAT_VERSION || manifest.sessionId !== sessionId || manifest.backupId !== backupId) {
    return { ok: false, code: "BACKUP_MANIFEST_INVALID", reason: "Manifest identity mismatch." };
  }
  if (typeof manifest.manifestSha256 !== "string" || manifest.manifestSha256 !== computeManifestSha256(manifest)) {
    return {
      ok: false,
      code: "BACKUP_MANIFEST_TAMPERED",
      reason: "Manifest SHA-256 checksum mismatch."
    };
  }
  const rawFile = manifest.files?.rawLog;
  const rawFilename = rawFile?.filename;
  const encoding = manifest.source?.encoding;
  if (!isSafeFilename(rawFilename) || rawFilename !== manifest.source?.rawLogFilename || encoding !== "zstd" && encoding !== "none" || encodingOfFilename(rawFilename) !== encoding) {
    return {
      ok: false,
      code: "BACKUP_ENCODING_MISMATCH",
      reason: "Backup raw log filename disagrees with declared encoding."
    };
  }
  const rawLogPath = join3(backupDir, rawFilename);
  let actualRaw;
  try {
    actualRaw = fileDigestSync(rawLogPath);
  } catch (error) {
    return {
      ok: false,
      code: "BACKUP_RAW_MISSING",
      reason: `Backup raw log unreadable: ${error?.message ?? error}`
    };
  }
  if (actualRaw.bytes !== rawFile.bytes || actualRaw.sha256 !== rawFile.sha256) {
    return {
      ok: false,
      code: "BACKUP_CHECKSUM_MISMATCH",
      reason: "Backup raw log SHA-256 or byte size mismatch."
    };
  }
  for (const key of ["surfaceSnapshot", "weaveState"]) {
    const entry = manifest.files?.[key];
    if (!entry) continue;
    if (!isSafeFilename(entry.filename)) {
      return { ok: false, code: "BACKUP_MANIFEST_INVALID", reason: `Unsafe ${key} filename.` };
    }
    let actual;
    try {
      actual = fileDigestSync(join3(backupDir, entry.filename));
    } catch (error) {
      return {
        ok: false,
        code: "BACKUP_COMPANION_MISSING",
        reason: `Backup ${key} unreadable: ${error?.message ?? error}`
      };
    }
    if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) {
      return {
        ok: false,
        code: "BACKUP_COMPANION_TAMPERED",
        reason: `Backup ${key} SHA-256 mismatch.`
      };
    }
  }
  if (typeof options.expectedSourcePath === "string" && options.expectedSourcePath.length > 0) {
    const targetName = basename2(options.expectedSourcePath);
    if (targetName !== rawFilename || encodingOfFilename(targetName) !== encoding) {
      return {
        ok: false,
        code: "BACKUP_ENCODING_MISMATCH",
        reason: `Target "${targetName}" does not match backup "${rawFilename}" (${encoding}).`
      };
    }
    if (options.verifyTargetDigest === true) {
      let targetDigest;
      try {
        targetDigest = fileDigestSync(options.expectedSourcePath);
      } catch (error) {
        return {
          ok: false,
          code: "BACKUP_TARGET_UNREADABLE",
          reason: `Target log unreadable during verification: ${error?.message ?? error}`
        };
      }
      if (targetDigest.sha256 !== rawFile.sha256 || targetDigest.bytes !== rawFile.bytes) {
        return {
          ok: false,
          code: "BACKUP_TARGET_DIVERGED",
          reason: "Target log bytes diverged from backup immediately after creation."
        };
      }
    }
  }
  if (typeof options.expectedSourceSha256 === "string" && rawFile.sha256 !== options.expectedSourceSha256) {
    return {
      ok: false,
      code: "BACKUP_CHECKSUM_MISMATCH",
      reason: "Backup raw log SHA-256 does not match expected digest."
    };
  }
  return {
    ok: true,
    backupId,
    backupDir,
    rawLogPath,
    manifest
  };
}
function listSessionBackups(store, sessionId) {
  const backupStore = store instanceof SessionBackupStore ? store : new SessionBackupStore(store);
  if (typeof sessionId !== "string" || !sessionId) return [];
  const dir = backupStore.dirFor(sessionId);
  const byId = /* @__PURE__ */ new Map();
  const orderById = /* @__PURE__ */ new Map();
  let ledgerOrder = 0;
  try {
    const raw = fs.readFileSync(backupStore.indexFile(sessionId), "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (entry?.sessionId === sessionId && isSafeFilename(entry?.backupId)) {
          const bDir = backupStore.backupDir(sessionId, entry.backupId);
          const rawPath = isSafeFilename(entry.rawLogFilename) ? join3(bDir, entry.rawLogFilename) : null;
          const manifest = readManifestSummarySync(bDir, sessionId, entry.backupId);
          const rawExists = Boolean(rawPath && fs.existsSync(rawPath));
          const eventCount = typeof entry.eventCount === "number" ? entry.eventCount : typeof manifest?.source?.eventCount === "number" ? manifest.source.eventCount : null;
          const surfaceNodeCount = typeof entry.surfaceNodeCount === "number" ? entry.surfaceNodeCount : typeof manifest?.source?.surfaceNodeCount === "number" ? manifest.source.surfaceNodeCount : null;
          const isBaseline = typeof manifest?.isBaseline === "boolean" ? manifest.isBaseline : entry.isBaseline === true;
          byId.set(entry.backupId, {
            backupId: entry.backupId,
            snapshotOnly: manifest?.source?.kind === "sqlite-snapshot",
            sessionId,
            reason: entry.reason ?? manifest?.reason ?? "unknown",
            isBaseline,
            createdAt: entry.createdAt ?? manifest?.createdAt ?? null,
            encoding: entry.encoding ?? encodingOfFilename(entry.rawLogFilename),
            rawLogFilename: entry.rawLogFilename ?? null,
            bytes: typeof entry.bytes === "number" ? entry.bytes : manifest?.files?.rawLog?.bytes ?? null,
            eventCount,
            surfaceNodeCount,
            sha256: entry.sha256 ?? manifest?.files?.rawLog?.sha256 ?? null,
            backupDir: bDir,
            backupPath: rawPath,
            logPath: entry.logPath ?? manifest?.source?.logPath ?? null,
            present: Boolean(rawExists && manifest !== null)
          });
          orderById.set(entry.backupId, ledgerOrder);
          ledgerOrder += 1;
        }
      } catch {
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  for (const dirent of entries) {
    if (!dirent.isDirectory() || !dirent.name.startsWith("bkp-") || !isSafeFilename(dirent.name)) {
      continue;
    }
    if (byId.has(dirent.name)) continue;
    const bDir = join3(dir, dirent.name);
    const m = readManifestSummarySync(bDir, sessionId, dirent.name);
    if (!m) continue;
    const rawFilename = m.files?.rawLog?.filename ?? null;
    const rawPath = isSafeFilename(rawFilename) ? join3(bDir, rawFilename) : null;
    byId.set(dirent.name, {
      backupId: dirent.name,
      snapshotOnly: m.source?.kind === "sqlite-snapshot",
      sessionId,
      reason: m.reason ?? "unknown",
      isBaseline: m.isBaseline === true,
      createdAt: m.createdAt ?? null,
      encoding: m.source?.encoding ?? encodingOfFilename(rawFilename),
      rawLogFilename: rawFilename,
      bytes: m.files?.rawLog?.bytes ?? null,
      eventCount: typeof m.source?.eventCount === "number" ? m.source.eventCount : null,
      surfaceNodeCount: typeof m.source?.surfaceNodeCount === "number" ? m.source.surfaceNodeCount : null,
      sha256: m.files?.rawLog?.sha256 ?? null,
      backupDir: bDir,
      backupPath: rawPath,
      logPath: m.source?.logPath ?? null,
      present: Boolean(rawPath && fs.existsSync(rawPath))
    });
  }
  return [...byId.values()].sort(
    (a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) || (orderById.get(b.backupId) ?? -1) - (orderById.get(a.backupId) ?? -1) || b.backupId.localeCompare(a.backupId)
  );
}
function summarizeBackups(store, sessionId) {
  if (!store || typeof sessionId !== "string" || !sessionId) {
    return {
      count: 0,
      originalBackupId: null,
      latestBackupId: null,
      backupPath: null,
      createdAt: null,
      pendingRestore: null,
      items: []
    };
  }
  const backupStore = store instanceof SessionBackupStore ? store : new SessionBackupStore(store);
  const cacheKey = summaryCacheKey(backupStore, sessionId);
  const signature = backupSummarySignature(backupStore, sessionId);
  const cached = summaryCache.get(cacheKey);
  if (cached && cached.signature === signature) {
    return structuredClone(cached.value);
  }
  let present = [];
  let pending = null;
  try {
    present = listSessionBackups(backupStore, sessionId).filter((item) => item.present);
  } catch {
    present = [];
  }
  try {
    pending = readPendingRestore(backupStore, sessionId);
  } catch {
    pending = null;
  }
  const latest = present[0] ?? null;
  const chronological = [...present].reverse();
  const original = chronological.find((item) => item.isBaseline === true) ?? chronological.find((item) => item.reason === "bili-migration") ?? null;
  const primary = original ?? latest;
  let selected = present.slice(0, 10);
  if (original && !selected.some((item) => item.backupId === original.backupId)) {
    selected = [...present.slice(0, 9), original];
  }
  const items = selected.map((item) => ({
    backupId: item.backupId,
    snapshotOnly: item.snapshotOnly,
    createdAt: item.createdAt ?? null,
    bytes: typeof item.bytes === "number" ? item.bytes : null,
    eventCount: typeof item.eventCount === "number" ? item.eventCount : null,
    surfaceNodeCount: typeof item.surfaceNodeCount === "number" ? item.surfaceNodeCount : null,
    reason: item.reason ?? "unknown",
    isBaseline: item.isBaseline === true || original !== null && item.backupId === original.backupId,
    backupPath: item.backupPath ?? null
  }));
  const pendingMatch = pending ? present.find((item) => item.backupId === pending.backupId) ?? null : null;
  const summary = {
    count: present.length,
    originalBackupId: original?.backupId ?? null,
    latestBackupId: latest?.backupId ?? null,
    backupPath: primary?.backupPath ?? null,
    createdAt: primary?.createdAt ?? null,
    pendingRestore: pending ? {
      backupId: pending.backupId,
      backupPath: pendingMatch?.backupPath ?? join3(backupStore.backupDir(sessionId, pending.backupId), pending.rawLogFilename),
      targetPath: pending.targetPath ?? null
    } : null,
    items
  };
  if (summaryCache.size >= MAX_SUMMARY_CACHE_ENTRIES) {
    const oldestKey = summaryCache.keys().next().value;
    if (oldestKey !== void 0) summaryCache.delete(oldestKey);
  }
  summaryCache.set(cacheKey, {
    signature: backupSummarySignature(backupStore, sessionId),
    value: structuredClone(summary)
  });
  return summary;
}
function readPendingRestore(store, sessionId) {
  const backupStore = store instanceof SessionBackupStore ? store : new SessionBackupStore(store);
  if (typeof sessionId !== "string" || !sessionId) return null;
  const file = backupStore.pendingRestoreFile(sessionId);
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw makeError("BACKUP_RESTORE_INVALID", `Pending restore record unreadable: ${error?.message ?? error}`);
  }
  if (!record || typeof record !== "object" || record.kind !== PENDING_RESTORE_KIND || record.version !== FORMAT_VERSION || record.sessionId !== sessionId || !isSafeFilename(record.backupId) || !isSafeFilename(record.rawLogFilename) || record.encoding !== "zstd" && record.encoding !== "none" || typeof record.expectedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.expectedSha256) || typeof record.checksum !== "string" || record.checksum !== computePendingRestoreChecksum(record)) {
    throw makeError("BACKUP_RESTORE_INVALID", "Pending restore record failed integrity validation.");
  }
  return record;
}
function writePendingRestoreSync(backupStore, sessionId, { backupId, manifest, targetPath }) {
  const base = {
    kind: PENDING_RESTORE_KIND,
    version: FORMAT_VERSION,
    sessionId,
    backupId,
    expectedSha256: manifest.files.rawLog.sha256,
    rawLogFilename: manifest.source.rawLogFilename,
    encoding: manifest.source.encoding,
    targetPath,
    requestedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  const record = { ...base, checksum: computePendingRestoreChecksum(base) };
  writeAtomicJsonSync(backupStore.pendingRestoreFile(sessionId), record);
  invalidateBackupSummaryCache(backupStore, sessionId);
  return record;
}
function clearPendingRestoreSync(backupStore, sessionId) {
  try {
    fs.unlinkSync(backupStore.pendingRestoreFile(sessionId));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  } finally {
    invalidateBackupSummaryCache(backupStore, sessionId);
  }
}
async function executeColdRestoreLocked(backupStore, sessionId, verified, targetPath, options = {}) {
  const { backend, signal } = options;
  const { manifest, backupDir, rawLogPath } = verified;
  const targetFilename = basename2(targetPath);
  if (targetFilename !== manifest.source.rawLogFilename || encodingOfFilename(targetFilename) !== manifest.source.encoding) {
    throw makeError(
      "BACKUP_ENCODING_MISMATCH",
      `Refusing to restore "${manifest.source.rawLogFilename}" (${manifest.source.encoding}) onto "${targetFilename}".`
    );
  }
  let lease = null;
  let claimed = false;
  if (backend?.tracker && typeof backend.tracker.claimWrite === "function") {
    backend.tracker.claimWrite(sessionId);
    claimed = true;
  }
  try {
    signal?.throwIfAborted();
    if (backend && typeof backend.acquireLease === "function") {
      lease = await backend.acquireLease(sessionId, void 0, dirname(targetPath));
    }
    signal?.throwIfAborted();
    let safetyCopyPath = null;
    if (fs.existsSync(targetPath)) {
      const safetyName = `pre-restore-${timestampSlug()}-${randomBytes(4).toString("hex")}-${targetFilename}`;
      safetyCopyPath = join3(backupStore.dirFor(sessionId), safetyName);
      fs.mkdirSync(dirname(safetyCopyPath), { recursive: true, mode: 448 });
      copySynced(targetPath, safetyCopyPath);
    }
    const hadPendingBefore = fs.existsSync(backupStore.pendingRestoreFile(sessionId));
    writePendingRestoreSync(backupStore, sessionId, {
      backupId: verified.backupId,
      manifest,
      targetPath
    });
    const doRestoreFile = typeof options._atomicRestore === "function" ? options._atomicRestore : atomicRestoreTargetFile;
    try {
      doRestoreFile(targetPath, rawLogPath);
    } catch (restoreErr) {
      if (!hadPendingBefore) {
        try {
          clearPendingRestoreSync(backupStore, sessionId);
        } catch {
        }
      }
      throw restoreErr;
    }
    const postDigest = fileDigestSync(targetPath);
    if (postDigest.sha256 !== manifest.files.rawLog.sha256 || postDigest.bytes !== manifest.files.rawLog.bytes) {
      throw makeError(
        "BACKUP_VERIFICATION_FAILED",
        "Post-restore target file digest did not match verified backup SHA-256."
      );
    }
    backend?.coldLogMemo?.delete?.(sessionId);
    syncWeaveAuxStateOnRestore(backupStore, sessionId, backupDir, manifest, options);
    clearPendingRestoreSync(backupStore, sessionId);
    invalidateBackupSummaryCache(backupStore, sessionId);
    return {
      status: "restored",
      requiresReopen: false,
      backupId: verified.backupId,
      backupPath: rawLogPath,
      targetPath,
      safetyCopyPath
    };
  } finally {
    try {
      await lease?.release?.();
    } finally {
      if (claimed) backend.tracker.releaseClaim(sessionId);
    }
  }
}
async function restoreSessionBackup(store, options = {}) {
  const backupStore = store instanceof SessionBackupStore ? store : new SessionBackupStore(store);
  const {
    sessionId,
    backupId,
    sessions,
    backend,
    sessionPersistence,
    stockAdapter,
    logPath,
    signal
  } = options;
  if (typeof sessionId !== "string" || !sessionId) {
    throw makeError("BACKUP_RESTORE_INVALID", "Restore requires a non-empty sessionId.");
  }
  let resolvedBackupId = backupId;
  if (!resolvedBackupId) {
    const summary = summarizeBackups(backupStore, sessionId);
    resolvedBackupId = summary.originalBackupId ?? summary.latestBackupId;
    if (!resolvedBackupId) {
      throw makeError("BACKUP_NOT_FOUND", `No backup found for session "${sessionId}".`);
    }
  }
  const verified = verifySessionBackup(backupStore, sessionId, resolvedBackupId);
  if (!verified.ok) {
    throw makeError(
      verified.code === "BACKUP_ENCODING_MISMATCH" ? "BACKUP_ENCODING_MISMATCH" : "BACKUP_VERIFICATION_FAILED",
      `Backup "${resolvedBackupId}" failed verification (${verified.code}): ${verified.reason}`
    );
  }
  if (verified.manifest.source?.kind === "sqlite-snapshot") {
    throw makeError(
      "SQLITE_RESTORE_UNSUPPORTED",
      `Cannot hot-restore SQLite snapshot backup "${verified.backupId}" for session "${sessionId}" because the shared SQLite database cannot be replaced safely in-place. Exported snapshot remains at: ${verified.rawLogPath}`,
      { backupPath: verified.rawLogPath, backupId: verified.backupId }
    );
  }
  const targetPath = await routedRestorePath(verified, sessionId, options) ?? await resolveSessionLogPath({
    session: sessions?.get?.(sessionId),
    sessionId,
    backend,
    sessionPersistence,
    logPath,
    signal
  }) ?? verified.manifest.source.logPath;
  if (!targetPath) {
    throw makeError("BACKUP_RESTORE_INVALID", `Cannot determine target log path for session "${sessionId}".`);
  }
  const targetName = basename2(targetPath);
  if (targetName !== verified.manifest.source.rawLogFilename || encodingOfFilename(targetName) !== verified.manifest.source.encoding) {
    throw makeError(
      "BACKUP_ENCODING_MISMATCH",
      `Cannot restore backup "${verified.manifest.source.rawLogFilename}" (${verified.manifest.source.encoding}) onto "${targetName}".`
    );
  }
  const liveSession = sessions?.get?.(sessionId);
  const liveWriter = backend?.tracker?.writers?.get?.(sessionId);
  const isLive = Boolean(liveSession || liveWriter);
  if (isLive) {
    if (!stockAdapter || typeof stockAdapter.quarantine !== "function") {
      throw makeError(
        "BACKUP_RESTORE_UNAVAILABLE",
        "Cannot arm online restore because the host transaction adapter is unavailable; close DSH and restore offline."
      );
    }
    writePendingRestoreSync(backupStore, sessionId, {
      backupId: resolvedBackupId,
      manifest: verified.manifest,
      targetPath
    });
    if (liveWriter) {
      stockAdapter.quarantine(sessionId, liveWriter);
    }
    invalidateBackupSummaryCache(backupStore, sessionId);
    return {
      status: "armed",
      requiresReopen: true,
      backupId: resolvedBackupId,
      backupPath: verified.rawLogPath,
      targetPath
    };
  }
  const result = await executeColdRestoreLocked(backupStore, sessionId, verified, targetPath, options);
  invalidateBackupSummaryCache(backupStore, sessionId);
  return result;
}
async function applyPendingRestoreBeforeOpen(store, sessionId, options = {}) {
  const backupStore = store instanceof SessionBackupStore ? store : new SessionBackupStore(store);
  const pending = readPendingRestore(backupStore, sessionId);
  if (!pending) return null;
  const { backend, sessions, signal, logger } = options;
  if (sessions?.get?.(sessionId) || backend?.tracker?.writers?.has?.(sessionId)) {
    throw makeError(
      "RECOVERY_REQUIRED",
      "Refusing pending backup restore while a session or writer is still live."
    );
  }
  const verified = verifySessionBackup(backupStore, sessionId, pending.backupId, {
    expectedSourceSha256: pending.expectedSha256
  });
  if (!verified.ok) {
    throw makeError(
      "BACKUP_VERIFICATION_FAILED",
      `Armed restore backup "${pending.backupId}" failed verification (${verified.code}): ${verified.reason}`
    );
  }
  const routedPath = await routedRestorePath(verified, sessionId, options);
  let targetPath = routedPath ?? pending.targetPath;
  if (!routedPath && backend && typeof backend.findLog === "function") {
    const selected = await backend.findLog(sessionId, signal);
    const candidate = selected?.sourcePath ?? selected?.currentPath;
    if (typeof candidate === "string" && candidate.length > 0) {
      targetPath = resolve2(candidate);
    }
  }
  if (!targetPath) {
    throw makeError(
      "RECOVERY_REQUIRED",
      `Armed restore target path unavailable for session "${sessionId}".`
    );
  }
  const result = await executeColdRestoreLocked(
    backupStore,
    sessionId,
    verified,
    targetPath,
    options
  );
  invalidateBackupSummaryCache(backupStore, sessionId);
  logger?.warn?.(
    `[compaction-weave] Restored session "${sessionId}" from verified backup ${pending.backupId} before opening.`
  );
  return result;
}

// lib/transaction.js
var digest = (bytes) => createHash5("sha256").update(bytes).digest("hex");
var SAME = (a, b) => JSON.stringify(a) === JSON.stringify(b);
var installed = /* @__PURE__ */ new WeakMap();
async function persistCloserSafely(backend, storedLog, closer) {
  if (Number.isSafeInteger(storedLog?.tornTruncateTo) && typeof backend.truncateTornTail === "function") {
    await backend.truncateTornTail(storedLog.meta, storedLog.tornTruncateTo);
  }
  const recoveredTail = Array.isArray(storedLog?.recoveredTail) ? storedLog.recoveredTail : [];
  await backend.persistBatch(storedLog.meta, [...recoveredTail, closer], true, storedLog.inheritedEventCount);
}
function refuse(message) {
  const e = new Error(`Weave transaction adapter: ${message}`);
  e.code = "RECOVERY_REQUIRED";
  return e;
}
function prototypeMethod(object, name2) {
  return Object.getPrototypeOf(object)?.[name2];
}
function checkMethods(object, group) {
  for (const [name2, expected] of Object.entries(HOST_FINGERPRINTS[group])) {
    const fn = prototypeMethod(object, name2);
    if (typeof fn !== "function") throw refuse(`unsupported ${group}.${name2}; host compatibility must be reviewed before compaction`);
    const src = Function.prototype.toString.call(fn);
    const allowedRaw = Array.isArray(expected) ? expected : [expected];
    if (allowedRaw.includes(digest(src))) continue;
    const normExpected = HOST_NORMALIZED_FINGERPRINTS[group]?.[name2];
    const allowedNorm = normExpected ? Array.isArray(normExpected) ? normExpected : [normExpected] : [];
    if (allowedNorm.includes(digest(normalizeHostMethodSource(src)))) continue;
    throw refuse(`unsupported ${group}.${name2}; host compatibility must be reviewed before compaction`);
  }
}
function fileDigest(file, limit = Infinity) {
  const fd = fs2.openSync(file, "r"), hash2 = createHash5("sha256"), chunk = Buffer.alloc(1024 * 1024);
  let position = 0;
  try {
    while (position < limit) {
      const size = fs2.readSync(fd, chunk, 0, Math.min(chunk.length, limit - position), position);
      if (!size) break;
      hash2.update(chunk.subarray(0, size));
      position += size;
    }
  } finally {
    fs2.closeSync(fd);
  }
  return { bytes: position, sha256: hash2.digest("hex") };
}
function writeNew(file, bytes) {
  const fd = fs2.openSync(file, "wx", 384);
  try {
    fs2.writeFileSync(fd, bytes);
    fs2.fsyncSync(fd);
  } finally {
    fs2.closeSync(fd);
  }
}
function copySynced2(source, destination) {
  const input = fs2.openSync(source, "r"), buffer = Buffer.alloc(1024 * 1024), hash2 = createHash5("sha256");
  let output, position = 0;
  try {
    output = fs2.openSync(destination, "wx", 384);
    for (; ; ) {
      const size = fs2.readSync(input, buffer, 0, buffer.length, position);
      if (!size) break;
      hash2.update(buffer.subarray(0, size));
      let written = 0;
      while (written < size) written += fs2.writeSync(output, buffer, written, size - written, position + written);
      position += size;
    }
    fs2.fsyncSync(output);
  } finally {
    if (output !== void 0) fs2.closeSync(output);
    fs2.closeSync(input);
  }
  return { bytes: position, sha256: hash2.digest("hex") };
}
function atomicRestore(target, backup) {
  const temp = `${target}.weave-restore-${randomUUID4()}.tmp`;
  try {
    copySynced2(backup, temp);
    try {
      atomicReplaceSync(temp, target);
    } catch (err) {
      if (err && typeof err === "object" && !err.storageTarget) err.storageTarget = "transaction/session-restore";
      throw err;
    }
  } finally {
    try {
      fs2.unlinkSync(temp);
    } catch {
    }
  }
}
function verifyFiles(target, record, journal) {
  const file = journal.fileFor(record.sessionId, record.compactionId), backup = file + ".rollback", tailFile = file + ".tail", meta = record.atomic;
  if (meta?.version !== 1 || !Number.isSafeInteger(meta.beforeBytes) || meta.beforeBytes < 1 || !Number.isSafeInteger(meta.beforeEvents) || meta.beforeEvents < 0 || !Number.isSafeInteger(meta.tailBytes) || meta.tailBytes < 1 || !/^[a-f0-9]{64}$/.test(meta.beforeHash ?? "") || !/^[a-f0-9]{64}$/.test(meta.tailHash ?? "")) throw refuse("invalid recovery manifest; preserving all files");
  const actual = fileDigest(backup), tail = fs2.readFileSync(tailFile);
  if (actual.sha256 !== meta.beforeHash || actual.bytes !== meta.beforeBytes || digest(tail) !== meta.tailHash || tail.length !== meta.tailBytes) throw refuse("backup/tail integrity check failed");
  const size = fs2.statSync(target).size;
  if (fileDigest(target, meta.beforeBytes).sha256 !== meta.beforeHash || size < meta.beforeBytes) throw refuse("stored prefix diverged; refusing to overwrite unrelated history");
  if (meta.restored === true) return { backup, tail, meta, size };
  if (meta.restored !== void 0) throw refuse("invalid restored marker");
  if (record.phase !== "committed" && size > meta.beforeBytes + tail.length) throw refuse("newer history exists after the transaction; refusing to discard it");
  const trailing = Math.min(tail.length, size - meta.beforeBytes), fd = fs2.openSync(target, "r"), check = Buffer.alloc(trailing);
  try {
    let read = 0;
    while (read < check.length) {
      const n = fs2.readSync(fd, check, read, check.length - read, meta.beforeBytes + read);
      if (!n) throw refuse("unexpected EOF");
      read += n;
    }
  } finally {
    fs2.closeSync(fd);
  }
  if (!check.equals(tail.subarray(0, trailing))) throw refuse("stored tail diverged; preserving unrelated changes");
  if (record.phase === "committed" && trailing !== tail.length) throw refuse("durable success decision has an incomplete event tail");
  return { backup, tail, meta, size };
}
var INTERRUPTED_COMPACTION_ERROR = "Weave closed interrupted compaction before loading this session.";
function nextEventSeq(events) {
  if (!Array.isArray(events) || events.length === 0) return 0;
  const lastSeq = events.at(-1)?.seq;
  return Number.isSafeInteger(lastSeq) ? lastSeq + 1 : events.length;
}
function classifyUnmatchedWeaveCompactionStart(events) {
  if (!Array.isArray(events) || events.length === 0) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "compaction/end") return null;
    if (ev.type === "session/end-seed") return null;
    if (ev.type === "compaction/start") {
      const cid = ev.data?.compactionId;
      if (typeof cid !== "string" || !cid.startsWith("weave-")) return null;
      const laterSurfaceOps = events.filter(
        (later) => later && later.seq > ev.seq && later.surfaceOp && later.surfaceOp !== "append"
      );
      if (laterSurfaceOps.length === 0) {
        return { start: ev, completedReplacement: false };
      }
      if (cid.startsWith("weave-snip-") && laterSurfaceOps.every(
        (later) => later.type === "user/message" && later.data?.source?.compactionId === cid
      )) {
        return { start: ev, completedReplacement: true };
      }
      return null;
    }
  }
  return null;
}
function findUnmatchedWeaveCompactionStart(events) {
  return classifyUnmatchedWeaveCompactionStart(events)?.start ?? null;
}
function markRunningResumableInterrupted(state, id, failureThreshold = 3) {
  if (!state || typeof state.read !== "function" || typeof state.update !== "function") return false;
  let existing;
  try {
    existing = validateResumableCompaction(state.read(id)?.resumableCompaction);
  } catch {
    return false;
  }
  if (!existing || existing.status !== "running") return false;
  const limit = Number.isInteger(failureThreshold) && failureThreshold >= 1 ? failureThreshold : 3;
  let updated = false;
  state.update(id, (current) => {
    const valid = validateResumableCompaction(current?.resumableCompaction);
    if (!valid || valid.status !== "running") return current;
    const nextConsecutive = (valid.consecutiveFailures ?? 0) + 1;
    updated = true;
    return {
      ...current,
      resumableCompaction: {
        ...valid,
        status: current?.stopped === true || nextConsecutive >= limit ? "paused_failure" : "interrupted",
        interruptReason: "crash",
        consecutiveFailures: nextConsecutive,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      }
    };
  });
  return updated;
}
var StockTransactionAdapter = class {
  constructor(backend, sessions, logger) {
    checkMethods(backend, "backend");
    if (!(backend.tracker?.writers instanceof Map)) throw refuse("JSONL writer registry unavailable");
    this.backend = backend;
    this.sessions = sessions;
    this.logger = logger;
    this.roots = /* @__PURE__ */ new Map();
    this.backupStores = /* @__PURE__ */ new Map();
    this.blocked = /* @__PURE__ */ new Set();
    this.openOriginal = backend.open;
    this.openDescriptor = Object.getOwnPropertyDescriptor(backend, "open");
    const adapter = this;
    this.openWrapper = async function(id, access, options) {
      if (access === "write") await adapter.recoverBeforeOpen(id, options?.signal);
      return adapter.openOriginal.call(this, id, access, options);
    };
    backend.open = this.openWrapper;
  }
  register(journal, state, failureThreshold, backupStore) {
    this.roots.set(resolve3(journal.root), { journal, state, failureThreshold });
    if (backupStore) this.registerBackupStore(backupStore, { stateStore: state, journal });
  }
  registerBackupStore(backupStore, options = {}) {
    if (!backupStore?.root) return;
    this.backupStores.set(resolve3(backupStore.root), {
      backupStore,
      stateStore: options.stateStore,
      journal: options.journal,
      continuationProgressRoot: options.continuationProgressRoot
    });
  }
  assertSupported(session) {
    checkMethods(session, "session");
    checkMethods(session.surface, "surface");
    if (this.sessions.get(session.id) !== session) throw refuse("Session is not the current live owner");
    const isLegacySessionCtor = typeof session.constructor?.create === "function";
    const isDataSessionCtor = typeof session.constructor?.fromData === "function" && session.data?.writable === true && typeof session.data?.append === "function" && typeof session.data?.snapshotEvents === "function";
    if (session.header?.version !== 4 || !isLegacySessionCtor && !isDataSessionCtor) {
      throw refuse("unsupported Session format");
    }
    const h = this.backend.tracker.writers.get(session.id);
    if (!h || h.id !== session.id || h.access !== "write" || h.closing || !h.lease || !h.state?.materialized) throw refuse("live durable writer/lease unavailable");
    checkMethods(h, "handle");
    if (session.commit !== prototypeMethod(session, "commit") || session.publicationEntry !== prototypeMethod(session, "publicationEntry")) throw refuse("Session publication is wrapped by another extension");
    if (this.blocked.has(session.id)) throw refuse("writer is quarantined until cold recovery");
    return h;
  }
  probeSupport(session) {
    if (this.blocked.has(session?.id)) throw refuse("writer is quarantined until cold recovery");
    try {
      return { ok: true, handle: this.assertSupported(session) };
    } catch (error) {
      if (error?.code === "RECOVERY_REQUIRED") return { ok: false, reason: error.message, error };
      throw error;
    }
  }
  createShadowSession(session) {
    if (typeof session.constructor.create === "function") {
      const shadow2 = session.constructor.create(session.id);
      shadow2.header = session.header;
      shadow2.inheritedEventCount = session.inheritedEventCount;
      shadow2.surfaceManager.projections = session.surface.projections;
      return shadow2;
    }
    const shadowLog = [];
    const shadowData = {
      header: { ...session.header, isSeeded: false },
      inheritedEventCount: 0,
      isEmpty: true,
      writable: true,
      get seq() {
        return shadowLog.length;
      },
      eventAt: (seq) => shadowLog[seq],
      snapshotEvents: (from = 0, to = shadowLog.length) => shadowLog.slice(from, to),
      append: (events) => {
        shadowLog.push(...events);
      },
      evaluateState: () => void 0
    };
    const shadow = session.constructor.fromData(shadowData, {
      mode: "create",
      projections: session.surface.projections
    });
    shadow.header = session.header;
    shadow.inheritedEventCount = session.inheritedEventCount;
    shadowData.header = session.header;
    shadowData.inheritedEventCount = session.inheritedEventCount;
    return shadow;
  }
  stage(session, build) {
    this.assertSupported(session);
    const shadow = this.createShadowSession(session);
    for (const event of session.snapshotEvents()) shadow.commit(event, void 0);
    const before = session.seq, result = build(shadow), events = shadow.snapshotEvents(before);
    const isValidLegacyBatch = events.length === 2 && events[0].type === "user/message" && events[0].data.source?.kind === "compact-checkpoint" && events[1].type === "compaction/end";
    const isValidShadowBatch = events.length === 3 && events[0].type === "compaction/summary" && events[1].type === "user/message" && events[1].data.source?.kind === "compact-checkpoint" && events[2].type === "compaction/end";
    if (!isValidShadowBatch && !isValidLegacyBatch) throw refuse("unexpected staged event batch");
    return { before, events, result, nodes: [...shadow.surface.nodes] };
  }
  // All fallible asynchronous work finishes before entering handle.run's short
  // synchronous section. No live Session event can interleave inside that block.
  async commit(engine, session, record, staged, signal) {
    const h = this.assertSupported(session), journal = engine.journal;
    const encoded = Buffer.from(await this.backend.encodeEventBatch(staged.events));
    await engine._flushSession(session);
    signal?.throwIfAborted();
    return h.run("weave-commit", () => {
      signal?.throwIfAborted();
      this.assertSupported(session);
      if (h.state.tornTruncateTo !== void 0 || h.state.recoveredTail?.length) {
        throw refuse("session has unrecovered persistence tail; retry after recovery completes");
      }
      if (session.seq !== staged.before || h.state.cursor !== staged.before || h.buffered.length) {
        throw Object.assign(
          new Error("session changed during commit preparation; retry after it is idle"),
          { code: "SPAN_CHANGED" }
        );
      }
      const location = this.backend.locate(session.header);
      if (location?.kind !== "jsonl") throw refuse("unsupported persistence location");
      const target = location.path, file = journal.fileFor(session.id, record.compactionId), backup = file + ".rollback", tailFile = file + ".tail";
      fs2.mkdirSync(dirname2(file), { recursive: true, mode: 448 });
      const statBefore = fs2.statSync(target);
      const copied = copySynced2(target, backup);
      writeNew(tailFile, encoded);
      const statAfter = fs2.statSync(target), backupStat = fs2.statSync(backup);
      const unchanged = statBefore.size === copied.bytes && statAfter.size === copied.bytes && statBefore.mtimeMs === statAfter.mtimeMs && backupStat.size === copied.bytes;
      const before = unchanged ? copied : fileDigest(target);
      if (!unchanged && !SAME(before, fileDigest(backup))) throw refuse("backup differs from the held writer file");
      const atomic = { version: 1, beforeBytes: before.bytes, beforeHash: before.sha256, beforeEvents: staged.before, tailBytes: encoded.length, tailHash: digest(encoded) };
      let current = { ...record, sessionId: session.id, atomic, phase: "committing" }, decided = false;
      journal.recordSync(current);
      try {
        this.checkpoint?.("before-append", { session, record: current });
        const fd = fs2.openSync(target, "a");
        try {
          fs2.writeFileSync(fd, encoded);
          fs2.fsyncSync(fd);
        } finally {
          fs2.closeSync(fd);
        }
        this.checkpoint?.("after-append", { session, record: current });
        signal?.throwIfAborted();
        journal.recordSync({ ...current, phase: "committed" });
        decided = true;
        this.checkpoint?.("after-decision", { session, record: current });
        engine.sessionState.update(session.id, (state) => clearBreakerState(state));
        this.checkpoint?.("after-state", { session, record: current });
        h.state.cursor += staged.events.length;
        h.state.primed = void 0;
        h.observedLength = h.state.cursor;
        this.backend.coldLogMemo?.delete(session.id);
        const originalEnqueue = h.enqueueLive, expected = new Map(staged.events.map((e) => [e.seq, e]));
        h.enqueueLive = function(event, ...args) {
          if (expected.has(event.seq)) {
            if (!SAME(event, expected.get(event.seq))) throw refuse("publication differs from durable transaction");
            expected.delete(event.seq);
            return;
          }
          return originalEnqueue.call(this, event, ...args);
        };
        try {
          for (const event of staged.events) session.commit(event, session.publicationEntry());
          if (expected.size) throw refuse("durable events did not pass the live persistence router");
          if (!SAME(session.surface.nodes, staged.nodes)) throw refuse("published surface differs from staged surface");
        } finally {
          h.enqueueLive = originalEnqueue;
        }
        try {
          this.backend.notifyFlushed?.(session.id);
        } catch {
        }
        this.checkpoint?.("after-publish", { session, record: current });
        return staged.result;
      } catch (error) {
        if (decided) {
          this.quarantine(session.id, h);
          throw refuse(`commit is durable but publication failed; reopen the session: ${safeErrorText(error)}`);
        }
        try {
          verifyFiles(target, current, journal);
          atomicRestore(target, backup);
          if (!SAME(fileDigest(target), before)) throw refuse("restored backup differs");
          this.backend.coldLogMemo?.delete(session.id);
          try {
            this.backend.notifyFlushed?.(session.id);
          } catch {
          }
          const reason = signal?.aborted ? "cancelled" : "failed";
          current = { ...current, failureKind: reason, atomic: { ...atomic, restored: true } };
          journal.recordSync(current);
          engine.sessionState.update(session.id, (state) => {
            const failures = Math.max(state.failures, record.failuresBefore ?? 0);
            return { ...state, failures, stopped: failures >= engine.config.failureThreshold };
          });
          error.atomicRolledBack = true;
        } catch (rollbackError) {
          this.quarantine(session.id, h);
          throw refuse(`backup restoration failed; journal retained: ${safeErrorText(rollbackError)}`);
        }
        throw error;
      }
    });
  }
  quarantine(id, handle) {
    this.blocked.add(id);
    handle.persistContiguous = async () => {
      throw refuse("writer quarantined; restart for backup recovery");
    };
  }
  async recoverBeforeOpen(id, signal) {
    const backupCandidates = [...this.backupStores.values()];
    const seenBackupRoots = new Set(this.backupStores.keys());
    for (const entry of this.roots.values()) {
      const siblingRoot = resolve3(join4(dirname2(entry.journal.root), "backups"));
      if (seenBackupRoots.has(siblingRoot)) continue;
      seenBackupRoots.add(siblingRoot);
      backupCandidates.push({
        backupStore: new SessionBackupStore({ root: siblingRoot }),
        stateStore: entry.state,
        journal: entry.journal
      });
    }
    for (const candidate of backupCandidates) {
      const pending = readPendingRestore(candidate.backupStore, id);
      if (!pending) continue;
      if (this.sessions.get(id) || this.backend.tracker.writers.has(id)) {
        throw refuse("refusing pending backup restore while a session/writer is live");
      }
      await applyPendingRestoreBeforeOpen(candidate.backupStore, id, {
        backend: this.backend,
        sessions: this.sessions,
        stateStore: candidate.stateStore,
        journal: candidate.journal,
        continuationProgressRoot: candidate.continuationProgressRoot,
        signal,
        logger: this.logger
      });
      const stateStoresToClear = /* @__PURE__ */ new Set();
      if (candidate.stateStore) stateStoresToClear.add(candidate.stateStore);
      for (const entry of this.roots.values()) {
        if (entry.state) stateStoresToClear.add(entry.state);
      }
      for (const store of stateStoresToClear) {
        try {
          clearResumableCompaction(store, id);
        } catch {
        }
        try {
          clearPendingContinuation(store, id);
        } catch {
        }
      }
      this.blocked.delete(id);
      try {
        this.backend.notifyFlushed?.(id);
      } catch {
      }
      return;
    }
    const atomicRecords = [];
    const startedRecords = [];
    for (const entry of this.roots.values()) for (const record of await entry.journal.pending(id)) {
      if (record.corrupt) throw refuse("corrupt recovery journal");
      if (record.atomic) atomicRecords.push({ ...entry, record: { ...record, sessionId: id } });
      else if (record.phase === "started") startedRecords.push({ ...entry, record: { ...record, sessionId: id } });
    }
    const backend = this.backend;
    if (atomicRecords.length || startedRecords.length) {
      if (this.sessions.get(id) || backend.tracker.writers.has(id)) throw refuse("refusing disk recovery while a session/writer is live");
      backend.tracker.claimWrite(id);
      let lease;
      try {
        const selected = await backend.findLog(id, signal);
        if (!selected) throw refuse("session log is missing");
        lease = await backend.acquireLease(id, void 0, dirname2(selected.currentPath));
        for (const { journal, state, failureThreshold, record } of atomicRecords) {
          signal?.throwIfAborted();
          const verified = verifyFiles(selected.currentPath, record, journal);
          if (record.phase === "committed") {
            await journal.clear(id, record.compactionId);
            continue;
          }
          if (verified.meta.restored !== true) {
            atomicRestore(selected.currentPath, verified.backup);
            if (fileDigest(selected.currentPath).sha256 !== verified.meta.beforeHash) throw refuse("cold recovery verification failed");
            record.atomic = { ...record.atomic, restored: true };
            journal.recordSync(record);
            try {
              backend.notifyFlushed?.(id);
            } catch {
            }
          }
          backend.coldLogMemo?.delete(id);
          const restoredLog = await backend.readStoredLog(selected.currentPath, id, signal);
          const start = restoredLog.events.find((e) => e.type === "compaction/start" && e.data.compactionId === record.compactionId);
          const end = restoredLog.events.find((e) => e.type === "compaction/end" && e.data.compactionId === record.compactionId);
          if (!start) throw refuse("restored log has no matching compaction start");
          if (!end) {
            if (restoredLog.events.some((e) => e.type === "session/end-seed" && e.seq > start.seq)) throw refuse("restored lifecycle crosses an end-seed marker");
            const closer = { type: "compaction/end", seq: nextEventSeq(restoredLog.events), time: Date.now(), data: { ...start.data, error: "Weave restored the failed transaction backup before loading this session." } };
            await persistCloserSafely(backend, restoredLog, closer);
            backend.coldLogMemo?.delete(id);
            await backend.readStoredLog(selected.currentPath, id, signal);
          }
          const reason = record.failureKind ?? "interrupted";
          state.update(id, (current) => {
            const failures = Math.max(current.failures, (record.failuresBefore ?? 0) + (reason === "cancelled" ? 0 : 1));
            const next = { ...current, failures, stopped: failures >= failureThreshold };
            const validResumable = validateResumableCompaction(current?.resumableCompaction);
            if (validResumable && validResumable.status === "running") {
              const nextConsecutive = (validResumable.consecutiveFailures ?? 0) + (reason === "cancelled" ? 0 : 1);
              next.resumableCompaction = {
                ...validResumable,
                status: next.stopped || nextConsecutive >= failureThreshold ? "paused_failure" : "interrupted",
                interruptReason: "crash",
                consecutiveFailures: nextConsecutive,
                updatedAt: (/* @__PURE__ */ new Date()).toISOString()
              };
            }
            return next;
          });
          journal.recordSync({ ...record, failureKind: reason });
          this.checkpoint?.("after-cold-restore", { record });
          this.blocked.delete(id);
          this.logger?.warn?.(`[compaction-weave] Restored failed transaction ${record.compactionId} from verified backup before loading ${id}.`);
        }
        for (const { journal, state, failureThreshold, record } of startedRecords) {
          signal?.throwIfAborted();
          backend.coldLogMemo?.delete(id);
          const storedLog = await backend.readStoredLog(selected.currentPath, id, signal);
          const start = storedLog.events.find((e) => e.type === "compaction/start" && e.data?.compactionId === record.compactionId);
          const end = storedLog.events.find((e) => e.type === "compaction/end" && e.data?.compactionId === record.compactionId);
          const replacement = storedLog.events.find(
            (e) => e.type === "user/message" && e.data?.source?.kind === "compact-checkpoint" && e.data?.source?.compactionId === record.compactionId && e.surfaceOp && e.surfaceOp !== "append"
          );
          if (replacement) continue;
          if (start) {
            if (typeof start.data?.compactionId === "string" && start.data.compactionId.startsWith("weave-")) {
              if (!end && !storedLog.events.some((e) => e.type === "session/end-seed" && e.seq > start.seq)) {
                const closer = {
                  type: "compaction/end",
                  seq: nextEventSeq(storedLog.events),
                  time: Date.now(),
                  data: { ...start.data, error: INTERRUPTED_COMPACTION_ERROR }
                };
                await persistCloserSafely(backend, storedLog, closer);
                backend.coldLogMemo?.delete(id);
                await backend.readStoredLog(selected.currentPath, id, signal);
              }
              await journal.clear(id, record.compactionId);
              markRunningResumableInterrupted(state, id, failureThreshold);
              this.blocked.delete(id);
              this.logger?.warn?.(`[compaction-weave] Closed interrupted compaction ${record.compactionId} before loading ${id}.`);
            }
          } else if (Number.isSafeInteger(record.startEventSeq) && storedLog.events.length <= record.startEventSeq) {
            await journal.clear(id, record.compactionId);
            markRunningResumableInterrupted(state, id, failureThreshold);
            this.blocked.delete(id);
          }
        }
      } finally {
        try {
          await lease?.release();
        } finally {
          backend.tracker.releaseClaim(id);
        }
      }
    }
    if (this.sessions.get(id) || backend.tracker.writers.has(id)) return;
    for (const entry of this.roots.values()) {
      markRunningResumableInterrupted(entry.state, id, entry.failureThreshold);
    }
    if (typeof backend.findLog !== "function" || typeof backend.readStoredLog !== "function" || typeof backend.persistBatch !== "function") {
      return;
    }
    let peekSelected;
    try {
      peekSelected = await backend.findLog(id, signal);
    } catch {
      return;
    }
    if (!peekSelected?.currentPath) return;
    let peekLog;
    try {
      peekLog = await backend.readStoredLog(peekSelected.currentPath, id, signal);
    } catch {
      return;
    }
    if (!findUnmatchedWeaveCompactionStart(peekLog?.events)) return;
    if (this.sessions.get(id) || backend.tracker.writers.has(id)) return;
    backend.tracker.claimWrite(id);
    let orphanLease;
    try {
      const selected = await backend.findLog(id, signal);
      if (!selected?.currentPath) return;
      orphanLease = await backend.acquireLease(id, void 0, dirname2(selected.currentPath));
      signal?.throwIfAborted();
      backend.coldLogMemo?.delete(id);
      const storedLog = await backend.readStoredLog(selected.currentPath, id, signal);
      const orphan = classifyUnmatchedWeaveCompactionStart(storedLog?.events);
      if (!orphan) return;
      const orphanStart = orphan.start;
      const closer = {
        type: "compaction/end",
        seq: nextEventSeq(storedLog.events),
        time: Date.now(),
        data: orphan.completedReplacement ? { ...orphanStart.data } : { ...orphanStart.data, error: INTERRUPTED_COMPACTION_ERROR }
      };
      await persistCloserSafely(backend, storedLog, closer);
      backend.coldLogMemo?.delete(id);
      await backend.readStoredLog(selected.currentPath, id, signal);
      for (const entry of this.roots.values()) {
        markRunningResumableInterrupted(entry.state, id, entry.failureThreshold);
      }
      this.blocked.delete(id);
      this.logger?.warn?.(`[compaction-weave] Closed orphan compaction ${orphanStart.data.compactionId} before loading ${id}.`);
    } finally {
      try {
        await orphanLease?.release();
      } finally {
        backend.tracker.releaseClaim(id);
      }
    }
  }
  dispose() {
    if (Object.getOwnPropertyDescriptor(this.backend, "open")?.value === this.openWrapper) {
      if (this.openDescriptor) Object.defineProperty(this.backend, "open", this.openDescriptor);
      else delete this.backend.open;
    }
    installed.delete(this.backend);
  }
};
function installStockTransactionAdapter(backend, sessions, logger) {
  let adapter = installed.get(backend);
  if (!adapter) {
    adapter = new StockTransactionAdapter(backend, sessions, logger);
    installed.set(backend, adapter);
  }
  return adapter;
}

// lib/attachments.js
import { createHash as createHash6, randomUUID as randomUUID5 } from "node:crypto";
import { mkdir, open as open2, rename as rename2, rm, stat } from "node:fs/promises";
import { join as join5 } from "node:path";
var tryDigestOf = (ref) => {
  const match = /^sha256:([a-f0-9]{64})$/.exec(ref?.attachmentId ?? "");
  if (!match || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) return null;
  return match[1];
};
var digestOf = (ref) => {
  const digest2 = tryDigestOf(ref);
  if (!digest2) throw new Error("attachment reference is not a verified host content address");
  return digest2;
};
var isMissingAttachmentCode = (code) => code === "ATTACHMENT_NOT_FOUND" || code === "ENOENT";
var isMissingAttachmentError = (error) => {
  if (!error || typeof error !== "object") return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return false;
  if (isMissingAttachmentCode(error.code)) return true;
  const cause = error.cause;
  if (cause && typeof cause === "object" && cause.name !== "AbortError" && cause.name !== "TimeoutError") {
    return isMissingAttachmentCode(cause.code);
  }
  return false;
};
var isNonNegSafeInt = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
var archivedBlobMissingError = (message = "archived attachment blob missing") => Object.assign(new Error(message), { code: "ARCHIVED_BLOB_MISSING" });
function visitEntryBlocks(entry, onBlock) {
  for (const content of [entry?.blocks, entry?.event?.data?.content, entry?.event?.data?.message?.content]) {
    if (!Array.isArray(content)) continue;
    let imageIndex = 0;
    for (const block of content) {
      if (block?.type === "image") {
        onBlock(block, { scope: "content", imageIndex });
        imageIndex += 1;
      } else if (block?.type === "file") {
        onBlock(block, { scope: "content", imageIndex: -1 });
      }
    }
  }
  for (const source of [entry?.source, entry?.event?.data?.source, entry?.event?.data?.message?.source]) {
    if (!Array.isArray(source?.preserved)) continue;
    for (const message of source.preserved) {
      if (!Array.isArray(message?.blocks)) continue;
      for (const block of message.blocks) {
        if (block?.type === "image" || block?.type === "file") {
          onBlock(block, { scope: "preserved", imageIndex: -1 });
        }
      }
    }
  }
}
function collectEntryImageIds(entry, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const ids = /* @__PURE__ */ new Set();
  visitEntryBlocks(entry, (block) => {
    if (block?.type !== "image") return;
    const ref = block.attachment;
    const digest2 = allowForeignFallback ? tryDigestOf(ref) : digestOf(ref);
    if (digest2) ids.add(ref.attachmentId);
  });
  return ids;
}
function collectEntryFileIds(entry, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const ids = /* @__PURE__ */ new Set();
  visitEntryBlocks(entry, (block) => {
    if (block?.type !== "file") return;
    const ref = block.attachment;
    const digest2 = allowForeignFallback ? tryDigestOf(ref) : digestOf(ref);
    if (digest2) ids.add(ref.attachmentId);
  });
  return ids;
}
function sanitizeAttachmentBasename(name2) {
  if (typeof name2 !== "string") return "";
  const cleaned = name2.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").replace(/[<>]/g, "").trim();
  if (!cleaned) return "";
  const segments = cleaned.split(/[\\/]+/).filter(Boolean);
  const leaf = (segments.length > 0 ? segments[segments.length - 1] : cleaned).trim();
  if (!leaf || leaf === "." || leaf === "..") return "";
  return leaf.length > 80 ? leaf.slice(0, 80).trimEnd() : leaf;
}
function sanitizeAttachmentMediaType(mediaType) {
  if (typeof mediaType !== "string") return "";
  return mediaType.replace(/[\r\n\t\x00-\x1f\x7f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}
function buildMissingFileNoticeMeta(ref) {
  const name2 = sanitizeAttachmentBasename(ref?.name);
  const mediaType = sanitizeAttachmentMediaType(ref?.mediaType || ref?.mimeType || "");
  return {
    type: "file",
    attachmentId: ref.attachmentId,
    bytes: ref.bytes,
    ...name2 ? { name: name2 } : {},
    ...mediaType ? { mediaType } : {}
  };
}
function collectOffloadedOnlyImageIds(entries, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const candidateOffloaded = /* @__PURE__ */ new Set();
  const blocked = /* @__PURE__ */ new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const offloadedIndexes = new Set(
      Array.isArray(entry?.snapshot?.offloadedImageIndexes) ? entry.snapshot.offloadedImageIndexes.filter(isNonNegSafeInt) : []
    );
    visitEntryBlocks(entry, (block, { scope, imageIndex }) => {
      const ref = block.attachment;
      const digest2 = allowForeignFallback ? tryDigestOf(ref) : digestOf(ref);
      if (!digest2) return;
      const attachmentId = ref.attachmentId;
      if (block.type === "file") {
        blocked.add(attachmentId);
        return;
      }
      const isOffloadedImage = scope === "preserved" ? block.offloaded === true : block.offloaded === true || offloadedIndexes.has(imageIndex);
      if (isOffloadedImage) candidateOffloaded.add(attachmentId);
      else blocked.add(attachmentId);
    });
  }
  for (const id of blocked) candidateOffloaded.delete(id);
  return candidateOffloaded;
}
function attachmentReferences(entries, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const found = /* @__PURE__ */ new Map();
  for (const entry of entries) {
    visitEntryBlocks(entry, (item) => {
      const ref = item.attachment;
      if (allowForeignFallback) {
        if (!tryDigestOf(ref)) return;
      } else {
        digestOf(ref);
      }
      const key = item.type + ":" + ref.attachmentId;
      if (found.has(key) && found.get(key).ref.bytes !== ref.bytes) throw new Error("conflicting attachment byte counts");
      found.set(key, { type: item.type, ref });
    });
  }
  return [...found.values()];
}
async function statAttachment(dir, ref) {
  const digest2 = digestOf(ref);
  let info;
  try {
    info = await stat(join5(dir, "attachments", digest2 + ".blob"));
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error("attachment missing or size mismatch");
    throw new Error(`archived attachment unreadable (${error?.code ?? "I/O error"})`);
  }
  if (!info.isFile() || info.size !== ref.bytes) throw new Error("attachment missing or size mismatch");
  return info;
}
async function readAttachmentPage(dir, ref, offset = 0, limit = 32768, signal) {
  const digest2 = digestOf(ref);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > ref.bytes || !Number.isSafeInteger(limit) || limit < 1 || limit > 32768) throw new Error("invalid attachment byte page");
  let handle;
  try {
    handle = await open2(join5(dir, "attachments", digest2 + ".blob"), "r");
  } catch (error) {
    if (error?.code === "ENOENT") throw archivedBlobMissingError("archived attachment blob missing");
    throw new Error(`archived attachment unreadable (${error?.code ?? "I/O error"})`);
  }
  const hash2 = createHash6("sha256"), chunks = [];
  let count = 0;
  try {
    const buffer = Buffer.alloc(65536);
    for (; ; ) {
      signal?.throwIfAborted();
      let bytesRead;
      try {
        ({ bytesRead } = await handle.read(buffer, 0, buffer.length, count));
      } catch (error) {
        if (error?.name === "AbortError" || signal?.aborted) throw error;
        throw new Error(`archived attachment unreadable (${error?.code ?? "I/O error"})`);
      }
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash2.update(chunk);
      const start = Math.max(0, offset - count), end = Math.min(bytesRead, offset + limit - count);
      if (end > start) chunks.push(Buffer.from(chunk.subarray(start, end)));
      count += bytesRead;
    }
    if (count !== ref.bytes || hash2.digest("hex") !== digest2) throw new Error("archived attachment failed full size/SHA-256 verification");
    const bytes = Buffer.concat(chunks);
    const next = offset + bytes.length;
    return { attachmentId: ref.attachmentId, verified: true, encoding: "base64", byteOffset: offset, totalBytes: count, nextByteOffset: next < count ? next : null, base64: bytes.toString("base64") };
  } finally {
    await handle.close();
  }
}
async function verifyAttachment(dir, ref, signal) {
  const digest2 = digestOf(ref);
  let handle;
  try {
    handle = await open2(join5(dir, "attachments", digest2 + ".blob"), "r");
  } catch (error) {
    if (error?.code === "ENOENT") throw archivedBlobMissingError("archived attachment blob missing");
    throw new Error(`archived attachment unreadable (${error?.code ?? "I/O error"})`);
  }
  const hash2 = createHash6("sha256");
  let count = 0;
  try {
    const buffer = Buffer.alloc(65536);
    for (; ; ) {
      signal?.throwIfAborted?.();
      let bytesRead;
      try {
        ({ bytesRead } = await handle.read(buffer, 0, buffer.length, count));
      } catch (error) {
        if (error?.name === "AbortError" || signal?.aborted) throw error;
        throw new Error(`archived attachment unreadable (${error?.code ?? "I/O error"})`);
      }
      if (!bytesRead) break;
      hash2.update(buffer.subarray(0, bytesRead));
      count += bytesRead;
    }
    if (count !== ref.bytes || hash2.digest("hex") !== digest2) {
      throw new Error("archived attachment failed full size/SHA-256 verification");
    }
    return { attachmentId: ref.attachmentId, bytes: count, verified: true };
  } finally {
    await handle.close();
  }
}
async function preserveAttachments(dir, entries, provider, signal, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const offloadedImageIds = options?.offloadedImageIds instanceof Set ? options.offloadedImageIds : null;
  const missingOffloaded = Array.isArray(options?.missingOffloaded) ? options.missingOffloaded : null;
  const onMissingOffloaded = typeof options?.onMissingOffloaded === "function" ? options.onMissingOffloaded : null;
  const allowMissingFiles = options?.allowMissingFiles === true;
  const missingFiles = Array.isArray(options?.missingFiles) ? options.missingFiles : null;
  const missingFileDetails = Array.isArray(options?.missingFileDetails) ? options.missingFileDetails : null;
  const foreignMissingFileDetails = Array.isArray(options?.foreignMissingFileDetails) ? options.foreignMissingFileDetails : null;
  const onMissingFile = typeof options?.onMissingFile === "function" ? options.onMissingFile : null;
  const refs = attachmentReferences(entries, options);
  if (!refs.length) return [];
  await mkdir(join5(dir, "attachments"), { recursive: true, mode: 448 });
  let preserved = [];
  const writeAndVerifyChunk = async (chunkData, handle, hash2, state, declaredBytes, expectedDigest, signalArg) => {
    signalArg?.throwIfAborted?.();
    const chunk = Buffer.from(chunkData);
    hash2.update(chunk);
    state.count += chunk.length;
    if (state.count > declaredBytes) throw new Error("attachment exceeds its declared size");
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesWritten } = await handle.write(
        chunk,
        offset,
        chunk.length - offset,
        state.count - chunk.length + offset
      );
      if (!bytesWritten) throw new Error("short attachment write");
      offset += bytesWritten;
    }
    return expectedDigest;
  };
  for (const { type, ref } of refs) {
    let localProbeError = null;
    try {
      await readAttachmentPage(dir, ref, 0, 1, signal);
      preserved.push({ type, attachmentId: ref.attachmentId, bytes: ref.bytes });
      continue;
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") throw error;
      localProbeError = error;
    }
    if (!provider) {
      if (allowForeignFallback) continue;
      throw new Error("attachments service is unavailable; refusing to discard unarchived binary content");
    }
    const digest2 = digestOf(ref), file = join5(dir, "attachments", digest2 + ".blob"), temp = file + "." + randomUUID5() + ".tmp";
    let handle;
    let sourcePhase = "read";
    let fileIterator = null;
    let streamDone = false;
    try {
      const writeState = { count: 0 };
      const hash2 = createHash6("sha256");
      if (type === "file") {
        sourcePhase = "read";
        const stream = provider.readFileStream(ref, signal);
        fileIterator = stream?.[Symbol.asyncIterator]?.();
        if (!fileIterator || typeof fileIterator.next !== "function") {
          throw new Error("attachment file stream is not async-iterable");
        }
        const firstStep = await fileIterator.next();
        if (firstStep.done) streamDone = true;
        sourcePhase = "local";
        handle = await open2(temp, "wx", 384);
        if (!firstStep.done) {
          await writeAndVerifyChunk(firstStep.value, handle, hash2, writeState, ref.bytes, digest2, signal);
          while (true) {
            sourcePhase = "read";
            const step = await fileIterator.next();
            sourcePhase = "local";
            if (step.done) {
              streamDone = true;
              break;
            }
            await writeAndVerifyChunk(step.value, handle, hash2, writeState, ref.bytes, digest2, signal);
          }
        }
      } else {
        sourcePhase = "read";
        const imgRes = await provider.readImage(ref, signal);
        sourcePhase = "local";
        handle = await open2(temp, "wx", 384);
        await writeAndVerifyChunk(imgRes.data, handle, hash2, writeState, ref.bytes, digest2, signal);
      }
      if (writeState.count !== ref.bytes || hash2.digest("hex") !== digest2) throw new Error("attachment source size/SHA-256 mismatch");
      await handle.sync();
      await handle.close();
      handle = null;
      await rename2(temp, file);
      preserved.push({ type, attachmentId: ref.attachmentId, bytes: ref.bytes });
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") throw error;
      const canExemptMissingOffloaded = sourcePhase === "read" && type === "image" && offloadedImageIds?.has(ref.attachmentId) && isMissingAttachmentError(error);
      const canExemptMissingFile = allowMissingFiles && missingFiles && sourcePhase === "read" && type === "file" && isMissingAttachmentError(error);
      if (canExemptMissingOffloaded || canExemptMissingFile) {
        try {
          await readAttachmentPage(dir, ref, 0, 1, signal);
          preserved.push({ type, attachmentId: ref.attachmentId, bytes: ref.bytes });
          continue;
        } catch (recheckError) {
          if (signal?.aborted || recheckError?.name === "AbortError" || recheckError?.name === "TimeoutError") throw recheckError;
          if (recheckError?.code !== "ARCHIVED_BLOB_MISSING") throw recheckError;
        }
        if (localProbeError?.code !== "ARCHIVED_BLOB_MISSING") throw localProbeError;
        if (canExemptMissingOffloaded) {
          const missingRecord = { type: "image", attachmentId: ref.attachmentId, bytes: ref.bytes };
          missingOffloaded?.push(missingRecord);
          onMissingOffloaded?.(missingRecord);
        } else {
          const missingRecord = { type: "file", attachmentId: ref.attachmentId, bytes: ref.bytes };
          missingFiles.push(missingRecord);
          const detail = buildMissingFileNoticeMeta(ref);
          missingFileDetails?.push(detail);
          onMissingFile?.(detail);
        }
        continue;
      }
      if (!allowForeignFallback) throw error;
      if (foreignMissingFileDetails && sourcePhase === "read" && type === "file" && localProbeError?.code === "ARCHIVED_BLOB_MISSING" && isMissingAttachmentError(error)) {
        try {
          await readAttachmentPage(dir, ref, 0, 1, signal);
          preserved.push({ type, attachmentId: ref.attachmentId, bytes: ref.bytes });
          continue;
        } catch (recheckError) {
          if (signal?.aborted || recheckError?.name === "AbortError" || recheckError?.name === "TimeoutError") throw recheckError;
          if (recheckError?.code === "ARCHIVED_BLOB_MISSING") {
            foreignMissingFileDetails.push(buildMissingFileNoticeMeta(ref));
          } else {
            throw recheckError;
          }
        }
      }
    } finally {
      if (!streamDone && fileIterator && typeof fileIterator.return === "function") {
        await Promise.resolve().then(() => fileIterator.return()).catch(() => {
        });
      }
      if (handle) await handle.close().catch(() => {
      });
      await rm(temp, { force: true }).catch(() => {
      });
    }
  }
  if (missingFiles && missingFiles.length > 0 || foreignMissingFileDetails && foreignMissingFileDetails.length > 0) {
    const recoveredFileIds = /* @__PURE__ */ new Set();
    const candidateIds = /* @__PURE__ */ new Set([
      ...(missingFiles ?? []).map((item) => item.attachmentId),
      ...(foreignMissingFileDetails ?? []).map((item) => item.attachmentId)
    ]);
    for (const { type, ref } of refs) {
      if (type !== "file" || !candidateIds.has(ref.attachmentId)) continue;
      try {
        await readAttachmentPage(dir, ref, 0, 1, signal);
        recoveredFileIds.add(ref.attachmentId);
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError" || err?.name === "TimeoutError") throw err;
        if (err?.code !== "ARCHIVED_BLOB_MISSING") throw err;
      }
    }
    if (recoveredFileIds.size > 0) {
      const preservedKeys = new Set(preserved.map((item) => `${item.type}:${item.attachmentId}`));
      for (const id of recoveredFileIds) preservedKeys.add(`file:${id}`);
      preserved = refs.filter(({ type, ref }) => preservedKeys.has(`${type}:${ref.attachmentId}`)).map(({ type, ref }) => ({ type, attachmentId: ref.attachmentId, bytes: ref.bytes }));
      if (missingFiles) {
        const remaining = missingFiles.filter((item) => !recoveredFileIds.has(item.attachmentId));
        missingFiles.splice(0, missingFiles.length, ...remaining);
      }
      if (missingFileDetails) {
        const remainingDetails = missingFileDetails.filter((item) => !recoveredFileIds.has(item.attachmentId));
        missingFileDetails.splice(0, missingFileDetails.length, ...remainingDetails);
      }
      if (foreignMissingFileDetails) {
        const remainingForeign = foreignMissingFileDetails.filter((item) => !recoveredFileIds.has(item.attachmentId));
        foreignMissingFileDetails.splice(0, foreignMissingFileDetails.length, ...remainingForeign);
      }
    }
  }
  return preserved;
}

// lib/tool-preview.js
import { Buffer as Buffer2 } from "node:buffer";
import { stripVTControlCharacters } from "node:util";
var LARGE_PREVIEW_INPUT_BYTES = 512 * 1024;
var MAX_PREVIEW_SCAN_BYTES = 256 * 1024;
var MAX_PREVIEW_SCAN_LINES = 8e3;
var MAX_JSON_PREVIEW_BYTES = 160 * 1024;
var MAX_PREVIEW_MS = 40;
var STRONG_DIAGNOSTIC_RE = /(?:\b(?:[Ss]egmentation fault|core dumped)\b|(?:^|[.\s([{"'`])(?:[A-Za-z_][A-Za-z0-9_]{0,64}(?:Error|Exception):\s+\S|[^\s:]{1,200}\.[A-Za-z0-9]{1,8}:\d+(?::\d+)?(?:\s+-\s+|:)\s*(?:fatal\s+)?error\b|[^\s(]{1,200}\(\d+,\d+\):\s*error\b)|\b(?:AssertionError|Traceback \(most recent call last\)|Caused by:)|^\s*Traceback\b|\berror\s+TS\d+:|\berror\[[A-Z]\d+\]:|\bthread\s+'[^'\r\n]{1,120}'\s+panicked at\b|\bpanicked at\s|\bfatal error:\s*\S|\bgoroutine\s+\d+\s+\[running\]:)/;
var BENIGN_ZERO_DIAGNOSTIC_RE = /(?:\b0+\s+(?:failed|errors?|failures?|warnings?|exceptions?)\b|\b(?:failed|errors?|failures?|warnings?|exceptions?)\s*[:=]\s*0+\b)/i;
var STACK_FRAME_CONTINUATION_RE = /^\s*(?:at\s+(?:\S{1,120}\s*\([^)\r\n]{1,200}:\d+(?::\d+)?\)|[^\s()]{1,200}:\d+(?::\d+)?|async\s+\S+)|File\s+"[^"\r\n]{1,240}",\s+line\s+\d+|-->\s+\S{1,200}:\d+:\d+|\d+:\s+(?:0x[0-9a-f]+\s+-\s+)?[A-Za-z_][\w:<>]{0,160}|[^\s:]{1,200}\.go:\d+(?:\s+\+0x[0-9a-f]+)?\b|(?:[A-Za-z_][\w/-]{0,64}\.)+[A-Za-z_]\w{0,64}\([^)\r\n]{0,200}\)\s*$)/;
function codePointLength(str2) {
  if (typeof str2 !== "string" || str2.length === 0) return 0;
  let count = 0;
  const len = str2.length;
  for (let i = 0; i < len; i += 1) {
    const code = str2.charCodeAt(i);
    if (code >= 55296 && code <= 56319 && i + 1 < len) {
      const next = str2.charCodeAt(i + 1);
      if (next >= 56320 && next <= 57343) i += 1;
    }
    count += 1;
  }
  return count;
}
function sliceCodePointsStart(str2, maxCodePoints) {
  if (typeof str2 !== "string" || !Number.isFinite(maxCodePoints) || maxCodePoints <= 0) return "";
  const target = Math.floor(maxCodePoints);
  const len = str2.length;
  let count = 0;
  let i = 0;
  while (i < len && count < target) {
    const code = str2.charCodeAt(i);
    if (code >= 55296 && code <= 56319 && i + 1 < len) {
      const next = str2.charCodeAt(i + 1);
      if (next >= 56320 && next <= 57343) i += 1;
    }
    i += 1;
    count += 1;
  }
  return str2.slice(0, i);
}
function clipSingleLine(line, maxCodePoints) {
  if (!line || maxCodePoints <= 0) return "";
  if (codePointLength(line) <= maxCodePoints) return line;
  if (maxCodePoints <= 3) return sliceCodePointsStart(line, maxCodePoints);
  return `${sliceCodePointsStart(line, maxCodePoints - 3)}...`;
}
var BENIGN_ZERO_COUNTS_RE = new RegExp(BENIGN_ZERO_DIAGNOSTIC_RE.source, "gi");
var MAX_TEST_TAIL_SCAN_CHARS = 16 * 1024;
var MAX_DENSITY_SCAN_CHARS = 24 * 1024;
var PROSE_ABBREVIATIONS = /* @__PURE__ */ new Set([
  "e.g",
  "i.e",
  "etc",
  "vs",
  "dr",
  "mr",
  "mrs",
  "ms",
  "prof",
  "fig",
  "no",
  "inc",
  "ltd",
  "approx",
  "min",
  "max",
  "st",
  "al"
]);
var PATH_SIGNAL_RE = /(?:^|[\s(`"'])(?:[A-Za-z]:[\\/]|\/|[A-Za-z0-9_-]{1,48}(?:\.[A-Za-z0-9_-]{1,24})?\/)(?:[A-Za-z0-9_-]{1,48}[\\/]){0,10}[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9]{1,8}\b|(?:^|[\s(`"'])[A-Za-z0-9_-]{1,48}(?:\.[A-Za-z0-9_-]{1,24}){0,4}\.(?:js|ts|mjs|cjs|jsx|tsx|py|go|rs|java|json|yaml|yml|toml|sql|sh|md)\b/g;
var URL_SIGNAL_RE = /https?:\/\/[^\s)>"']{1,240}/gi;
var BACKTICK_SIGNAL_RE = /`[^`\r\n]{2,80}`/g;
var CLI_FLAG_RE = /(?:^|\s)--?[A-Za-z][A-Za-z0-9_-]{1,32}/g;
var VERSION_OR_METRIC_RE = /\bv?\d{1,12}(?:\.\d{1,12}){1,3}\b|\b0x[0-9a-f]{1,16}\b|\b\d{1,12}(?:\.\d{1,6})?\s*(?:ms|s|kb|mb|gb|b|%|tok|tokens|hz|fps)\b|\b\d{1,12}(?:\.\d{1,6})?\b/gi;
var CODE_IDENT_SIGNAL_RE = /\b[a-z]{1,40}[A-Z][A-Za-z0-9]{0,64}\b|\b[A-Za-z]{1,40}_[A-Za-z0-9_]{1,64}\b|\b[A-Za-z_]\w{0,48}::[A-Za-z_]\w{0,48}\b/g;
var CONSTRAINT_DECISION_CUE_RE = /\b(?:must|never|always|forbid|forbidden|prohibit|prohibited|require|required|shall|error|failed|exception|invariant|constraint|deadline|timeout|rejected|decided|decision|fixed|fix|bug|warning|architecture|schema|checksum)\b|必须|禁止|不得|不要|不可|务必|错误|异常|失败|修复|约束|限制|决定|决策|架构|校验/gi;
var HEADING_CUE_RE = /\b(?:decision|decisions|constraint|constraints|rule|rules|error|errors|fix|fixes|bug|bugs|architecture|design|requirement|requirements|pending|todo|invariant|warning|summary|key|findings|root cause)\b|决策|决定|约束|规则|错误|修复|架构|设计|需求|待办|关键|结论|根因|总结/i;
var FILLER_CUE_RE = /\b(?:i understand|let me|i will now|i'm going to|thank you|happy to help|sure thing|step by step|as requested|let's carefully|moving on to|in summary|overall|basically|essentially|please note|feel free|looks good|everything seems|working trace|filler|padding|carefully review|check everything|proceed smoothly)\b|好的|明白|了解|接下来我将|让我们|一步步|请注意|没问题|非常感谢|总体来说|基本上|仔细检查/gi;
var STRUCTURED_KV_LINE_RE = /^\s*(?:[-*+]\s+)?(?:[a-zA-Z][a-zA-Z0-9_.-]{1,40}|[\u4e00-\u9fff]{2,10})\s*[:=：]\s*\S/;
function countMatches(re, str2, cap = Infinity) {
  re.lastIndex = 0;
  let count = 0;
  while (count < cap && re.exec(str2) !== null) {
    count += 1;
  }
  return count;
}
function collectLexicalUnits(text) {
  const units = [];
  for (const m of text.matchAll(/[A-Za-z0-9_]{2,}/g)) {
    units.push(m[0].toLowerCase());
  }
  for (const m of text.matchAll(/[\u4e00-\u9fff\u3400-\u4dbf]+/g)) {
    const run = m[0];
    if (run.length === 1) {
      units.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        units.push(run.slice(i, i + 2));
      }
    }
  }
  return units;
}
function isSentenceBoundary(line, idx) {
  const ch = line[idx];
  if (ch === "\u3002" || ch === "\uFF01" || ch === "\uFF1F" || ch === "\uFF1B") {
    return true;
  }
  if (ch !== "." && ch !== "!" && ch !== "?" && ch !== ";") return false;
  const next = idx + 1 < line.length ? line[idx + 1] : "";
  if (next && !/\s/.test(next)) return false;
  if (ch === ".") {
    if (idx > 0 && /\d/.test(line[idx - 1])) {
      const before = line.slice(Math.max(0, idx - 6), idx);
      if (/\bv?\d+(?:\.\d+)*$/.test(before)) return false;
    }
    const wordMatch = /([A-Za-z]+(?:\.[A-Za-z]+)*)$/.exec(line.slice(Math.max(0, idx - 16), idx));
    if (wordMatch) {
      const w = wordMatch[1].toLowerCase();
      if (w.length === 1 || PROSE_ABBREVIATIONS.has(w)) return false;
    }
  }
  return true;
}
function splitParagraphSentences(paragraph, deadlineMs = Infinity) {
  const trimmed = paragraph.trim();
  if (!trimmed) return [];
  const out = [];
  let start = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if ((i & 4095) === 4095 && performance.now() > deadlineMs) break;
    if (isSentenceBoundary(trimmed, i)) {
      const seg = trimmed.slice(start, i + 1).trim();
      if (seg) out.push(seg);
      start = i + 1;
      while (start < trimmed.length && /\s/.test(trimmed[start])) start += 1;
      i = start - 1;
    }
  }
  if (start < trimmed.length) {
    const tail = trimmed.slice(start).trim();
    if (tail) out.push(tail);
  }
  return out;
}
function splitProseUnits(text, deadlineMs) {
  const rawLines = text.split(/\r?\n/);
  const units = [];
  let fenceLines = null;
  let fenceMarker = "";
  let paraLines = [];
  const flushParagraph = () => {
    if (paraLines.length === 0) return;
    const joined = paraLines.join(" ").replace(/\s+/g, " ").trim();
    paraLines = [];
    if (!joined) return;
    for (const sentence of splitParagraphSentences(joined, deadlineMs)) {
      units.push({ index: units.length, kind: "sentence", text: sentence });
    }
  };
  for (let i = 0; i < rawLines.length && i < MAX_PREVIEW_SCAN_LINES; i += 1) {
    if (performance.now() > deadlineMs) break;
    const line = rawLines[i];
    const trimmed = line.trim();
    const head512 = trimmed.length > 512 ? trimmed.slice(0, 512) : trimmed;
    if (fenceLines !== null) {
      fenceLines.push(line);
      const closeMatch = /^(```+|~~~+)\s*$/.exec(head512);
      if (closeMatch && closeMatch[1][0] === fenceMarker[0] && closeMatch[1].length >= fenceMarker.length) {
        units.push({ index: units.length, kind: "fence", text: fenceLines.join("\n") });
        fenceLines = null;
        fenceMarker = "";
      }
      continue;
    }
    const openMatch = /^(```+|~~~+)/.exec(head512);
    if (openMatch) {
      flushParagraph();
      fenceLines = [line];
      fenceMarker = openMatch[1];
      continue;
    }
    if (!trimmed || trimmed.length <= 128 && /^(?:[-*_]{3,}|={3,})$/.test(trimmed)) {
      flushParagraph();
      continue;
    }
    if (/^#{1,6}\s+\S/.test(head512) || trimmed.length <= 96 && /^\*\*[^*\r\n]{2,80}\*\*:?\s*$/.test(trimmed)) {
      flushParagraph();
      units.push({ index: units.length, kind: "heading", text: trimmed });
      continue;
    }
    if (/^(?:[-*+]|\d+[.)])\s+\S/.test(head512)) {
      flushParagraph();
      units.push({ index: units.length, kind: "list", text: trimmed });
      continue;
    }
    if (STRUCTURED_KV_LINE_RE.test(head512) || STRONG_DIAGNOSTIC_RE.test(head512) || STACK_FRAME_CONTINUATION_RE.test(head512)) {
      flushParagraph();
      units.push({ index: units.length, kind: "structured", text: trimmed });
      continue;
    }
    paraLines.push(trimmed);
  }
  if (fenceLines !== null && fenceLines.length > 0) {
    units.push({ index: units.length, kind: "fence", text: fenceLines.join("\n") });
  }
  flushParagraph();
  return units;
}
var QUERY_STOPWORDS = /* @__PURE__ */ new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "with",
  "by",
  "from",
  "as",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "we",
  "you",
  "he",
  "she",
  "they",
  "i",
  "my",
  "our",
  "your",
  "has",
  "have",
  "had",
  "do",
  "does",
  "did",
  "into",
  "about",
  "over",
  "after",
  "before",
  "between",
  "through",
  "during",
  "without",
  "would",
  "could",
  "should",
  "can",
  "may",
  "might",
  "must",
  "will",
  "not",
  "no",
  "all",
  "any",
  "some",
  "more",
  "most",
  "other",
  "such",
  "only",
  "just",
  "also",
  "even",
  "still",
  "very",
  "really",
  "actually",
  "then",
  "than",
  "there",
  "here",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "how"
]);
function normalizeQueryMatchList(queryTokens) {
  if (!Array.isArray(queryTokens) || queryTokens.length === 0) return [];
  const terms = /* @__PURE__ */ new Map();
  const stoppable = /* @__PURE__ */ new Set();
  const add = (term, weight, stopKey = term) => {
    if (!term) return;
    const prev = terms.get(term) ?? 0;
    if (weight > prev) terms.set(term, weight);
    if (QUERY_STOPWORDS.has(stopKey)) stoppable.add(term);
  };
  for (const raw of queryTokens) {
    if (typeof raw !== "string") continue;
    const t = raw.trim().toLowerCase();
    if (!t) continue;
    if (/^b([\u4e00-\u9fff\u3400-\u4dbf]{2})$/.test(t)) {
      add(t.slice(1), 2.5, "");
    } else if (/^c([\u4e00-\u9fff\u3400-\u4dbf])$/.test(t)) {
      add(t.slice(1), 0.75, "");
    } else if (/^a([a-z0-9][a-z0-9._:/-]+)$/.test(t)) {
      const bare = t.slice(1);
      add(bare, 2.4, bare);
      add(t, 2.2, bare);
    } else if (/^s([a-z]{3,})$/.test(t)) {
      const stem = t.slice(1);
      add(stem, 1.8, stem);
    } else {
      add(t, 2.4, t);
    }
  }
  const all = [...terms.entries()];
  const filtered = all.filter(([term]) => !stoppable.has(term));
  return filtered.length > 0 ? filtered : all;
}
function measureUnitQueryMatch(lower, queryEntries) {
  let score = 0;
  const matchedTerms = [];
  for (let i = 0; i < queryEntries.length; i += 1) {
    const [term, weight] = queryEntries[i];
    if (lower.includes(term)) {
      score += weight;
      matchedTerms.push(term);
    }
  }
  if (matchedTerms.length <= 1) {
    return { score, hits: matchedTerms.length };
  }
  matchedTerms.sort((a, b) => b.length - a.length);
  const distinct = [];
  for (const t of matchedTerms) {
    if (!distinct.some((longer) => longer.includes(t))) {
      distinct.push(t);
    }
  }
  return { score, hits: distinct.length };
}
function unitTokenSet(text) {
  return new Set(collectLexicalUnits(text));
}
function isNearDuplicateUnit(candTokens, selectedSets, candNorm, selectedNorms) {
  if (selectedNorms.has(candNorm)) return true;
  if (candTokens.size < 4) return false;
  for (const existing of selectedSets) {
    if (existing.size < 4) continue;
    let inter = 0;
    for (const tok of candTokens) {
      if (existing.has(tok)) inter += 1;
    }
    const union = candTokens.size + existing.size - inter;
    if (union > 0 && inter / union >= 0.78) return true;
  }
  return false;
}
function scoreProseUnits(units, queryEntries, deadlineMs) {
  let maxHeadingQueryScore = 0;
  if (queryEntries.length > 0) {
    for (let i = 0; i < units.length; i += 1) {
      if ((i & 63) === 63 && performance.now() > deadlineMs) break;
      const unit = units[i];
      if (unit.kind !== "heading") continue;
      const scanText = unit.text.length > 4096 ? unit.text.slice(0, 4096) : unit.text;
      const { score: qScore } = measureUnitQueryMatch(scanText.toLowerCase(), queryEntries);
      if (qScore > maxHeadingQueryScore) maxHeadingQueryScore = qScore;
    }
  }
  let activeHeadingBoost = 0;
  let itemsUnderHeading = 0;
  for (let i = 0; i < units.length; i += 1) {
    if (performance.now() > deadlineMs) break;
    const unit = units[i];
    const text = unit.text;
    const scanText = text.length > 4096 ? text.slice(0, 4096) : text;
    const head512 = text.length > 512 ? text.slice(0, 512) : text;
    const lower = scanText.toLowerCase();
    const { score: queryScore, hits: queryHits } = measureUnitQueryMatch(lower, queryEntries);
    if (unit.kind === "heading") {
      const hasHeadingCue = HEADING_CUE_RE.test(head512);
      const headingGatePass = queryEntries.length === 0 || maxHeadingQueryScore <= 0 || queryScore >= maxHeadingQueryScore * 0.6 || queryHits >= 2;
      activeHeadingBoost = headingGatePass ? 0.75 + (queryScore > 0 ? 1.1 : 0) + (hasHeadingCue ? 0.9 : 0) : 0;
      itemsUnderHeading = 0;
      unit.score = 0.6 + queryScore + (hasHeadingCue ? 1 : 0);
      continue;
    }
    const headingBoost = activeHeadingBoost > 0 && itemsUnderHeading < 6 ? activeHeadingBoost * (itemsUnderHeading < 3 ? 1 : 0.55) : 0;
    if (activeHeadingBoost > 0) itemsUnderHeading += 1;
    const pathHits = countMatches(PATH_SIGNAL_RE, scanText, 2);
    const urlHits = countMatches(URL_SIGNAL_RE, scanText, 2);
    const tickHits = countMatches(BACKTICK_SIGNAL_RE, scanText, 2);
    const flagHits = countMatches(CLI_FLAG_RE, scanText, 2);
    const verHits = countMatches(VERSION_OR_METRIC_RE, scanText, 2);
    const identHits = countMatches(CODE_IDENT_SIGNAL_RE, scanText, 2);
    const cueHits = countMatches(CONSTRAINT_DECISION_CUE_RE, scanText, 2);
    const fillerHits = countMatches(FILLER_CUE_RE, scanText, 2);
    let score = queryScore + headingBoost + pathHits * 1.4 + urlHits * 1.3 + tickHits * 0.9 + flagHits * 0.9 + verHits * 0.75 + identHits * 0.7 + cueHits * 1.45 - fillerHits * 1.2;
    if (unit.kind === "fence") score += 1.25;
    else if (unit.kind === "structured") score += 1.15;
    else if (unit.kind === "list") score += 0.35;
    if (STRONG_DIAGNOSTIC_RE.test(head512)) score += 1.8;
    if (text.length <= 16 && /^(?:\(none\)|none|ok|done|n\/a)\.?$/i.test(text.trim())) score -= 4;
    else if (fillerHits === 0 && codePointLength(scanText) >= 12) score += 0.05;
    if (codePointLength(scanText) < 12 && queryScore === 0 && cueHits === 0 && pathHits === 0 && verHits === 0) {
      score -= 0.8;
    }
    unit.score = score;
  }
}
function extractSalientProse(text, { budgetChars = 900, queryTokens = [], deadlineMs, precomputedUnits } = {}) {
  if (typeof text !== "string" || text.length === 0) return "";
  if (!Number.isFinite(budgetChars) || budgetChars <= 0) return "";
  const budget = Math.floor(budgetChars);
  const deadline = Number.isFinite(deadlineMs) ? deadlineMs : performance.now() + MAX_PREVIEW_MS;
  const bounded = text.length > MAX_PREVIEW_SCAN_BYTES ? text.slice(0, MAX_PREVIEW_SCAN_BYTES) : text;
  const units = precomputedUnits ?? splitProseUnits(bounded, deadline);
  if (units.length === 0) return "";
  if (precomputedUnits == null) {
    const queryEntries = normalizeQueryMatchList(queryTokens);
    scoreProseUnits(units, queryEntries, deadline);
  }
  const ranked = units.filter((u) => typeof u.score === "number").sort((a, b) => b.score !== a.score ? b.score - a.score : a.index - b.index);
  const selected = [];
  const selectedSets = [];
  const selectedNorms = /* @__PURE__ */ new Set();
  let usedChars = 0;
  for (const unit of ranked) {
    if (performance.now() > deadline) break;
    if (unit.score <= 0) continue;
    const norm = unit.text.toLowerCase().replace(/\s+/g, " ").trim();
    const tokSet = unitTokenSet(unit.text);
    if (isNearDuplicateUnit(tokSet, selectedSets, norm, selectedNorms)) continue;
    const unitLen = codePointLength(unit.text);
    const sepLen = selected.length > 0 ? 1 : 0;
    if (usedChars + sepLen + unitLen <= budget) {
      selected.push(unit);
      selectedSets.push(tokSet);
      selectedNorms.add(norm);
      usedChars += sepLen + unitLen;
    } else if (unit.score >= 3) {
      const rem = budget - usedChars - sepLen;
      if (rem >= 72) {
        const truncated = clipSingleLine(unit.text, rem);
        const truncLen = codePointLength(truncated);
        if (truncLen > 0 && usedChars + sepLen + truncLen <= budget) {
          selected.push({ ...unit, text: truncated });
          selectedSets.push(tokSet);
          selectedNorms.add(norm);
          usedChars += sepLen + truncLen;
        }
      }
    }
  }
  if (selected.length === 0 && ranked.length > 0) {
    const best = ranked[0];
    if (best.score > 0 || units.length > 0) {
      return clipSingleLine(best.text.replace(/\s+/g, " ").trim(), budget);
    }
    return "";
  }
  selected.sort((a, b) => a.index - b.index);
  return selected.map((u) => u.text).join("\n");
}

// lib/history-search.js
var CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7a3]+/g;
var IDENT_RE = /[A-Za-z0-9]+(?:(?:[:]{2}|[._:/-])[A-Za-z0-9]+)*/g;
var SEGMENT_SPLIT_RE = /::|[/.:_-]/;
var CJK_STOPWORDS = new Set(
  "\u7684\u4E86\u7740\u8FC7\u5730\u5F97\u5417\u5462\u5427\u554A\u5440\u54E6\u561B\u4E4B\u4E2A\u4E9B\u8FD9\u90A3\u5176\u6B64\u4E8E\u4E0E\u53CA\u548C\u6216\u800C\u5728\u662F\u6709\u4E3A\u4EE5\u4ECE\u5411\u628A\u88AB\u8BA9\u7ED9\u5C31\u90FD\u4E5F\u8FD8\u53C8\u5F88"
);
var ENGLISH_STOPWORDS = /* @__PURE__ */ new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "with",
  "by",
  "from",
  "as",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "we",
  "you",
  "he",
  "she",
  "they",
  "i",
  "my",
  "our",
  "your",
  "has",
  "have",
  "had",
  "do",
  "does",
  "did",
  "into",
  "about",
  "over",
  "after",
  "before",
  "between",
  "through",
  "during",
  "without",
  "would",
  "could",
  "should",
  "can",
  "may",
  "might",
  "must",
  "will",
  "not",
  "no",
  "all",
  "any",
  "some",
  "more",
  "most",
  "other",
  "such",
  "only",
  "just",
  "also",
  "even",
  "still",
  "very",
  "really",
  "actually",
  "then",
  "than",
  "there",
  "here",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "how",
  "but",
  "if",
  "so",
  "me",
  "him",
  "her",
  "us",
  "them",
  "their",
  "am",
  "being"
]);
var PREFIX_WEIGHTS = Object.freeze({
  a: 1,
  b: 1.15,
  c: 0.85,
  s: 0.55
});
var PURE_LOWER_WORD_RE = /^[a-z]{4,}$/;
var PURE_ALPHA_3PLUS_RE = /^[a-z]{3,}$/;
var HYPHEN_PAIR_RE = /\b([a-z]{2,})-([a-z]{2,})\b/g;
function lightEnglishStem(word) {
  if (typeof word !== "string") return "";
  const orig = word.toLowerCase();
  if (!PURE_LOWER_WORD_RE.test(orig)) return orig;
  let w = orig;
  if (w.length >= 5 && (w.endsWith("ies") || w.endsWith("ied"))) {
    w = `${w.slice(0, -3)}y`;
  } else if (w.length >= 5 && /(?:sses|shes|ches|xes|zes)$/.test(w)) {
    w = w.slice(0, -2);
  } else if (w.length >= 4 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) {
    w = w.slice(0, -1);
  }
  let strippedVerb = false;
  if (w.length >= 5 && w.endsWith("ing")) {
    const base = w.slice(0, -3);
    if (base.length >= 3 && /[aeiouy]/.test(base)) {
      w = base;
      strippedVerb = true;
    }
  } else if (w.length >= 5 && w.endsWith("ed") && !w.endsWith("eed")) {
    const base = w.slice(0, -2);
    if (base.length >= 3 && /[aeiouy]/.test(base)) {
      w = base;
      strippedVerb = true;
    }
  }
  if (strippedVerb && w.length >= 4 && /([bdfglmnprt])\1$/.test(w)) {
    w = w.slice(0, -1);
  }
  if (w.length >= 9 && w.endsWith("ization")) {
    w = `${w.slice(0, -7)}iz`;
  } else if (w.length >= 8 && w.endsWith("tion")) {
    w = w.slice(0, -3);
  }
  if (w.length >= 5 && w.endsWith("e") && !/[aeiouy]e$/.test(w) && /[aeiouy]/.test(w.slice(0, -1))) {
    w = w.slice(0, -1);
  }
  return w.length >= 3 ? w : orig;
}
var FIELD_WEIGHTS = Object.freeze({
  user: 1,
  assistant: 0.72,
  tool: 0.45,
  causal: 0.35
});
var FIELD_B = Object.freeze({
  user: 0.72,
  assistant: 0.75,
  tool: 0.65,
  causal: 0.65
});
var BM25F_K1 = 1.5;
var MAX_CAUSAL_TOKENS = 24;
var MAX_CONTEXT_SNIPPET_CHARS = 48;
var MAX_ISOLATED_CHARS = 24;
var DEICTIC_FOLLOWUP_RE = /这|那|该|此|它|上述|上面|前面|同样|照旧|照此|按此|改成|改为|换成|调成|调到|设为|加到|减到|改回|同意|确认|好的|行吧|可以|不要|\b(?:it|its|this|that|these|those|same|above|former|instead|otherwise|confirm|agreed|yes|ok|okay)\b/i;
function isDeicticFollowUp(primary, role, effectiveChars) {
  if (effectiveChars <= 0) return false;
  if (DEICTIC_FOLLOWUP_RE.test(primary)) return true;
  return role === "user" && effectiveChars <= 6;
}
function safeJsonStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}
function splitCamelAndDigits(segment) {
  const camelSplit = segment.replace(/([a-z0-9])([A-Z])/g, "$1\0$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1\0$2").split("\0").filter(Boolean);
  const out = [];
  for (const part of camelSplit) {
    const ldParts = part.replace(/([A-Za-z])(\d)/g, "$1\0$2").replace(/(\d)([A-Za-z])/g, "$1\0$2").split("\0").filter(Boolean);
    if (ldParts.length <= 1) {
      out.push(part);
      continue;
    }
    for (const sub of ldParts) {
      if (sub.length >= 2 || /^\d+$/.test(sub)) {
        out.push(sub);
      }
    }
  }
  return out;
}
function emitWordAndStem(emit, lower, filterStopwords) {
  if (!lower || filterStopwords && ENGLISH_STOPWORDS.has(lower)) return;
  emit(`a${lower}`);
  if (PURE_ALPHA_3PLUS_RE.test(lower)) {
    emit(`s${lightEnglishStem(lower)}`);
  }
}
function collectTokens(text, filterStopwords) {
  const tokens = [];
  if (typeof text !== "string" || !text) return tokens;
  for (const m of text.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (run.length === 1) {
      if (!filterStopwords || !CJK_STOPWORDS.has(run)) {
        tokens.push(`c${run}`);
      }
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.push(`b${run[i]}${run[i + 1]}`);
    }
    for (let i = 0; i < run.length; i += 1) {
      const ch = run[i];
      if (!filterStopwords || !CJK_STOPWORDS.has(ch)) {
        tokens.push(`c${ch}`);
      }
    }
  }
  for (const m of text.matchAll(IDENT_RE)) {
    const raw = m[0];
    const emittedThisMatch = /* @__PURE__ */ new Set();
    const emit = (tok) => {
      if (!emittedThisMatch.has(tok)) {
        emittedThisMatch.add(tok);
        tokens.push(tok);
      }
    };
    const fullLower = raw.toLowerCase();
    emitWordAndStem(emit, fullLower, filterStopwords);
    const segments = raw.split(SEGMENT_SPLIT_RE).filter(Boolean);
    for (const seg of segments) {
      const segLower = seg.toLowerCase();
      emitWordAndStem(emit, segLower, filterStopwords);
      const subwords = splitCamelAndDigits(seg);
      for (const sub of subwords) {
        emitWordAndStem(emit, sub.toLowerCase(), filterStopwords);
      }
    }
    HYPHEN_PAIR_RE.lastIndex = 0;
    for (const hm of fullLower.matchAll(HYPHEN_PAIR_RE)) {
      const joined = `${hm[1]}${hm[2]}`;
      if (!filterStopwords || !ENGLISH_STOPWORDS.has(joined)) {
        emit(`a${joined}`);
        if (PURE_ALPHA_3PLUS_RE.test(joined)) {
          emit(`s${lightEnglishStem(joined)}`);
        }
      }
    }
  }
  return tokens;
}
function tokenizeForSearch(text, options = {}) {
  const { filterStopwords = true, isQuery = false } = options ?? {};
  const tokens = collectTokens(text, Boolean(filterStopwords));
  if (isQuery && filterStopwords && tokens.length === 0) {
    return collectTokens(text, false);
  }
  return tokens;
}
function addTokensToTf(tfMap, tokens) {
  for (const tok of tokens) {
    tfMap.set(tok, (tfMap.get(tok) ?? 0) + 1);
  }
}
function collectCallIds(entry) {
  const ids = /* @__PURE__ */ new Set();
  const pushId = (val) => {
    if (typeof val === "string" && val.length > 0) ids.add(val);
  };
  const inspectToolRef = (ref) => {
    if (!ref || typeof ref !== "object") return;
    pushId(ref.callId);
    pushId(ref.toolCallId);
    pushId(ref.id);
  };
  if (Array.isArray(entry?.tool)) {
    for (const ref of entry.tool) inspectToolRef(ref);
  } else if (entry?.tool && typeof entry.tool === "object") {
    inspectToolRef(entry.tool);
  }
  if (Array.isArray(entry?.blocks)) {
    for (const block of entry.blocks) inspectToolRef(block);
  }
  pushId(entry?.event?.data?.callId);
  pushId(entry?.event?.data?.message?.toolCallId);
  pushId(entry?.event?.data?.message?.source?.callId);
  return [...ids];
}
function buildCausalTokens(precedingPrimaryTokenLists) {
  const nonUnigram = [];
  const unigram = [];
  const seen = /* @__PURE__ */ new Set();
  for (const list of precedingPrimaryTokenLists) {
    for (const tok of list) {
      if (seen.has(tok)) continue;
      seen.add(tok);
      if (tok.startsWith("c")) unigram.push(tok);
      else nonUnigram.push(tok);
    }
  }
  const combined = [...nonUnigram, ...unigram].slice(0, MAX_CAUSAL_TOKENS);
  const tf = /* @__PURE__ */ new Map();
  for (const tok of combined) {
    tf.set(tok, 1);
  }
  return tf;
}
function countPhysicalLines(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}
function lineNumberAtOffset(text, offset) {
  if (typeof text !== "string" || text.length === 0 || !Number.isFinite(offset) || offset < 0) return null;
  const end = Math.min(offset, text.length);
  let line = 1;
  for (let i = 0; i < end; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}
function defaultExcerptAround(text, at, length, contextChars = 240) {
  const pad = Number.isFinite(contextChars) && contextChars > 0 ? Math.max(60, Math.min(600, Math.floor(contextChars / 2))) : 120;
  const from = Math.max(0, at - pad);
  const to = Math.min(text.length, at + length + pad);
  const prefix = from > 0 ? "\u2026" : "";
  const suffix = to < text.length ? "\u2026" : "";
  return prefix + text.slice(from, to).replace(/\s+/g, " ") + suffix;
}
function prepareSpanForIndices({ compactionId, entries, indices = null, incomplete = null }) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const targetIndices = Array.isArray(indices) ? indices : null;
  const targetSet = targetIndices ? new Set(targetIndices) : null;
  const docs = [];
  const primaryTokensByIndex = /* @__PURE__ */ new Map();
  let lastNonEmptySnippet = "";
  const loopCount = targetIndices ? targetIndices.length : safeEntries.length;
  for (let pos = 0; pos < loopCount; pos += 1) {
    const i = targetIndices ? targetIndices[pos] : pos;
    const entry = safeEntries[i] ?? {};
    const seq = entry.seq;
    const role = entry.role;
    const primary = typeof entry.text === "string" ? entry.text : "";
    const meta = [
      safeJsonStringify(entry?.blocks ?? []),
      safeJsonStringify(entry?.source ?? {}),
      safeJsonStringify(entry?.tool ?? [])
    ].join("\n");
    const primaryTokens = tokenizeForSearch(primary, { filterStopwords: true });
    const metaTokens = tokenizeForSearch(meta, { filterStopwords: true });
    primaryTokensByIndex.set(i, primaryTokens);
    const userTf = /* @__PURE__ */ new Map();
    const assistantTf = /* @__PURE__ */ new Map();
    const toolTf = /* @__PURE__ */ new Map();
    let userLen = 0;
    let assistantLen = 0;
    let toolLen = 0;
    if (role === "user") {
      addTokensToTf(userTf, primaryTokens);
      userLen = primaryTokens.length;
      addTokensToTf(toolTf, metaTokens);
      toolLen = metaTokens.length;
    } else if (role === "assistant") {
      addTokensToTf(assistantTf, primaryTokens);
      assistantLen = primaryTokens.length;
      addTokensToTf(toolTf, metaTokens);
      toolLen = metaTokens.length;
    } else {
      addTokensToTf(toolTf, primaryTokens);
      addTokensToTf(toolTf, metaTokens);
      toolLen = primaryTokens.length + metaTokens.length;
    }
    if (targetSet && !lastNonEmptySnippet && i > 0) {
      for (let back = i - 1; back >= 0 && back >= i - 4; back -= 1) {
        const prevPrimary = typeof safeEntries[back]?.text === "string" ? safeEntries[back].text : "";
        if (prevPrimary.trim().length > 0) {
          const collapsed = prevPrimary.replace(/\s+/g, " ").trim();
          lastNonEmptySnippet = collapsed.length > MAX_CONTEXT_SNIPPET_CHARS ? collapsed.slice(0, MAX_CONTEXT_SNIPPET_CHARS).trimEnd() : collapsed;
          break;
        }
      }
    }
    const prevNonEmptySnippet = lastNonEmptySnippet;
    const trimmed = primary.trim();
    const effectiveChars = primary.replace(/\s+/g, "").length;
    const precedingLists = [];
    if (isDeicticFollowUp(primary, role, effectiveChars)) {
      for (let j = i - 1; j >= 0 && j >= i - 4 && precedingLists.length < 2; j -= 1) {
        const prevRole = safeEntries[j]?.role;
        if (prevRole === "user" || prevRole === "tool") {
          let list = primaryTokensByIndex.get(j);
          if (!list && targetSet) {
            const prevPrimary = typeof safeEntries[j]?.text === "string" ? safeEntries[j].text : "";
            list = tokenizeForSearch(prevPrimary, { filterStopwords: true });
            primaryTokensByIndex.set(j, list);
          }
          if (list && list.length > 0) precedingLists.push(list);
        }
      }
    }
    const causalTf = precedingLists.length > 0 ? buildCausalTokens(precedingLists) : /* @__PURE__ */ new Map();
    const causalLen = causalTf.size;
    if (trimmed.length > 0) {
      const collapsed = primary.replace(/\s+/g, " ").trim();
      lastNonEmptySnippet = collapsed.length > MAX_CONTEXT_SNIPPET_CHARS ? collapsed.slice(0, MAX_CONTEXT_SNIPPET_CHARS).trimEnd() : collapsed;
    }
    const hasNonTextBlock = Array.isArray(entry?.blocks) && entry.blocks.some((b) => b && b.type !== "text");
    let fullText;
    if (!hasNonTextBlock && primary.length > 0 && primary.length <= 1200) {
      const toolRefs = [];
      if (Array.isArray(entry?.tool)) {
        for (const ref of entry.tool) {
          if (!ref || typeof ref !== "object") continue;
          const id = ref.callId ?? "?";
          if (ref.kind === "call") toolRefs.push(`tool-call ${ref.name ?? "?"} id=${id}`);
          else if (ref.kind === "result") toolRefs.push(`tool-result id=${id}`);
        }
      }
      const candidateFull = toolRefs.length > 0 ? `${primary}
(${toolRefs.join("; ")})` : primary;
      if (candidateFull.length <= 1200) fullText = candidateFull;
    }
    docs.push({
      compactionId,
      incomplete: incomplete ?? null,
      entryIndex: i,
      seq,
      role,
      primary,
      meta,
      primaryLower: primary.toLowerCase(),
      metaLower: meta.toLowerCase(),
      totalChars: primary.length,
      totalLines: countPhysicalLines(primary),
      primaryLineOffset: 0,
      ...fullText !== void 0 ? { fullText } : {},
      callIds: collectCallIds(entry),
      prevNonEmptySnippet,
      effectiveChars,
      trimmedLength: trimmed.length,
      userTf,
      assistantTf,
      toolTf,
      causalTf,
      userLen,
      assistantLen,
      toolLen,
      causalLen
    });
  }
  return {
    compactionId,
    incomplete: incomplete ?? null,
    docs
  };
}
function prepareSpanForSearch({ compactionId, entries, incomplete = null }) {
  return prepareSpanForIndices({ compactionId, entries, indices: null, incomplete });
}
function isAtomicCompoundIdentifier(rawQuery, queryTokens) {
  const trimmed = rawQuery.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(trimmed)) return false;
  if (!/^[A-Za-z0-9]+(?:(?:[:]{2}|[._:/-])[A-Za-z0-9]+)*$/.test(trimmed)) return false;
  const fullTok = `a${trimmed.toLowerCase()}`;
  const subtokens = queryTokens.filter((t) => t !== fullTok);
  return subtokens.length >= 2;
}
function compareRankedCandidates(a, b) {
  if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
  if (a.doc.spanIdx !== b.doc.spanIdx) return a.doc.spanIdx - b.doc.spanIdx;
  const aSeq = Number.isFinite(a.doc.seq) ? a.doc.seq : -Infinity;
  const bSeq = Number.isFinite(b.doc.seq) ? b.doc.seq : -Infinity;
  if (bSeq !== aSeq) return bSeq - aSeq;
  return a.matchAt - b.matchAt;
}
function aspectKeyOfToken(tok) {
  if (!tok || tok.length < 2) return tok;
  const prefix = tok[0];
  const body = tok.slice(1);
  if (prefix === "s") return `w:${body}`;
  if (prefix === "a" && PURE_ALPHA_3PLUS_RE.test(body)) return `w:${lightEnglishStem(body)}`;
  return `${prefix}:${body}`;
}
function buildQueryAspectTable(rawQuery, queryTokens, postings, docCount, corpusDocCount = docCount) {
  const aspects = [];
  const aspectIndexByKey = /* @__PURE__ */ new Map();
  const tokenToAspectIndices = new Array(queryTokens.length);
  const perAspectDocs = [];
  for (let qi = 0; qi < queryTokens.length; qi += 1) {
    const tok = queryTokens[qi];
    const key = aspectKeyOfToken(tok);
    let ai = aspectIndexByKey.get(key);
    if (ai === void 0) {
      ai = aspects.length;
      aspectIndexByKey.set(key, ai);
      aspects.push({ key, tokens: [], df: 0, idf: 0 });
      perAspectDocs.push(/* @__PURE__ */ new Set());
    }
    aspects[ai].tokens.push(tok);
    tokenToAspectIndices[qi] = ai;
  }
  const hyphenCreditMap = /* @__PURE__ */ new Map();
  const rawLower = rawQuery.toLowerCase();
  HYPHEN_PAIR_RE.lastIndex = 0;
  for (const hm of rawLower.matchAll(HYPHEN_PAIR_RE)) {
    const joinedKey = `w:${lightEnglishStem(`${hm[1]}${hm[2]}`)}`;
    const p1Key = `w:${lightEnglishStem(hm[1])}`;
    const p2Key = `w:${lightEnglishStem(hm[2])}`;
    const jIdx = aspectIndexByKey.get(joinedKey);
    const p1Idx = aspectIndexByKey.get(p1Key);
    const p2Idx = aspectIndexByKey.get(p2Key);
    if (jIdx !== void 0 && (p1Idx !== void 0 || p2Idx !== void 0)) {
      const list = [];
      if (p1Idx !== void 0 && p1Idx !== jIdx) list.push(p1Idx);
      if (p2Idx !== void 0 && p2Idx !== jIdx) list.push(p2Idx);
      if (list.length > 0) hyphenCreditMap.set(jIdx, list);
    }
  }
  const bm25Scores = new Float64Array(docCount);
  const bestTokenIdx = new Int32Array(docCount).fill(-1);
  const bestTokenWeight = new Float64Array(docCount);
  const docAspectSets = /* @__PURE__ */ new Map();
  for (let qi = 0; qi < queryTokens.length; qi += 1) {
    const tok = queryTokens[qi];
    const posting = postings.get(tok);
    if (!posting) continue;
    const df = posting.length >>> 1;
    const idf = Math.log(1 + (corpusDocCount - df + 0.5) / (df + 0.5));
    const pw = PREFIX_WEIGHTS[tok[0]] ?? 1;
    const weightedIdf = idf * pw;
    const ai = tokenToAspectIndices[qi];
    const aspectDocs = perAspectDocs[ai];
    for (let k = 0; k < posting.length; k += 2) {
      const docId = posting[k];
      const tfTilde = posting[k + 1];
      const contrib = weightedIdf * (tfTilde * (BM25F_K1 + 1) / (tfTilde + BM25F_K1));
      bm25Scores[docId] += contrib;
      aspectDocs.add(docId);
      let aset = docAspectSets.get(docId);
      if (!aset) docAspectSets.set(docId, aset = /* @__PURE__ */ new Set());
      aset.add(ai);
      if (weightedIdf > bestTokenWeight[docId]) {
        bestTokenWeight[docId] = weightedIdf;
        bestTokenIdx[docId] = qi;
      }
    }
  }
  for (let ai = 0; ai < aspects.length; ai += 1) {
    const df = perAspectDocs[ai].size;
    aspects[ai].df = df;
    aspects[ai].idf = df > 0 ? Math.log(1 + (corpusDocCount - df + 0.5) / (df + 0.5)) : 0;
  }
  return { aspects, aspectIndexByKey, hyphenCreditMap, bm25Scores, bestTokenIdx, docAspectSets };
}
function effectiveOverlapCount(docAspectSet, hyphenCreditMap) {
  if (!docAspectSet || docAspectSet.size === 0) return 0;
  if (hyphenCreditMap.size === 0) return docAspectSet.size;
  const credited = new Set(docAspectSet);
  for (const [jIdx, parts] of hyphenCreditMap) {
    if (docAspectSet.has(jIdx)) {
      for (const pIdx of parts) credited.add(pIdx);
    }
  }
  return credited.size;
}
function selectCrossSpanTwoHop({
  docs,
  postings,
  N,
  spanCount,
  atomicCompound,
  exactDocs,
  effectiveLimit,
  rankedDirect,
  bm25Scores,
  top1Bm25,
  queryTokens,
  aspectIndexByKey,
  passedDocSet,
  docAspectSets,
  aspects
}) {
  if (N < 12 || spanCount < 2 || atomicCompound || exactDocs.size >= effectiveLimit || rankedDirect.length === 0) {
    return [];
  }
  if (top1Bm25 < 3) return [];
  const top5 = [0, 0, 0, 0, 0];
  for (let i = 0; i < docs.length; i += 1) {
    const s = bm25Scores[i];
    if (s <= top5[4]) continue;
    top5[4] = s;
    for (let j = 4; j > 0 && top5[j] > top5[j - 1]; j -= 1) {
      const tmp = top5[j - 1];
      top5[j - 1] = top5[j];
      top5[j] = tmp;
    }
  }
  const top5Median = top5[2];
  const sharp = top5Median <= 0 ? top1Bm25 >= 3 : top1Bm25 / top5Median >= 1.45;
  if (!sharp) return [];
  const rareLimit = Math.max(8, Math.floor(N * 0.03));
  let rareQueryCount = 0;
  for (const a of aspects) {
    if (a.df > 0 && a.df <= rareLimit) rareQueryCount += 1;
  }
  if (rareQueryCount < 2) return [];
  const byBm25 = [];
  const seenDocIds = /* @__PURE__ */ new Set();
  for (const cand of [...rankedDirect].sort((a, b) => b.bm25Score - a.bm25Score || b.totalScore - a.totalScore)) {
    if (seenDocIds.has(cand.doc.docId)) continue;
    seenDocIds.add(cand.doc.docId);
    byBm25.push(cand);
  }
  const seed1 = byBm25[0];
  if (!seed1 || seed1.bm25Score < 3) return [];
  const seeds = [seed1];
  if (byBm25[1] && byBm25[1].bm25Score >= 0.86 * seed1.bm25Score) {
    seeds.push(byBm25[1]);
  }
  const seedDocIds = new Set(seeds.map((s) => s.doc.docId));
  const seedSpanIndices = new Set(seeds.map((s) => s.doc.spanIdx));
  const lookAlikes = byBm25.slice(1, 10).filter((c) => !seedDocIds.has(c.doc.docId));
  const lookAlikeAspectCounts = /* @__PURE__ */ new Map();
  for (const la of lookAlikes) {
    const laAspects = /* @__PURE__ */ new Set();
    for (const tok of tokenizeForSearch(la.doc.primary, { filterStopwords: true })) {
      laAspects.add(aspectKeyOfToken(tok));
    }
    for (const ak of laAspects) {
      lookAlikeAspectCounts.set(ak, (lookAlikeAspectCounts.get(ak) ?? 0) + 1);
    }
  }
  const queryTokenSet = new Set(queryTokens);
  const maxBridgeDf = Math.max(14, Math.floor(N * 0.035));
  const bestBridgeByAspect = /* @__PURE__ */ new Map();
  for (const seed of seeds) {
    for (const tok of tokenizeForSearch(seed.doc.primary, { filterStopwords: true })) {
      if (tok.length < 3) continue;
      const prefix = tok[0];
      if (prefix !== "a" && prefix !== "s" && prefix !== "b") continue;
      if (queryTokenSet.has(tok)) continue;
      const ak = aspectKeyOfToken(tok);
      if (aspectIndexByKey.has(ak)) continue;
      if (lookAlikes.length > 0 && (lookAlikeAspectCounts.get(ak) ?? 0) >= lookAlikes.length * 0.5) continue;
      const posting = postings.get(tok);
      if (!posting) continue;
      const df = posting.length >>> 1;
      if (df < 2 || df > maxBridgeDf) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const pw = PREFIX_WEIGHTS[prefix] ?? 1;
      const prev = bestBridgeByAspect.get(ak);
      if (!prev || idf * pw > prev.sortWeight) {
        bestBridgeByAspect.set(ak, { tok, ak, df, idf, pw, sortWeight: idf * pw, posting });
      }
    }
  }
  const bridges = [...bestBridgeByAspect.values()].sort((a, b) => b.idf - a.idf || b.pw - a.pw || a.tok.localeCompare(b.tok)).slice(0, 6);
  if (bridges.length === 0) return [];
  const ultraRareDf = Math.max(6, Math.floor(N * 0.015));
  const bridgeScore = /* @__PURE__ */ new Map();
  const bridgeHitCounts = /* @__PURE__ */ new Map();
  const bridgeHasUltraRare = /* @__PURE__ */ new Map();
  for (const br of bridges) {
    const posting = br.posting;
    const isUltra = br.df <= ultraRareDf;
    for (let k = 0; k < posting.length; k += 2) {
      const docId = posting[k];
      if (passedDocSet.has(docId)) continue;
      const doc = docs[docId];
      if (seedSpanIndices.has(doc.spanIdx)) continue;
      if ((docAspectSets.get(docId)?.size ?? 0) < 1) continue;
      const tfTilde = posting[k + 1];
      const contrib = br.pw * br.idf * (tfTilde * (BM25F_K1 + 1) / (tfTilde + BM25F_K1));
      bridgeScore.set(docId, (bridgeScore.get(docId) ?? 0) + contrib);
      bridgeHitCounts.set(docId, (bridgeHitCounts.get(docId) ?? 0) + 1);
      if (isUltra) bridgeHasUltraRare.set(docId, true);
    }
  }
  const qualifying = [];
  for (const [docId, bCount] of bridgeHitCounts) {
    if (bCount < 2 && !bridgeHasUltraRare.get(docId)) continue;
    qualifying.push({
      doc: docs[docId],
      rawScore: (bridgeScore.get(docId) ?? 0) + bm25Scores[docId]
    });
  }
  if (qualifying.length === 0) return [];
  qualifying.sort((a, b) => {
    if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore;
    if (a.doc.spanIdx !== b.doc.spanIdx) return a.doc.spanIdx - b.doc.spanIdx;
    const aSeq = Number.isFinite(a.doc.seq) ? a.doc.seq : -Infinity;
    const bSeq = Number.isFinite(b.doc.seq) ? b.doc.seq : -Infinity;
    return bSeq - aSeq;
  });
  const bestPerSpan = [];
  const usedSpans = /* @__PURE__ */ new Set();
  for (const q of qualifying) {
    if (usedSpans.has(q.doc.spanIdx)) continue;
    usedSpans.add(q.doc.spanIdx);
    bestPerSpan.push(q);
    if (bestPerSpan.length >= 2) break;
  }
  const ceilingAnchor = rankedDirect[Math.min(rankedDirect.length - 1, 8)].totalScore;
  return bestPerSpan.map((item, hopRank) => {
    const ceiling = ceilingAnchor * (0.99 - 0.02 * hopRank);
    const totalScore = Math.min(item.rawScore, ceiling);
    return {
      doc: item.doc,
      matchKind: "bm25f",
      secondHop: true,
      bm25Score: bm25Scores[item.doc.docId],
      directScore: totalScore,
      totalScore,
      haystack: null,
      matchAt: 0,
      matchLen: 0
    };
  });
}
function selectSubmodularDiverse({ ranked, effectiveLimit, aspects, docAspectSets, N, top1Bm25 }) {
  const maxEligibleDf = Math.max(12, Math.floor(N * 0.35));
  const eligible = [];
  for (let ai = 0; ai < aspects.length; ai += 1) {
    const a = aspects[ai];
    if (a.df > 0 && a.df <= maxEligibleDf) eligible.push({ aspectIdx: ai, idf: a.idf });
  }
  if (eligible.length < 2 || ranked.length <= effectiveLimit) {
    return ranked.slice(0, effectiveLimit);
  }
  const pool = ranked.slice(0, 64);
  const sumQueryIdf = eligible.reduce((sum, e) => sum + e.idf, 0);
  const scaleScore = top1Bm25 > 0 ? top1Bm25 : pool[0]?.totalScore ?? 1;
  const selected = [];
  const picked = new Uint8Array(pool.length);
  const spanCounts = /* @__PURE__ */ new Map();
  const covCounts = new Int32Array(eligible.length);
  while (selected.length < effectiveLimit && selected.length < pool.length) {
    let bestIdx = -1;
    let bestGain = -Infinity;
    for (let i = 0; i < pool.length; i += 1) {
      if (picked[i]) continue;
      const cand = pool[i];
      const spanCount = spanCounts.get(cand.doc.spanIdx) ?? 0;
      const decay = 0.86 ** Math.max(0, spanCount - 2);
      const exactFloor = cand.matchKind === "exact" ? (cand.directScore >= 1e3 ? 800 : 400) + cand.bm25Score * decay : 0;
      const decayedBase = Math.max(cand.totalScore * decay, exactFloor);
      let mg = 0;
      if (selected.length >= 1 && sumQueryIdf > 0) {
        const docSet = docAspectSets.get(cand.doc.docId);
        if (docSet) {
          for (let ei = 0; ei < eligible.length; ei += 1) {
            if (!docSet.has(eligible[ei].aspectIdx)) continue;
            const cov = covCounts[ei];
            if (cov === 0) mg += eligible[ei].idf;
            else if (cov === 1) mg += 0.15 * eligible[ei].idf;
          }
        }
      }
      const gain = decayedBase + (selected.length >= 1 && sumQueryIdf > 0 ? 0.14 * scaleScore * (mg / sumQueryIdf) : 0);
      if (gain > bestGain) {
        bestGain = gain;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    picked[bestIdx] = 1;
    const chosen = pool[bestIdx];
    selected.push(chosen);
    spanCounts.set(chosen.doc.spanIdx, (spanCounts.get(chosen.doc.spanIdx) ?? 0) + 1);
    const chosenSet = docAspectSets.get(chosen.doc.docId);
    if (chosenSet) {
      for (let ei = 0; ei < eligible.length; ei += 1) {
        if (chosenSet.has(eligible[ei].aspectIdx)) covCounts[ei] += 1;
      }
    }
  }
  return selected;
}
function applyLatestUpdateAnchor({ ranked, selected, effectiveLimit, minScore, top1Bm25 }) {
  if (ranked.length <= effectiveLimit) return;
  let maxSelectedSeq = -Infinity;
  const selectedDocIds = /* @__PURE__ */ new Set();
  for (const item of selected) {
    selectedDocIds.add(item.doc.docId);
    if (Number.isFinite(item.doc.seq) && item.doc.seq > maxSelectedSeq) {
      maxSelectedSeq = item.doc.seq;
    }
  }
  if (!Number.isFinite(maxSelectedSeq)) return;
  const anchorThreshold = Math.max(minScore, top1Bm25 * 0.25);
  const scanBound = Math.min(ranked.length, 40);
  let bestAnchor = null;
  for (let i = 0; i < scanBound; i += 1) {
    const cand = ranked[i];
    if (cand.secondHop) continue;
    if (selectedDocIds.has(cand.doc.docId)) continue;
    if (!Number.isFinite(cand.doc.seq) || cand.doc.seq <= maxSelectedSeq) continue;
    if (cand.matchKind !== "exact" && cand.bm25Score < anchorThreshold) continue;
    if (!bestAnchor || cand.totalScore > bestAnchor.totalScore || cand.totalScore === bestAnchor.totalScore && cand.doc.seq > bestAnchor.doc.seq) {
      bestAnchor = cand;
    }
  }
  if (!bestAnchor) return;
  let replaceIdx = -1;
  for (let i = selected.length - 1; i >= 0; i -= 1) {
    if (selected[i].matchKind !== "exact") {
      replaceIdx = i;
      break;
    }
  }
  if (replaceIdx === -1 && effectiveLimit > 1) {
    replaceIdx = selected.length - 1;
  }
  if (replaceIdx >= 0) {
    selected[replaceIdx] = { ...bestAnchor, newerUpdate: true };
  }
}
function emptyFunnel() {
  return {
    exactDocIds: [],
    bm25TopDocIds: [],
    secondHopDocIds: [],
    selectedDocIds: [],
    newerUpdateDocIds: []
  };
}
var CompactBM25FIndex = class {
  /**
   * @param {readonly object[]} preparedSpans
   */
  constructor(preparedSpans = [], options = {}) {
    const spans = Array.isArray(preparedSpans) ? preparedSpans : [];
    const corpusStats = options?.corpusStats && typeof options.corpusStats === "object" ? options.corpusStats : null;
    const docs = [];
    const callIdToDocs = /* @__PURE__ */ new Map();
    let totalUserLen = 0;
    let totalAssistantLen = 0;
    let totalToolLen = 0;
    let totalCausalLen = 0;
    let countUserDocs = 0;
    let countAssistantDocs = 0;
    let countToolDocs = 0;
    let countCausalDocs = 0;
    for (let s = 0; s < spans.length; s += 1) {
      const span = spans[s];
      const spanDocs = Array.isArray(span?.docs) ? span.docs : [];
      for (let e = 0; e < spanDocs.length; e += 1) {
        const d = spanDocs[e];
        const docId = docs.length;
        const uLen = d.userLen ?? 0;
        const aLen = d.assistantLen ?? 0;
        const tLen = d.toolLen ?? 0;
        const cLen = d.causalLen ?? 0;
        docs.push({
          docId,
          spanIdx: s,
          entryIndex: d.entryIndex ?? e,
          compactionId: d.compactionId ?? span.compactionId,
          incomplete: d.incomplete ?? span.incomplete ?? null,
          seq: d.seq,
          role: d.role,
          primary: d.primary,
          meta: d.meta,
          primaryLower: d.primaryLower,
          metaLower: d.metaLower,
          matchedAllTermsFor: d.matchedAllTermsFor,
          totalChars: d.totalChars ?? (d.primary?.length ?? 0),
          totalLines: d.totalLines ?? countPhysicalLines(d.primary ?? ""),
          primaryLineOffset: d.primaryLineOffset ?? 0,
          ...typeof d.fullText === "string" && d.fullText.length > 0 ? { fullText: d.fullText } : {},
          callIds: d.callIds ?? [],
          prevNonEmptySnippet: d.prevNonEmptySnippet ?? "",
          effectiveChars: d.effectiveChars ?? 0,
          trimmedLength: d.trimmedLength ?? 0,
          userLen: uLen,
          assistantLen: aLen,
          toolLen: tLen,
          causalLen: cLen
        });
        if (uLen > 0) {
          totalUserLen += uLen;
          countUserDocs += 1;
        }
        if (aLen > 0) {
          totalAssistantLen += aLen;
          countAssistantDocs += 1;
        }
        if (tLen > 0) {
          totalToolLen += tLen;
          countToolDocs += 1;
        }
        if (cLen > 0) {
          totalCausalLen += cLen;
          countCausalDocs += 1;
        }
        for (const cid of d.callIds ?? []) {
          let list = callIdToDocs.get(cid);
          if (!list) callIdToDocs.set(cid, list = []);
          list.push(docId);
        }
      }
    }
    const avgdl = corpusStats ? {
      user: (corpusStats.countUserDocs ?? 0) > 0 ? corpusStats.totalUserLen / corpusStats.countUserDocs : 0,
      assistant: (corpusStats.countAssistantDocs ?? 0) > 0 ? corpusStats.totalAssistantLen / corpusStats.countAssistantDocs : 0,
      tool: (corpusStats.countToolDocs ?? 0) > 0 ? corpusStats.totalToolLen / corpusStats.countToolDocs : 0,
      causal: (corpusStats.countCausalDocs ?? 0) > 0 ? corpusStats.totalCausalLen / corpusStats.countCausalDocs : 0
    } : {
      user: countUserDocs > 0 ? totalUserLen / countUserDocs : 0,
      assistant: countAssistantDocs > 0 ? totalAssistantLen / countAssistantDocs : 0,
      tool: countToolDocs > 0 ? totalToolLen / countToolDocs : 0,
      causal: countCausalDocs > 0 ? totalCausalLen / countCausalDocs : 0
    };
    this._corpusDocCount = Number.isInteger(corpusStats?.totalDocs) && corpusStats.totalDocs > docs.length ? corpusStats.totalDocs : docs.length;
    const postings = /* @__PURE__ */ new Map();
    const docTerms = /* @__PURE__ */ new Set();
    let nextDocId = 0;
    for (let s = 0; s < spans.length; s += 1) {
      const spanDocs = Array.isArray(spans[s]?.docs) ? spans[s].docs : [];
      for (let e = 0; e < spanDocs.length; e += 1) {
        const d = spanDocs[e];
        const docId = nextDocId;
        nextDocId += 1;
        docTerms.clear();
        for (const k of d.userTf.keys()) docTerms.add(k);
        for (const k of d.assistantTf.keys()) docTerms.add(k);
        for (const k of d.toolTf.keys()) docTerms.add(k);
        for (const k of d.causalTf.keys()) docTerms.add(k);
        const normU = avgdl.user > 0 ? 1 - FIELD_B.user + FIELD_B.user * (d.userLen / avgdl.user) : 1;
        const normA = avgdl.assistant > 0 ? 1 - FIELD_B.assistant + FIELD_B.assistant * (d.assistantLen / avgdl.assistant) : 1;
        const normT = avgdl.tool > 0 ? 1 - FIELD_B.tool + FIELD_B.tool * (d.toolLen / avgdl.tool) : 1;
        const normC = avgdl.causal > 0 ? 1 - FIELD_B.causal + FIELD_B.causal * (d.causalLen / avgdl.causal) : 1;
        const dampTf = (tf) => tf / (1 + 0.6 * (tf - 1));
        for (const term of docTerms) {
          let tfTilde = 0;
          if (avgdl.user > 0) {
            const tf = d.userTf.get(term);
            if (tf) tfTilde += FIELD_WEIGHTS.user * dampTf(tf) / normU;
          }
          if (avgdl.assistant > 0) {
            const tf = d.assistantTf.get(term);
            if (tf) tfTilde += FIELD_WEIGHTS.assistant * dampTf(tf) / normA;
          }
          if (avgdl.tool > 0) {
            const tf = d.toolTf.get(term);
            if (tf) tfTilde += FIELD_WEIGHTS.tool * dampTf(tf) / normT;
          }
          if (avgdl.causal > 0) {
            const tf = d.causalTf.get(term);
            if (tf) tfTilde += FIELD_WEIGHTS.causal * dampTf(tf) / normC;
          }
          if (tfTilde <= 0) continue;
          const existing = postings.get(term);
          if (!existing) {
            postings.set(term, [docId, tfTilde]);
          } else {
            existing.push(docId, tfTilde);
          }
        }
      }
    }
    let df1Count = 0;
    for (const posting of postings.values()) {
      if (posting.length === 2) df1Count += 1;
    }
    this._docs = docs;
    this._callIdToDocs = callIdToDocs;
    this._avgdl = avgdl;
    this.postings = postings;
    this._df1Count = df1Count;
    this._spanCount = new Set(docs.map((d) => d.spanIdx)).size;
  }
  /**
   * Lightweight index statistics including compact `df === 1` term counts.
   */
  stats() {
    return {
      docCount: this._docs.length,
      termCount: this.postings.size,
      df1Count: this._df1Count,
      multiDocTermCount: this.postings.size - this._df1Count,
      avgdl: { ...this._avgdl }
    };
  }
  /** Conservative retained heap estimate, excluding prepared spans owned by the caller. */
  estimateRetainedBytes() {
    let bytes = 512 + this._docs.length * 288;
    for (const [term, posting] of this.postings) {
      bytes += 112 + term.length * 2 + posting.length * 16;
    }
    for (const [callId, docIds] of this._callIdToDocs) {
      bytes += 112 + callId.length * 2 + docIds.length * 16;
    }
    return bytes;
  }
  /**
   * Execute hybrid exact-phrase + BM25F + 2-hop + submodular search.
   *
   * @param {string} query
   * @param {{ limit?: number, excerptFn?: (text: string, at: number, len: number) => string, debug?: boolean }} [options]
   * @returns {{ hits: object[], funnel?: object }}
   */
  search(query, { limit = 20, order = "relevance", excerptFn, contextChars, debug = false, includeScores = false, corpusDocCount } = {}) {
    const searchOrder = order === "chronological" ? "chronological" : "relevance";
    const effectiveLimit = Number.isInteger(limit) && limit > 0 ? limit : 20;
    const rawQuery = String(query ?? "");
    const needle = rawQuery.trim().toLowerCase();
    const N = this._docs.length;
    const effectiveN = Number.isInteger(corpusDocCount) && corpusDocCount > N ? corpusDocCount : this._corpusDocCount > N ? this._corpusDocCount : N;
    if (!needle || N === 0) return debug ? { hits: [], totalMatches: 0, funnel: emptyFunnel() } : { hits: [], totalMatches: 0 };
    const makeExcerpt = typeof excerptFn === "function" ? excerptFn : defaultExcerptAround;
    const queryTerms = [...new Set(needle.split(/\s+/).filter(Boolean))];
    const queryTokens = [...new Set(tokenizeForSearch(rawQuery, { filterStopwords: true, isQuery: true }))];
    const atomicCompound = isAtomicCompoundIdentifier(rawQuery, queryTokens);
    const {
      aspects,
      aspectIndexByKey,
      hyphenCreditMap,
      bm25Scores,
      bestTokenIdx,
      docAspectSets
    } = buildQueryAspectTable(rawQuery, queryTokens, this.postings, N, effectiveN);
    let top1Bm25 = 0;
    for (let i = 0; i < N; i += 1) {
      if (bm25Scores[i] > top1Bm25) top1Bm25 = bm25Scores[i];
    }
    const exactDocs = /* @__PURE__ */ new Set();
    const exactCandidates = [];
    const scanSubstringOccurrences = (doc, haystack, haystackLower, baseBoost) => {
      if (!haystackLower) return false;
      let found = false;
      let from = 0;
      let occ = 0;
      while (from <= haystackLower.length && occ < effectiveLimit) {
        const at = haystackLower.indexOf(needle, from);
        if (at < 0) break;
        found = true;
        exactDocs.add(doc.docId);
        exactCandidates.push({
          doc,
          matchKind: "exact",
          bm25Score: bm25Scores[doc.docId],
          directScore: baseBoost + bm25Scores[doc.docId],
          totalScore: baseBoost + bm25Scores[doc.docId] - occ * 1e-3,
          haystack,
          matchAt: at,
          matchLen: needle.length
        });
        occ += 1;
        from = at + Math.max(needle.length, 80);
      }
      return found;
    };
    for (let docId = 0; docId < N; docId += 1) {
      const doc = this._docs[docId];
      const roleBoost = doc.role === "user" ? 1050 : doc.role === "assistant" ? 1020 : 1e3;
      if (scanSubstringOccurrences(doc, doc.primary, doc.primaryLower, roleBoost)) continue;
      if (scanSubstringOccurrences(doc, doc.meta, doc.metaLower, roleBoost - 50)) continue;
      if (queryTerms.length > 1) {
        const combined = doc.primary ? `${doc.primary}
${doc.meta}` : doc.meta;
        const combinedLower = doc.primaryLower ? `${doc.primaryLower}
${doc.metaLower}` : doc.metaLower;
        if (doc.matchedAllTermsFor === needle || queryTerms.every((t) => combinedLower.includes(t))) {
          const firstTerm = queryTerms[0];
          const at = Math.max(0, combinedLower.indexOf(firstTerm));
          exactDocs.add(docId);
          exactCandidates.push({
            doc,
            matchKind: "exact",
            bm25Score: bm25Scores[docId],
            directScore: 500 + (doc.role === "user" ? 20 : 0) + bm25Scores[docId],
            totalScore: 500 + (doc.role === "user" ? 20 : 0) + bm25Scores[docId],
            haystack: combined,
            matchAt: at,
            matchLen: firstTerm.length
          });
        }
      }
    }
    const minScore = Math.max(0.15, top1Bm25 * 0.12);
    const bm25Candidates = [];
    const passedDocSet = new Set(exactDocs);
    const queryAspectCount = aspects.length;
    for (let docId = 0; docId < N; docId += 1) {
      if (exactDocs.has(docId)) continue;
      const score = bm25Scores[docId];
      if (score <= 0 || score < 0.15) continue;
      const docSet = docAspectSets.get(docId);
      const overlap = effectiveOverlapCount(docSet, hyphenCreditMap);
      const matchedJoinedCompound = hyphenCreditMap.size > 0 && Boolean(docSet) && [...hyphenCreditMap.keys()].some((jIdx) => docSet.has(jIdx));
      if (!matchedJoinedCompound && score < minScore) continue;
      if (atomicCompound) {
        if (exactDocs.size > 0 && !matchedJoinedCompound) continue;
        if (queryAspectCount > 0 && overlap / queryAspectCount < 0.5) continue;
      }
      if (queryAspectCount >= 3) {
        const coverage = overlap / queryAspectCount;
        if (overlap < 2 && coverage < 0.5) continue;
      }
      passedDocSet.add(docId);
      bm25Candidates.push({
        doc: this._docs[docId],
        matchKind: "bm25f",
        bm25Score: score,
        directScore: score,
        totalScore: score,
        overlap,
        haystack: null,
        matchAt: 0,
        matchLen: 0
      });
    }
    const maxCohesionBoost = top1Bm25 * 0.2;
    const applyCohesion = (candidate) => {
      if (maxCohesionBoost <= 0) return;
      const doc = candidate.doc;
      const neighborIds = /* @__PURE__ */ new Set();
      for (let j = doc.docId - 1; j >= 0; j -= 1) {
        const other = this._docs[j];
        if (other.spanIdx !== doc.spanIdx) break;
        if (Math.abs(other.entryIndex - doc.entryIndex) === 1 || Number.isFinite(doc.seq) && Number.isFinite(other.seq) && Math.abs(other.seq - doc.seq) === 1) {
          neighborIds.add(other.docId);
        } else if (doc.entryIndex - other.entryIndex > 4) {
          break;
        }
      }
      for (let j = doc.docId + 1; j < N; j += 1) {
        const other = this._docs[j];
        if (other.spanIdx !== doc.spanIdx) break;
        if (Math.abs(other.entryIndex - doc.entryIndex) === 1 || Number.isFinite(doc.seq) && Number.isFinite(other.seq) && Math.abs(other.seq - doc.seq) === 1) {
          neighborIds.add(other.docId);
        } else if (other.entryIndex - doc.entryIndex > 4) {
          break;
        }
      }
      for (const cid of doc.callIds) {
        const linked = this._callIdToDocs.get(cid);
        if (!linked) continue;
        for (const otherId of linked) {
          if (otherId !== doc.docId) neighborIds.add(otherId);
        }
      }
      let boost = 0;
      for (const nid of neighborIds) {
        if (!passedDocSet.has(nid)) continue;
        const nScore = bm25Scores[nid];
        if (nScore > 0) boost += 0.12 * nScore;
      }
      if (boost > 0) {
        candidate.totalScore += Math.min(boost, maxCohesionBoost);
      }
    };
    for (const c of exactCandidates) applyCohesion(c);
    for (const c of bm25Candidates) applyCohesion(c);
    let hopCandidates = [];
    let rankedDirect = [];
    let selected = [];
    let totalMatches = 0;
    if (searchOrder === "chronological") {
      const dedupByDoc = /* @__PURE__ */ new Map();
      const upsertChrono = (cand) => {
        const prev = dedupByDoc.get(cand.doc.docId);
        if (!prev) {
          dedupByDoc.set(cand.doc.docId, cand);
          return;
        }
        const prevExact = prev.matchKind === "exact" ? 1 : 0;
        const candExact = cand.matchKind === "exact" ? 1 : 0;
        if (candExact > prevExact || candExact === prevExact && (cand.totalScore > prev.totalScore || cand.totalScore === prev.totalScore && cand.matchAt < prev.matchAt)) {
          dedupByDoc.set(cand.doc.docId, cand);
        }
      };
      if (exactCandidates.length > 0) {
        for (const c of exactCandidates) upsertChrono(c);
      } else {
        const bm25Threshold = top1Bm25 > 0 ? top1Bm25 * 0.45 : 0;
        const guardedBm25 = queryAspectCount >= 2 ? bm25Candidates.filter(
          (c) => (c.overlap ?? 0) >= queryAspectCount || bm25Threshold > 0 && c.bm25Score >= bm25Threshold
        ) : bm25Threshold > 0 ? bm25Candidates.filter((c) => c.bm25Score >= bm25Threshold) : bm25Candidates;
        const chronoPool = guardedBm25.length > 0 ? guardedBm25 : bm25Candidates;
        for (const c of chronoPool) upsertChrono(c);
      }
      const chronoList = [...dedupByDoc.values()];
      totalMatches = chronoList.length;
      if (totalMatches === 0) return debug ? { hits: [], totalMatches: 0, funnel: emptyFunnel() } : { hits: [], totalMatches: 0 };
      chronoList.sort((a, b) => {
        const aSeq = Number.isFinite(a.doc.seq) ? a.doc.seq : Infinity;
        const bSeq = Number.isFinite(b.doc.seq) ? b.doc.seq : Infinity;
        if (aSeq !== bSeq) return aSeq - bSeq;
        const cmpId = String(a.doc.compactionId ?? "").localeCompare(String(b.doc.compactionId ?? ""));
        if (cmpId !== 0) return cmpId;
        return a.doc.docId - b.doc.docId;
      });
      rankedDirect = chronoList;
      selected = chronoList.slice(0, effectiveLimit);
    } else {
      rankedDirect = [...exactCandidates, ...bm25Candidates].sort(compareRankedCandidates);
      hopCandidates = selectCrossSpanTwoHop({
        docs: this._docs,
        postings: this.postings,
        N: effectiveN,
        spanCount: this._spanCount,
        atomicCompound,
        exactDocs,
        effectiveLimit,
        rankedDirect,
        bm25Scores,
        top1Bm25,
        queryTokens,
        aspectIndexByKey,
        passedDocSet,
        docAspectSets,
        aspects
      });
      const ranked = hopCandidates.length > 0 ? [...rankedDirect, ...hopCandidates].sort(compareRankedCandidates) : rankedDirect;
      if (ranked.length === 0) return debug ? { hits: [], totalMatches: 0, funnel: emptyFunnel() } : { hits: [], totalMatches: 0 };
      totalMatches = new Set(ranked.map((c) => c.doc.docId)).size;
      selected = selectSubmodularDiverse({
        ranked,
        effectiveLimit,
        aspects,
        docAspectSets,
        N: effectiveN,
        top1Bm25
      });
      applyLatestUpdateAnchor({ ranked, selected, effectiveLimit, minScore, top1Bm25 });
    }
    const buildBm25Result = (doc) => {
      const surfaces = [];
      const bIdx = bestTokenIdx[doc.docId];
      if (bIdx >= 0 && queryTokens[bIdx]) {
        surfaces.push(queryTokens[bIdx].slice(1));
      }
      for (const qt of queryTokens) {
        const s = qt.slice(1);
        if (s && !surfaces.includes(s)) surfaces.push(s);
      }
      let primaryHitAt = null;
      for (const s of surfaces) {
        const at = doc.primaryLower.indexOf(s);
        if (at >= 0) {
          primaryHitAt = { at, len: Math.min(s.length, 40) };
          break;
        }
      }
      const lineFromPrimary = primaryHitAt !== null ? lineNumberAtOffset(doc.primary, primaryHitAt.at) : null;
      const matchLine = lineFromPrimary !== null ? (doc.primaryLineOffset ?? 0) + lineFromPrimary : null;
      if (typeof doc.primary === "string" && doc.primary.length > 400) {
        const salient = extractSalientProse(doc.primary, {
          budgetChars: 260,
          queryTokens: [...queryTerms, ...queryTokens],
          deadlineMs: performance.now() + 8
        });
        if (salient) {
          const singleLine = salient.replace(/\s+/g, " ").trim();
          if (singleLine.length > 0) {
            return {
              excerpt: singleLine.length > 280 ? `${singleLine.slice(0, 277)}...` : singleLine,
              matchLine
            };
          }
        }
      }
      if (primaryHitAt !== null) {
        return {
          excerpt: makeExcerpt(doc.primary, primaryHitAt.at, primaryHitAt.len, contextChars),
          matchLine
        };
      }
      for (const s of surfaces) {
        const at = doc.metaLower.indexOf(s);
        if (at >= 0) {
          return { excerpt: makeExcerpt(doc.meta, at, Math.min(s.length, 40), contextChars), matchLine: null };
        }
      }
      if (doc.primary.trim().length > 0) {
        return {
          excerpt: makeExcerpt(doc.primary, 0, Math.min(doc.primary.length, 40), contextChars),
          matchLine: (doc.primaryLineOffset ?? 0) + 1
        };
      }
      return { excerpt: makeExcerpt(doc.meta, 0, Math.min(doc.meta.length, 40), contextChars), matchLine: null };
    };
    if (searchOrder !== "chronological") {
      selected.sort((a, b) => {
        const aSeq = Number.isFinite(a.doc.seq) ? a.doc.seq : Infinity;
        const bSeq = Number.isFinite(b.doc.seq) ? b.doc.seq : Infinity;
        if (aSeq !== bSeq) return aSeq - bSeq;
        if (a.doc.spanIdx !== b.doc.spanIdx) return a.doc.spanIdx - b.doc.spanIdx;
        if (a.doc.entryIndex !== b.doc.entryIndex) return a.doc.entryIndex - b.doc.entryIndex;
        return a.matchAt - b.matchAt;
      });
    }
    const hits = selected.map((item) => {
      const doc = item.doc;
      let rawExcerpt;
      let matchLine = null;
      if (item.matchKind === "exact") {
        rawExcerpt = makeExcerpt(item.haystack, item.matchAt, item.matchLen, contextChars);
        if (item.haystack === doc.primary) {
          const ln = lineNumberAtOffset(doc.primary, item.matchAt);
          if (ln !== null) matchLine = (doc.primaryLineOffset ?? 0) + ln;
        }
      } else {
        const res = buildBm25Result(doc);
        rawExcerpt = res.excerpt;
        matchLine = res.matchLine;
      }
      const excerpt = String(rawExcerpt ?? "").replace(/\s+/g, " ").trim();
      const contextHint = doc.trimmedLength > 0 && doc.effectiveChars <= MAX_ISOLATED_CHARS && doc.prevNonEmptySnippet ? doc.prevNonEmptySnippet : "";
      const totalLines = doc.totalLines ?? countPhysicalLines(doc.primary ?? "");
      const totalChars = doc.totalChars ?? (doc.primary?.length ?? 0);
      return {
        compactionId: doc.compactionId,
        seq: doc.seq,
        role: doc.role,
        excerpt,
        matchKind: item.matchKind,
        totalLines,
        totalChars,
        ...matchLine !== null ? { matchLine } : {},
        ...typeof doc.fullText === "string" && doc.fullText.length > 0 ? { fullText: doc.fullText } : {},
        ...includeScores ? { score: item.totalScore } : {},
        ...doc.incomplete ? { incomplete: doc.incomplete } : {},
        ...contextHint ? { contextHint } : {},
        ...item.secondHop ? { secondHop: true } : {},
        ...item.newerUpdate ? { newerUpdate: true } : {}
      };
    });
    if (!debug) return { hits, totalMatches };
    const exactDocIds = [...new Set(rankedDirect.filter((c) => c.matchKind === "exact").map((c) => c.doc.docId))];
    const bm25TopDocIds = [
      ...new Set(rankedDirect.filter((c) => c.matchKind === "bm25f").slice(0, Math.max(effectiveLimit, 20)).map((c) => c.doc.docId))
    ];
    const secondHopDocIds = hopCandidates.map((c) => c.doc.docId);
    const selectedDocIds = selected.map((c) => c.doc.docId);
    const newerUpdateDocIds = selected.filter((c) => c.newerUpdate).map((c) => c.doc.docId);
    return {
      hits,
      totalMatches,
      funnel: {
        exactDocIds,
        bm25TopDocIds,
        secondHopDocIds,
        selectedDocIds,
        newerUpdateDocIds
      }
    };
  }
};
function prepareStreamingSpanCandidate(prepared, query, { maxDocsPerSpan = 64, compactTextChars = 8192, order = "relevance" } = {}) {
  const docs = Array.isArray(prepared?.docs) ? prepared.docs : [];
  const stats = {
    totalDocs: docs.length,
    totalUserLen: 0,
    totalAssistantLen: 0,
    totalToolLen: 0,
    totalCausalLen: 0,
    countUserDocs: 0,
    countAssistantDocs: 0,
    countToolDocs: 0,
    countCausalDocs: 0
  };
  for (const d of docs) {
    if ((d.userLen ?? 0) > 0) {
      stats.totalUserLen += d.userLen;
      stats.countUserDocs += 1;
    }
    if ((d.assistantLen ?? 0) > 0) {
      stats.totalAssistantLen += d.assistantLen;
      stats.countAssistantDocs += 1;
    }
    if ((d.toolLen ?? 0) > 0) {
      stats.totalToolLen += d.toolLen;
      stats.countToolDocs += 1;
    }
    if ((d.causalLen ?? 0) > 0) {
      stats.totalCausalLen += d.causalLen;
      stats.countCausalDocs += 1;
    }
  }
  const rawQuery = String(query ?? "");
  const needle = rawQuery.trim().toLowerCase();
  if (!needle || docs.length === 0) return { candidateSpan: null, stats, matchedDocCount: 0, relevance: { bestExact: 0, bestTermHits: 0, bestTokenHits: 0 } };
  const queryTerms = [...new Set(needle.split(/\s+/).filter(Boolean))];
  const queryTokens = [...new Set(tokenizeForSearch(rawQuery, { filterStopwords: true, isQuery: true }))];
  const matched = [];
  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i];
    const exactPrimary = Boolean(doc.primaryLower && doc.primaryLower.includes(needle));
    const exactMeta = !exactPrimary && Boolean(doc.metaLower && doc.metaLower.includes(needle));
    const combinedLower = doc.primaryLower ? `${doc.primaryLower}
${doc.metaLower ?? ""}` : doc.metaLower ?? "";
    let termHits = 0;
    for (const t of queryTerms) {
      if (combinedLower.includes(t)) termHits += 1;
    }
    const exactAllTerms = exactPrimary || exactMeta || queryTerms.length > 1 && termHits === queryTerms.length;
    const exact = exactPrimary || exactMeta ? 2 : exactAllTerms ? 1 : 0;
    let tokenHits = 0;
    for (const tok of queryTokens) {
      if (doc.userTf?.has(tok) || doc.assistantTf?.has(tok) || doc.toolTf?.has(tok) || doc.causalTf?.has(tok)) {
        tokenHits += 1;
      }
    }
    if (!exactAllTerms && tokenHits === 0) continue;
    matched.push({ doc, idx: i, exact, termHits, tokenHits });
  }
  if (matched.length === 0) return { candidateSpan: null, stats, matchedDocCount: 0, relevance: { bestExact: 0, bestTermHits: 0, bestTokenHits: 0 } };
  const exactMatched = order === "chronological" ? matched.filter((m) => m.exact > 0) : [];
  const pool = order === "chronological" && exactMatched.length > 0 ? exactMatched : matched;
  const matchedDocCount = pool.length;
  let kept = pool;
  if (pool.length > maxDocsPerSpan) {
    if (order === "chronological") {
      kept = [...pool].sort((a, b) => (a.doc.seq ?? Infinity) - (b.doc.seq ?? Infinity) || a.idx - b.idx).slice(0, maxDocsPerSpan);
    } else {
      const chosen = /* @__PURE__ */ new Set();
      const byMatch = [...pool].sort(
        (a, b) => b.exact - a.exact || b.termHits - a.termHits || b.tokenHits - a.tokenHits || (b.doc.seq ?? 0) - (a.doc.seq ?? 0)
      );
      const half = Math.max(1, Math.floor(maxDocsPerSpan / 2));
      for (const item of byMatch.slice(0, half)) chosen.add(item);
      const bySeq = [...pool].sort((a, b) => (b.doc.seq ?? -Infinity) - (a.doc.seq ?? -Infinity));
      for (const item of bySeq) {
        if (chosen.size >= maxDocsPerSpan) break;
        chosen.add(item);
      }
      kept = [...chosen].sort((a, b) => a.idx - b.idx);
    }
  }
  let bestExact = 0, bestTermHits = 0, bestTokenHits = 0;
  for (const m of kept) {
    if (m.exact > bestExact) bestExact = m.exact;
    if (m.termHits > bestTermHits) bestTermHits = m.termHits;
    if (m.tokenHits > bestTokenHits) bestTokenHits = m.tokenHits;
  }
  const trimField = (text, lower) => {
    if (!compactTextChars || typeof text !== "string" || text.length <= compactTextChars) {
      return { text, lower, lineOffset: 0 };
    }
    let anchor = needle && lower ? lower.indexOf(needle) : -1;
    if (anchor < 0 && lower) {
      for (const term of queryTerms) {
        const at = lower.indexOf(term);
        if (at >= 0) {
          anchor = at;
          break;
        }
      }
    }
    const half = Math.floor(compactTextChars / 2);
    const from = anchor >= 0 ? Math.max(0, anchor - half) : 0;
    const sliced = text.slice(from, from + compactTextChars);
    const lineOffset = from > 0 ? Math.max(0, (lineNumberAtOffset(text, from) ?? 1) - 1) : 0;
    return { text: sliced, lower: sliced.toLowerCase(), lineOffset };
  };
  const compactDocs = kept.map(({ doc, exact }) => {
    if (!compactTextChars || (doc.primary?.length ?? 0) <= compactTextChars && (doc.meta?.length ?? 0) <= compactTextChars) {
      return doc;
    }
    const p = trimField(doc.primary, doc.primaryLower);
    const m = trimField(doc.meta, doc.metaLower);
    return {
      ...doc,
      // The excerpt window may omit distant terms. Keep the full-field match
      // only on this query's compact copy, never on the shared prepared doc.
      ...exact === 1 ? { matchedAllTermsFor: needle } : {},
      primary: p.text,
      primaryLower: p.lower,
      primaryLineOffset: (doc.primaryLineOffset ?? 0) + p.lineOffset,
      meta: m.text,
      metaLower: m.lower
    };
  });
  return {
    candidateSpan: {
      compactionId: prepared.compactionId,
      incomplete: prepared.incomplete ?? null,
      docs: compactDocs
    },
    stats,
    matchedDocCount,
    relevance: { bestExact, bestTermHits, bestTokenHits }
  };
}
function searchPreparedSpans(preparedSpans, query, options = {}) {
  const index = new CompactBM25FIndex(preparedSpans, options);
  return index.search(query, options);
}
function fastCountFieldTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let count = 0;
  let inAsciiRun = false;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    const isCjk = code >= 19968 && code <= 40959 || code >= 13312 && code <= 19903 || code >= 12352 && code <= 12543 || code >= 44032 && code <= 55203;
    if (isCjk) {
      inAsciiRun = false;
      count += 2;
    } else if (code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122) {
      if (!inAsciiRun) {
        inAsciiRun = true;
        count += 1;
      }
    } else {
      inAsciiRun = false;
    }
  }
  return count;
}
function hasEntryMetadata(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (Array.isArray(entry.blocks) && entry.blocks.length > 0) return true;
  if (Array.isArray(entry.tool) && entry.tool.length > 0) return true;
  if (entry.source && typeof entry.source === "object") {
    for (const _ in entry.source) return true;
  }
  return false;
}
function estimateStreamingSpanStats(entries, rawLines) {
  const stats = {
    totalDocs: entries.length,
    totalUserLen: 0,
    totalAssistantLen: 0,
    totalToolLen: 0,
    totalCausalLen: 0,
    countUserDocs: 0,
    countAssistantDocs: 0,
    countToolDocs: 0,
    countCausalDocs: 0
  };
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] ?? {};
    const primary = typeof entry.text === "string" ? entry.text : "";
    const primaryLen = fastCountFieldTokens(primary);
    const rawLen = Array.isArray(rawLines) && typeof rawLines[i] === "string" ? rawLines[i].length : primary.length + 64;
    const approxMetaChars = Math.max(0, rawLen - primary.length - 48);
    const metaLen = hasEntryMetadata(entry) ? Math.max(1, Math.floor(approxMetaChars / 6)) : 0;
    const role = entry.role;
    if (role === "user") {
      if (primaryLen > 0) {
        stats.totalUserLen += primaryLen;
        stats.countUserDocs += 1;
      }
      if (metaLen > 0) {
        stats.totalToolLen += metaLen;
        stats.countToolDocs += 1;
      }
    } else if (role === "assistant") {
      if (primaryLen > 0) {
        stats.totalAssistantLen += primaryLen;
        stats.countAssistantDocs += 1;
      }
      if (metaLen > 0) {
        stats.totalToolLen += metaLen;
        stats.countToolDocs += 1;
      }
    } else {
      const tLen = primaryLen + metaLen;
      if (tLen > 0) {
        stats.totalToolLen += tLen;
        stats.countToolDocs += 1;
      }
    }
    const effectiveChars = primary.replace(/\s+/g, "").length;
    if (isDeicticFollowUp(primary, role, effectiveChars)) {
      for (let j = i - 1; j >= 0 && j >= i - 4; j -= 1) {
        const prevRole = entries[j]?.role;
        if ((prevRole === "user" || prevRole === "tool") && typeof entries[j]?.text === "string" && entries[j].text.trim()) {
          stats.totalCausalLen += 6;
          stats.countCausalDocs += 1;
          break;
        }
      }
    }
  }
  return stats;
}
function buildRawPrescreenSubstrings(query) {
  const rawQuery = String(query ?? "");
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return [];
  const subs = /* @__PURE__ */ new Set();
  const addSub = (val) => {
    if (!val) return;
    subs.add(val);
    if (val.includes('"') || val.includes("\\")) {
      const escaped = JSON.stringify(val).slice(1, -1).toLowerCase();
      if (escaped && escaped !== val) subs.add(escaped);
    }
  };
  addSub(needle);
  for (const term of needle.split(/\s+/)) {
    if (term) addSub(term);
  }
  for (const tok of tokenizeForSearch(rawQuery, { filterStopwords: true, isQuery: true })) {
    if (!tok || tok.length < 2) continue;
    const body = tok.slice(1);
    addSub(body);
    if (tok[0] === "s" && body.endsWith("y")) {
      addSub(body.slice(0, -1) + "ie");
    }
    if (tok[0] === "s" && body.length >= 4 && body[body.length - 1] === body[body.length - 2]) {
      addSub(body.slice(0, -1));
    }
  }
  return [...subs];
}
function prepareStreamingBatchFromRawSpan({
  compactionId,
  entries,
  rawLines = null,
  queries = [],
  incomplete = null,
  maxDocsPerSpan = 64,
  compactTextChars = 8192,
  order = "relevance"
} = {}) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const queryList = Array.isArray(queries) ? queries : [];
  const stats = estimateStreamingSpanStats(safeEntries, rawLines);
  const emptyResult = () => ({
    candidateSpan: null,
    stats,
    matchedDocCount: 0,
    relevance: { bestExact: 0, bestTermHits: 0, bestTokenHits: 0 }
  });
  if (safeEntries.length === 0 || queryList.length === 0) {
    return queryList.map(emptyResult);
  }
  const matchersByQuery = queryList.map(buildRawPrescreenSubstrings);
  const joinedByQuery = matchersByQuery.map((subs) => subs.filter((s) => PURE_ALPHA_3PLUS_RE.test(s)));
  const hitsByQuery = queryList.map(() => []);
  const hasAnyMatcher = matchersByQuery.some((subs) => subs.length > 0);
  if (!hasAnyMatcher) return queryList.map(emptyResult);
  for (let i = 0; i < safeEntries.length; i += 1) {
    const raw = Array.isArray(rawLines) && typeof rawLines[i] === "string" ? rawLines[i] : safeJsonStringify(safeEntries[i]);
    if (!raw) continue;
    const lower = raw.toLowerCase();
    let joined;
    for (let qIdx = 0; qIdx < queryList.length; qIdx += 1) {
      const subs = matchersByQuery[qIdx];
      if (subs.length === 0) continue;
      if (subs.some((sub) => lower.includes(sub))) {
        hitsByQuery[qIdx].push(i);
        continue;
      }
      const terms = joinedByQuery[qIdx];
      if (!terms.length) continue;
      joined ??= /-[a-z]{2}/.test(lower) ? lower.replaceAll("-", "") : "";
      if (joined && terms.some((term) => joined.includes(term))) hitsByQuery[qIdx].push(i);
    }
  }
  const unionSet = /* @__PURE__ */ new Set();
  const expandedSets = hitsByQuery.map((hits) => {
    if (hits.length === 0) return null;
    const set = /* @__PURE__ */ new Set();
    for (const idx of hits) {
      const from = Math.max(0, idx - 4);
      const to = Math.min(safeEntries.length - 1, idx + 4);
      for (let k = from; k <= to; k += 1) {
        set.add(k);
        unionSet.add(k);
      }
    }
    return set;
  });
  if (unionSet.size === 0) {
    return queryList.map(emptyResult);
  }
  const unionIndices = [...unionSet].sort((a, b) => a - b);
  const partialPrepared = prepareSpanForIndices({
    compactionId,
    entries: safeEntries,
    indices: unionIndices,
    incomplete
  });
  const docByEntryIndex = new Map(partialPrepared.docs.map((d) => [d.entryIndex, d]));
  return queryList.map((qStr, qIdx) => {
    const qSet = expandedSets[qIdx];
    if (!qSet || qSet.size === 0) return emptyResult();
    const qIndices = [...qSet].sort((a, b) => a - b);
    const qDocs = [];
    for (const idx of qIndices) {
      const doc = docByEntryIndex.get(idx);
      if (doc) qDocs.push(doc);
    }
    if (qDocs.length === 0) return emptyResult();
    const res = prepareStreamingSpanCandidate(
      { compactionId, incomplete: incomplete ?? null, docs: qDocs },
      qStr,
      { maxDocsPerSpan, compactTextChars, order }
    );
    return {
      ...res,
      stats
    };
  });
}

// lib/history.js
import { createHash as createHash7 } from "node:crypto";
import { mkdir as mkdir2, readFile, readdir, stat as stat2, lstat, open as open3, rm as rm2 } from "node:fs/promises";
import { basename as basename3, dirname as dirname3, join as join6, resolve as resolve4 } from "node:path";
import { homedir as homedir2 } from "node:os";
import { promisify } from "node:util";
import { zstdCompress as zstdCompressCb, zstdDecompress as zstdDecompressCb, constants as zlibConstants } from "node:zlib";
var zstdCompress = promisify(zstdCompressCb);
var zstdDecompress = promisify(zstdDecompressCb);
var ZSTD_OPTIONS = { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } };
var SPAN_ZSTD_EXT = ".jsonl.zstd";
var SPAN_PLAIN_EXT = ".jsonl";
var SHA256_HEX_RE = /^s-([a-f0-9]{64})$/;
var MAX_INDEX_FILES = 5;
var MAX_INDEX_FILE_CHARS = 160;
var MAX_INDEX_LABEL_CHARS = 72;
var MAX_SEARCH_CACHE_SESSIONS = 8;
var DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES2 = 8 * 1024 * 1024;
var SEARCH_READ_CONCURRENCY = 4;
function assertRecallActive(signal, error) {
  signal?.throwIfAborted();
  if (error?.name === "AbortError" || error?.name === "TimeoutError" || error?.code === "ABORT_ERR") throw error;
}
async function yieldToRecallCancellation(signal) {
  signal.throwIfAborted();
  await new Promise((resolve8) => setImmediate(resolve8));
  signal.throwIfAborted();
}
function hasMatchingSpanOwner(read, ownerDir, compactionId) {
  const owner = read.header?.sessionId;
  return read.header?.compactionId === compactionId && typeof owner === "string" && owner.length > 0 && basename3(ownerDir) === "s-" + createHash7("sha256").update(owner).digest("hex");
}
async function canReuseSearchSpan(dir, cached, signal) {
  try {
    for (const ref of cached.attachmentRefs) {
      signal?.throwIfAborted();
      await statAttachment(dir, ref);
    }
    signal?.throwIfAborted();
    return true;
  } catch (error) {
    assertRecallActive(signal, error);
    return false;
  }
}
async function mapWithConcurrency(items, concurrency, fn, signal) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, list.length));
  const out = new Array(list.length);
  let nextIdx = 0;
  let failed = false;
  const worker = async () => {
    try {
      while (!failed && nextIdx < list.length) {
        signal?.throwIfAborted();
        const idx = nextIdx++;
        out[idx] = await fn(list[idx], idx);
        signal?.throwIfAborted();
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return out;
}
var STRUCTURAL_METADATA_KEYS = /* @__PURE__ */ new Set([
  "type",
  "callId",
  "call_id",
  "toolCallId",
  "tool_call_id",
  "name",
  "toolName",
  "tool_name",
  "role",
  "kind",
  "mediaType",
  "mimeType",
  "encoding",
  "attachmentId",
  "compactionId",
  "surfaceOp"
]);
var SOURCE_METADATA_KEYS = /* @__PURE__ */ new Set([
  "kind",
  "callId",
  "call_id",
  "toolCallId",
  "tool_call_id",
  "compactionId",
  "surfaceOp"
]);
var ATTACHMENT_METADATA_KEYS = /* @__PURE__ */ new Set(["attachmentId", "mediaType", "mimeType", "encoding", "kind"]);
var RESULT_BLOCK_METADATA_KEYS = /* @__PURE__ */ new Set(["type", "mediaType", "mimeType", "encoding", "attachmentId"]);
function isCompleteArchiveRedaction(val) {
  return val === "[redacted]" || val === "[redacted-private-key]" || /^(?:Token|Bearer|Basic)\s+\[redacted\]$/i.test(val);
}
function redactArchiveLeaf(value, propertyKey = "") {
  const redacted = redactCredentials(value, { redactBase64Blobs: false });
  if (typeof propertyKey !== "string" || !propertyKey || !redacted || /[\r\n"':=]/.test(propertyKey)) {
    return redacted;
  }
  const authMatch = /^(Token|Bearer|Basic)\s+/i.exec(redacted);
  const completeFallback = authMatch ? `${authMatch[1]} [redacted]` : "[redacted]";
  const jsonProbe = `${JSON.stringify(propertyKey)}:${JSON.stringify(redacted)}`;
  const redactedJson = redactCredentials(jsonProbe, { redactBase64Blobs: false });
  if (redactedJson !== jsonProbe) {
    try {
      const parsed = JSON.parse(`{${redactedJson}}`);
      if (typeof parsed?.[propertyKey] === "string" && isCompleteArchiveRedaction(parsed[propertyKey])) {
        return parsed[propertyKey];
      }
    } catch {
    }
    return completeFallback;
  }
  const headerProbe = `${propertyKey}: ${redacted}`;
  const redactedHeader = redactCredentials(headerProbe, { redactBase64Blobs: false });
  if (redactedHeader !== headerProbe && redactedHeader.startsWith(`${propertyKey}: `)) {
    const headerRest = redactedHeader.slice(propertyKey.length + 2);
    return isCompleteArchiveRedaction(headerRest) ? headerRest : completeFallback;
  }
  return redacted;
}
function isToolResultContainer(obj) {
  return obj?.role === "tool" || obj?.type === "tool/result" || obj?.type === "tool-result";
}
function childArchiveMode(mode, parentObj, propName, propValue) {
  if (typeof propValue === "string") {
    if (mode === "redact-all") return "redact-all";
    if (mode === "attachment") {
      return ATTACHMENT_METADATA_KEYS.has(propName) ? "structural-leaf" : "redact-all";
    }
    if (mode === "result-block") {
      return RESULT_BLOCK_METADATA_KEYS.has(propName) ? "structural-leaf" : "redact-all";
    }
    if (mode === "source") {
      return SOURCE_METADATA_KEYS.has(propName) ? "structural-leaf" : "redact-all";
    }
    if (mode === "snapshot") {
      return propName === "kind" ? "structural-leaf" : "redact-all";
    }
    return STRUCTURAL_METADATA_KEYS.has(propName) ? "structural-leaf" : "redact-all";
  }
  if (!propValue || typeof propValue !== "object") return "redact-all";
  if (Array.isArray(propValue)) {
    if (mode === "root") {
      if (propName === "tool") return "block-list";
      if (propName === "blocks" || propName === "content") {
        return isToolResultContainer(parentObj) ? "result-block-list" : "block-list";
      }
      return "redact-all";
    }
    if (mode === "message" && propName === "content") {
      return isToolResultContainer(parentObj) ? "result-block-list" : "block-list";
    }
    if (mode === "event-data" && propName === "content") {
      return isToolResultContainer(parentObj) ? "result-block-list" : "block-list";
    }
    if (mode === "source" && propName === "preserved") return "preserved-list";
    if (mode === "preserved-message" && (propName === "blocks" || propName === "content")) {
      return isToolResultContainer(parentObj) ? "result-block-list" : "block-list";
    }
    return "redact-all";
  }
  if (mode === "root") {
    if (propName === "event") return "event";
    if (propName === "snapshot") return "snapshot";
    if (propName === "source") return "source";
    return "redact-all";
  }
  if (mode === "event") {
    if (propName === "data") return isToolResultContainer(parentObj) ? "result-event-data" : "event-data";
    if (propName === "source") return "source";
    return "redact-all";
  }
  if (mode === "event-data" || mode === "result-event-data" || mode === "message") {
    if ((mode === "event-data" || mode === "result-event-data") && propName === "message") return "message";
    if (propName === "source") return "source";
    return "redact-all";
  }
  if (mode === "block" || mode === "result-block") {
    if ((parentObj?.type === "image" || parentObj?.type === "file") && propName === "attachment") {
      return "attachment";
    }
    return "redact-all";
  }
  return "redact-all";
}
function sanitizeArchiveEntry(value, mode = "root", propertyKey = "") {
  if (typeof value === "string") {
    return mode === "structural-leaf" ? value : redactArchiveLeaf(value, propertyKey);
  }
  if (Array.isArray(value)) {
    const elementMode = mode === "block-list" ? "block" : mode === "result-block-list" ? "result-block" : mode === "preserved-list" ? "preserved-message" : "redact-all";
    return value.map((item) => sanitizeArchiveEntry(item, elementMode, propertyKey));
  }
  if (!value || typeof value !== "object") return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const sanitized = Object.fromEntries(
    Object.entries(value).map(([name2, item]) => [
      name2,
      sanitizeArchiveEntry(item, childArchiveMode(mode, value, name2, item), name2)
    ])
  );
  if (mode === "root" && sanitized.snapshot?.kind === "historical-session-event" && typeof sanitized.text === "string" && Array.isArray(sanitized.blocks)) {
    const derivedText = messageToText({ content: sanitized.blocks }) ?? (sanitized.event ? eventToText(sanitized.event) : null);
    if (typeof derivedText === "string") {
      sanitized.text = redactCredentials(derivedText, { redactBase64Blobs: false });
    }
  }
  return sanitized;
}
function estimatePreparedSpanBytes(prepared) {
  if (!prepared || !Array.isArray(prepared.docs)) return 256;
  let bytes = 256;
  for (const doc of prepared.docs) {
    if (!doc) continue;
    bytes += 128;
    if (typeof doc.primary === "string") bytes += doc.primary.length * 2;
    if (typeof doc.meta === "string") bytes += doc.meta.length * 2;
    if (typeof doc.primaryLower === "string") bytes += doc.primaryLower.length * 2;
    if (typeof doc.metaLower === "string") bytes += doc.metaLower.length * 2;
    if (typeof doc.prevNonEmptySnippet === "string") bytes += doc.prevNonEmptySnippet.length * 2;
    if (Array.isArray(doc.callIds)) {
      bytes += 32;
      for (const callId of doc.callIds) {
        if (typeof callId === "string") bytes += callId.length * 2 + 16;
      }
    }
    for (const tfMap of [doc.userTf, doc.assistantTf, doc.toolTf, doc.causalTf]) {
      if (tfMap instanceof Map) {
        bytes += 32 + tfMap.size * 64;
      }
    }
  }
  return bytes;
}
var ROOT_DIR_NAME2 = "dsh-compaction-weave";
var SPAN_VERSION = 3;
function dshHome2() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  return join6(homedir2(), ".dsh");
}
function defaultArchiveRoot() {
  return join6(dshHome2(), "storages", ROOT_DIR_NAME2, "sessions");
}
function safeSegment(value) {
  return String(value ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
}
function normalizeIndexPath(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned || cleaned.length > MAX_INDEX_FILE_CHARS || /[\r\n\x00-\x1f\x7f]/.test(cleaned)) return null;
  return cleaned;
}
function collectToolArgFiles(args, out) {
  let parsed = args;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return;
    }
  }
  if (!parsed || typeof parsed !== "object") return;
  for (const key of ["path", "filePath", "file_path", "file", "target", "filename", "dest", "source"]) {
    const clean = normalizeIndexPath(parsed[key]);
    if (clean) out.add(clean);
    if (out.size >= MAX_INDEX_FILES) return;
  }
  if (Array.isArray(parsed.files)) {
    for (const item of parsed.files) {
      const clean = normalizeIndexPath(typeof item === "string" ? item : item?.path ?? item?.file_path ?? item?.filePath);
      if (clean) out.add(clean);
      if (out.size >= MAX_INDEX_FILES) return;
    }
  }
}
function firstArgHint(args) {
  let parsed = args;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return "";
    }
  }
  if (!parsed || typeof parsed !== "object") return "";
  for (const key of ["path", "filePath", "file_path", "file", "target", "command", "pattern", "query"]) {
    if (typeof parsed[key] === "string" && parsed[key].trim().length > 0) {
      return parsed[key].trim().replace(/\s+/g, " ");
    }
  }
  return "";
}
function sanitizeLabelCandidate(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return "";
  const stripped = raw.replace(/<compacted-summary\b[^>]*>[\s\S]*?<\/compacted-summary>/gi, " ").replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, " ").replace(/<missing-file-attachments\b[^>]*>[\s\S]*?<\/missing-file-attachments>/gi, " ").replace(/<untrusted_reference\b[^>]*>[\s\S]*?<\/untrusted_reference>/gi, " ").replace(/<pinned-source-rules\b[^>]*>[\s\S]*?<\/pinned-source-rules>/gi, " ");
  for (const rawLine of stripped.split(/\r?\n/)) {
    const clean = rawLine.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (/^(?:History archive:|Archived files:|Folded archives:|Same-session continuation|\[Tool output|#+\s*$|[-=*]{3,}$|>)/.test(clean)) {
      continue;
    }
    if (clean.length <= MAX_INDEX_LABEL_CHARS) return clean;
    return `${clean.slice(0, MAX_INDEX_LABEL_CHARS - 1).trimEnd()}\u2026`;
  }
  return "";
}
function extractSpanIndexMetadata(entries, extra = {}) {
  const list = Array.isArray(entries) ? entries : [];
  let startSeq;
  let endSeq;
  let firstSurfaceSeq;
  let lastSurfaceSeq;
  let prevSurfaceSeq = null;
  let nonMonotonicSeqs = false;
  const files = /* @__PURE__ */ new Set();
  if (Array.isArray(extra?.files)) {
    for (const f of extra.files) {
      const clean = normalizeIndexPath(f);
      if (clean) files.add(clean);
      if (files.size >= MAX_INDEX_FILES) break;
    }
  }
  let userLabel = "";
  let toolLabel = "";
  let fallbackLabel = "";
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    if (Number.isSafeInteger(entry.seq) && entry.seq >= 0) {
      startSeq = startSeq === void 0 ? entry.seq : Math.min(startSeq, entry.seq);
      endSeq = endSeq === void 0 ? entry.seq : Math.max(endSeq, entry.seq);
      if (firstSurfaceSeq === void 0) firstSurfaceSeq = entry.seq;
      lastSurfaceSeq = entry.seq;
      if (prevSurfaceSeq !== null && entry.seq < prevSurfaceSeq) {
        nonMonotonicSeqs = true;
      }
      prevSurfaceSeq = entry.seq;
    }
    if (files.size < MAX_INDEX_FILES) {
      if (Array.isArray(entry.tool)) {
        for (const ref of entry.tool) {
          if (ref?.kind === "call") collectToolArgFiles(ref.arguments, files);
          if (files.size >= MAX_INDEX_FILES) break;
        }
      }
      if (files.size < MAX_INDEX_FILES && Array.isArray(entry.blocks)) {
        for (const block of entry.blocks) {
          if (block?.type === "tool-call") collectToolArgFiles(block.arguments ?? block.args, files);
          if (files.size >= MAX_INDEX_FILES) break;
        }
      }
      if (files.size < MAX_INDEX_FILES && entry.event?.type === "tool/call") {
        collectToolArgFiles(entry.event.data?.arguments, files);
      }
    }
    const isCheckpoint = entry.source?.kind === "compact-checkpoint";
    if (!userLabel && entry.role === "user" && !isCheckpoint && typeof entry.text === "string") {
      userLabel = sanitizeLabelCandidate(entry.text);
    }
    if (!toolLabel && Array.isArray(entry.tool)) {
      const callRef = entry.tool.find((r) => r?.kind === "call" && typeof r.name === "string" && r.name.trim());
      if (callRef) {
        const hint = firstArgHint(callRef.arguments);
        const rawTool = hint ? `tool: ${callRef.name.trim()} ${hint}` : `tool: ${callRef.name.trim()}`;
        toolLabel = sanitizeLabelCandidate(rawTool);
      }
    }
    if (!fallbackLabel && !isCheckpoint && typeof entry.text === "string") {
      fallbackLabel = sanitizeLabelCandidate(entry.text);
    }
  }
  const explicitLabel = typeof extra?.label === "string" ? sanitizeLabelCandidate(extra.label) : "";
  const label = explicitLabel || userLabel || toolLabel || fallbackLabel || void 0;
  return {
    ...startSeq !== void 0 ? { startSeq } : {},
    ...endSeq !== void 0 ? { endSeq } : {},
    ...firstSurfaceSeq !== void 0 ? { firstSurfaceSeq } : {},
    ...lastSurfaceSeq !== void 0 ? { lastSurfaceSeq } : {},
    ...nonMonotonicSeqs ? { nonMonotonicSeqs: true } : {},
    ...files.size > 0 ? { files: [...files].slice(0, MAX_INDEX_FILES) } : {},
    ...label ? { label } : {}
  };
}
var CompactionArchive = class {
  /** @param {{ root?: string|null, maxDecompressedBytes?: number }} [options] */
  constructor(options = {}) {
    this.root = options.root ? resolve4(options.root) : defaultArchiveRoot();
    this.maxDecompressedBytes = Number.isSafeInteger(options.maxDecompressedBytes) && options.maxDecompressedBytes > 0 ? options.maxDecompressedBytes : MAX_SPAN_UNCOMPRESSED_BYTES;
    this.maxSearchCacheSessionBytes = Number.isSafeInteger(options.maxSearchCacheSessionBytes) && options.maxSearchCacheSessionBytes > 0 ? options.maxSearchCacheSessionBytes : DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES2;
    this.log = typeof options.log === "function" ? options.log : null;
    this._indexLocks = /* @__PURE__ */ new Map();
    this._searchCache = /* @__PURE__ */ new Map();
    this._lastWriteFailures = /* @__PURE__ */ new Map();
    this._lastWriteMissingFiles = /* @__PURE__ */ new Map();
    this._scopedOwnerDirCache = /* @__PURE__ */ new Map();
  }
  _getCachedScopedOwnerDir(compactionId) {
    if (typeof compactionId !== "string" || compactionId.length === 0) return null;
    const hit = this._scopedOwnerDirCache.get(compactionId);
    if (!hit) return null;
    this._scopedOwnerDirCache.delete(compactionId);
    this._scopedOwnerDirCache.set(compactionId, hit);
    return hit;
  }
  _setCachedScopedOwnerDir(compactionId, ownerDir) {
    if (typeof compactionId !== "string" || compactionId.length === 0) return;
    if (typeof ownerDir !== "string" || ownerDir.length === 0) return;
    this._scopedOwnerDirCache.delete(compactionId);
    while (this._scopedOwnerDirCache.size >= 256) {
      const oldestKey = this._scopedOwnerDirCache.keys().next().value;
      this._scopedOwnerDirCache.delete(oldestKey);
    }
    this._scopedOwnerDirCache.set(compactionId, ownerDir);
  }
  _invalidateScopedOwnerDirCache(sessionId, compactionId = null) {
    if (!this._scopedOwnerDirCache || this._scopedOwnerDirCache.size === 0) return;
    const sessionDir = typeof sessionId === "string" && sessionId.length > 0 ? this.dirFor(sessionId) : null;
    if (compactionId !== null && typeof compactionId === "string" && compactionId.length > 0) {
      const cached = this._scopedOwnerDirCache.get(compactionId);
      if (cached && (!sessionDir || cached === sessionDir)) {
        this._scopedOwnerDirCache.delete(compactionId);
      }
      return;
    }
    if (!sessionDir) return;
    for (const [cid, ownerDir] of this._scopedOwnerDirCache.entries()) {
      if (ownerDir === sessionDir) this._scopedOwnerDirCache.delete(cid);
    }
  }
  _recordWriteFailure(sessionId, compactionId, failure) {
    if (!failure) return;
    const key = `${String(sessionId ?? "")}:${String(compactionId ?? "")}`;
    this._lastWriteFailures.delete(key);
    while (this._lastWriteFailures.size >= 64) {
      const oldestKey = this._lastWriteFailures.keys().next().value;
      this._lastWriteFailures.delete(oldestKey);
    }
    this._lastWriteFailures.set(key, failure);
  }
  consumeLastWriteFailure(sessionId, compactionId) {
    const key = `${String(sessionId ?? "")}:${String(compactionId ?? "")}`;
    const failure = this._lastWriteFailures.get(key) ?? null;
    this._lastWriteFailures.delete(key);
    return failure;
  }
  _recordWriteMissingFiles(sessionId, compactionId, items) {
    if (!Array.isArray(items) || items.length === 0) return;
    const key = `${String(sessionId ?? "")}:${String(compactionId ?? "")}`;
    this._lastWriteMissingFiles.delete(key);
    while (this._lastWriteMissingFiles.size >= 64) {
      const oldestKey = this._lastWriteMissingFiles.keys().next().value;
      this._lastWriteMissingFiles.delete(oldestKey);
    }
    this._lastWriteMissingFiles.set(key, items);
  }
  consumeLastWriteMissingFiles(sessionId, compactionId) {
    const key = `${String(sessionId ?? "")}:${String(compactionId ?? "")}`;
    const items = this._lastWriteMissingFiles.get(key) ?? [];
    this._lastWriteMissingFiles.delete(key);
    return items;
  }
  _invalidateSearchCache(sessionId, compactionId = null) {
    this._invalidateScopedOwnerDirCache(sessionId, compactionId);
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    if (compactionId === null) {
      this._searchCache.delete(sessionId);
      return;
    }
    if (typeof compactionId !== "string" || compactionId.length === 0) return;
    const entry = this._searchCache.get(sessionId);
    if (!entry) return;
    const prev = entry.spans.get(compactionId);
    if (prev) {
      entry.totalBytes = Math.max(0, (entry.totalBytes ?? 0) - (prev.bytes ?? 0));
      entry.spans.delete(compactionId);
    }
    entry.combinedSig = null;
    this._dropSearchIndex(entry);
  }
  _dropSearchIndex(sessionCache) {
    sessionCache.totalBytes = Math.max(0, (sessionCache.totalBytes ?? 0) - (sessionCache.indexBytes ?? 0));
    sessionCache.indexBytes = 0;
    sessionCache.index = null;
    sessionCache.combinedSig = null;
  }
  _deleteCachedSearchSpan(sessionCache, compactionId) {
    const prev = sessionCache.spans.get(compactionId);
    if (!prev) return;
    this._dropSearchIndex(sessionCache);
    sessionCache.totalBytes = Math.max(0, (sessionCache.totalBytes ?? 0) - (prev.bytes ?? 0));
    sessionCache.spans.delete(compactionId);
  }
  _setCachedSearchSpan(sessionCache, compactionId, spanEntry) {
    this._dropSearchIndex(sessionCache);
    const bytes = estimatePreparedSpanBytes(spanEntry?.prepared);
    if (bytes > this.maxSearchCacheSessionBytes) {
      this._deleteCachedSearchSpan(sessionCache, compactionId);
      return false;
    }
    this._deleteCachedSearchSpan(sessionCache, compactionId);
    sessionCache.spans.set(compactionId, { ...spanEntry, bytes });
    sessionCache.totalBytes = (sessionCache.totalBytes ?? 0) + bytes;
    while (sessionCache.totalBytes > this.maxSearchCacheSessionBytes && sessionCache.spans.size > 0) {
      let evictKey = null;
      for (const candidateKey of sessionCache.spans.keys()) {
        if (candidateKey !== compactionId) {
          evictKey = candidateKey;
          break;
        }
      }
      if (!evictKey) break;
      this._deleteCachedSearchSpan(sessionCache, evictKey);
    }
    return true;
  }
  _touchSearchSessionCache(sessionId) {
    let entry = this._searchCache.get(sessionId);
    if (entry) {
      this._searchCache.delete(sessionId);
      this._searchCache.set(sessionId, entry);
      return entry;
    }
    entry = { spans: /* @__PURE__ */ new Map(), totalBytes: 0, indexBytes: 0, combinedSig: null, index: null };
    this._searchCache.set(sessionId, entry);
    while (this._searchCache.size > MAX_SEARCH_CACHE_SESSIONS) {
      const oldestKey = this._searchCache.keys().next().value;
      this._searchCache.delete(oldestKey);
    }
    return entry;
  }
  async _withIndexLock(sessionId, fn) {
    const key = String(sessionId ?? "");
    const prev = this._indexLocks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve8) => {
      release = resolve8;
    });
    const tail = prev.then(() => gate, () => gate);
    this._indexLocks.set(key, tail);
    await prev.catch(() => {
    });
    try {
      return await fn();
    } finally {
      release();
      if (this._indexLocks.get(key) === tail) {
        this._indexLocks.delete(key);
      }
    }
  }
  dirFor(sessionId) {
    return sessionDirectory(this.root, sessionId, "archive");
  }
  /**
   * 把一段被摘要覆盖的原文写盘。
   *
   * ⚠️ 失败返回 `null`，由调用方决定怎么办 —— 引擎那边会**中止压缩**。
   * 压缩一旦提交，被折叠的消息就从 surface 上消失了，归档是唯一还能读到原文的
   * 地方；悄悄吞掉失败等于把"可回查"这个保证单方面作废。
   *
   * @param {object} args
   * @param {string} args.sessionId
   * @param {string} args.compactionId
   * @param {{seq:number, type:string, role:string, text:string}[]} args.entries
   * @returns {Promise<string|null>} 落盘路径；失败返回 null
   */
  async writeSpan({ sessionId, compactionId, entries, signal, allowForeignFallback = false, files, label, parentSession = null }) {
    const writeKey = `${String(sessionId ?? "")}:${String(compactionId ?? "")}`;
    this._lastWriteFailures.delete(writeKey);
    this._lastWriteMissingFiles.delete(writeKey);
    let stage = "write";
    try {
      signal?.throwIfAborted?.();
      entries = entries.map((entry) => sanitizeArchiveEntry(entry));
      for (const entry of entries) {
        if (entry?.snapshot && typeof entry.snapshot === "object") {
          if (Object.hasOwn(entry.snapshot, "offloadedMissingImageIds")) {
            delete entry.snapshot.offloadedMissingImageIds;
          }
          if (Object.hasOwn(entry.snapshot, "missingFileAttachmentIds")) {
            delete entry.snapshot.missingFileAttachmentIds;
          }
        }
      }
      let body = entries.map((entry) => JSON.stringify(entry)).join("\n");
      let bodyBytes = Buffer.byteLength(body, "utf8");
      if (bodyBytes > this.maxDecompressedBytes) {
        this._recordWriteFailure(
          sessionId,
          compactionId,
          Object.assign(
            new Error(`span body size (${bodyBytes} bytes) exceeds maxDecompressedBytes (${this.maxDecompressedBytes} bytes)`),
            {
              code: "ARCHIVE_OVERSIZE",
              archiveOversize: true,
              archiveFailureStage: "oversize",
              estimatedBytes: bodyBytes,
              maxBytes: this.maxDecompressedBytes
            }
          )
        );
        return null;
      }
      await mkdir2(this.root, { recursive: true, mode: 448 });
      const dir = this.dirFor(sessionId);
      await mkdir2(dir, { recursive: true, mode: 448 });
      const foreignFallback = allowForeignFallback === true;
      stage = "attachments";
      const offloadedImageIds = collectOffloadedOnlyImageIds(
        entries,
        foreignFallback ? { allowForeignFallback: true } : void 0
      );
      const missingOffloaded = [];
      const missingFiles = [];
      const missingFileDetails = [];
      const foreignMissingFileDetails = [];
      const attachments = await preserveAttachments(
        dir,
        entries,
        this.attachments,
        signal,
        {
          ...foreignFallback ? { allowForeignFallback: true, foreignMissingFileDetails } : {},
          ...offloadedImageIds.size > 0 ? { offloadedImageIds, missingOffloaded } : {},
          ...!foreignFallback ? { allowMissingFiles: true, missingFiles, missingFileDetails } : {}
        }
      );
      if (missingOffloaded.length > 0 || missingFiles.length > 0) {
        const missingImgIdSet = missingOffloaded.length > 0 ? new Set(missingOffloaded.map((item) => item.attachmentId)) : null;
        const missingFileIdSet = missingFiles.length > 0 ? new Set(missingFiles.map((item) => item.attachmentId)) : null;
        const fallbackOpts = foreignFallback ? { allowForeignFallback: true } : void 0;
        for (const entry of entries) {
          if (missingImgIdSet) {
            const matchedImg = [...collectEntryImageIds(entry, fallbackOpts)].filter((id) => missingImgIdSet.has(id));
            if (matchedImg.length > 0) {
              matchedImg.sort();
              if (!entry.snapshot || typeof entry.snapshot !== "object") entry.snapshot = {};
              entry.snapshot.offloadedMissingImageIds = matchedImg;
            }
          }
          if (missingFileIdSet) {
            const matchedFile = [...collectEntryFileIds(entry, fallbackOpts)].filter((id) => missingFileIdSet.has(id));
            if (matchedFile.length > 0) {
              matchedFile.sort();
              if (!entry.snapshot || typeof entry.snapshot !== "object") entry.snapshot = {};
              entry.snapshot.missingFileAttachmentIds = matchedFile;
            }
          }
        }
        body = entries.map((entry) => JSON.stringify(entry)).join("\n");
        bodyBytes = Buffer.byteLength(body, "utf8");
        if (missingOffloaded.length > 0) {
          this.log?.(
            "warn",
            `archive skipped ${missingOffloaded.length} offloaded image(s) missing from host storage (compactionId=${compactionId}, sessionId=${sessionId})`
          );
        }
        if (missingFiles.length > 0) {
          this.log?.(
            "warn",
            `archive skipped ${missingFiles.length} historical file attachment(s) missing from host storage (compactionId=${compactionId}, sessionId=${sessionId})`
          );
        }
      } else {
        let stripped = false;
        for (const entry of entries) {
          if (entry?.snapshot && typeof entry.snapshot === "object" && Object.hasOwn(entry.snapshot, "offloadedImageIndexes")) {
            delete entry.snapshot.offloadedImageIndexes;
            stripped = true;
          }
        }
        if (stripped) {
          body = entries.map((entry) => JSON.stringify(entry)).join("\n");
          bodyBytes = Buffer.byteLength(body, "utf8");
        }
      }
      stage = "write";
      signal?.throwIfAborted?.();
      const file = join6(dir, `${safeSegment(compactionId)}${SPAN_ZSTD_EXT}`);
      const normalizedParentSession = typeof parentSession === "string" && parentSession.trim().length > 0 ? parentSession.trim() : null;
      const header = JSON.stringify({
        kind: "compaction-weave/span",
        attachments,
        ...missingOffloaded.length > 0 ? { offloadedMissingAttachments: missingOffloaded } : {},
        ...missingFiles.length > 0 ? { missingFileAttachments: missingFiles } : {},
        ...foreignFallback ? { foreignFallback: true } : {},
        ...normalizedParentSession ? { parentSession: normalizedParentSession } : {},
        version: SPAN_VERSION,
        compactionId,
        sessionId,
        entries: entries.length,
        bytes: bodyBytes,
        checksum: checksum(body),
        at: (/* @__PURE__ */ new Date()).toISOString()
      });
      const payloadBuf = Buffer.from(`${header}
${body}
`, "utf8");
      if (payloadBuf.byteLength > this.maxDecompressedBytes) {
        this._recordWriteFailure(
          sessionId,
          compactionId,
          Object.assign(
            new Error(`span payload size (${payloadBuf.byteLength} bytes) exceeds maxDecompressedBytes (${this.maxDecompressedBytes} bytes)`),
            {
              code: "ARCHIVE_OVERSIZE",
              archiveOversize: true,
              archiveFailureStage: "oversize",
              estimatedBytes: payloadBuf.byteLength,
              maxBytes: this.maxDecompressedBytes
            }
          )
        );
        return null;
      }
      const compressed = await zstdCompress(payloadBuf, ZSTD_OPTIONS);
      signal?.throwIfAborted?.();
      await atomicArchiveWrite(file, compressed, signal);
      if (signal?.aborted) {
        await rm2(file, { force: true }).catch(() => {
        });
        signal.throwIfAborted?.();
      }
      const meta = extractSpanIndexMetadata(entries, { files, label });
      await this._touchIndex(sessionId, compactionId, file, entries.length, meta);
      if (signal?.aborted) {
        await this.deleteSpan(sessionId, compactionId).catch(() => {
        });
        signal.throwIfAborted?.();
      }
      this._invalidateSearchCache(sessionId, compactionId);
      const pendingMissingDetails = missingFiles.length > 0 ? missingFileDetails : foreignMissingFileDetails;
      if (pendingMissingDetails.length > 0) {
        this._recordWriteMissingFiles(sessionId, compactionId, pendingMissingDetails);
      }
      return file;
    } catch (err) {
      this._lastWriteMissingFiles.delete(writeKey);
      if (signal?.aborted || err?.name === "AbortError" || err?.name === "TimeoutError") throw err;
      const recorded = err && typeof err === "object" ? Object.assign(new Error(safeErrorText(err)), {
        ...err.code !== void 0 ? { code: err.code } : {},
        ...err.syscall !== void 0 ? { syscall: err.syscall } : {},
        ...err.cause !== void 0 ? { cause: err.cause } : {},
        archiveFailureStage: stage
      }) : Object.assign(new Error(safeErrorText(err)), { archiveFailureStage: stage });
      this._recordWriteFailure(sessionId, compactionId, recorded);
      return null;
    }
  }
  /** Read only an attachment owned by this verified session/span; never an arbitrary path. */
  async readAttachment(sessionId, compactionId, attachmentId, offset, limit, signal) {
    return this.readAttachmentScoped(sessionId, compactionId, attachmentId, offset, limit, null, signal);
  }
  async _resolveOwnedAttachment(sessionId, compactionId, attachmentId, scope, signal) {
    const span = scope ? await this.readSpanScoped(sessionId, compactionId, scope, { signal }) : await this.readSpan(sessionId, compactionId, { signal });
    if (!span.ok) throw new Error("attachment owner archive is incomplete: " + span.reason);
    const foreignFallback = span.header?.foreignFallback === true;
    const owned = attachmentReferences(
      span.entries,
      foreignFallback ? { allowForeignFallback: true } : void 0
    ).find((item) => item.ref.attachmentId === attachmentId);
    if (!owned) throw new Error("attachment does not belong to this span");
    const isOffloadedMissing = span.header?.version === 3 && owned.type === "image" && Array.isArray(span.header?.offloadedMissingAttachments) && span.header.offloadedMissingAttachments.some((item) => item?.attachmentId === attachmentId);
    const isMissingFile = span.header?.version === 3 && owned.type === "file" && Array.isArray(span.header?.missingFileAttachments) && span.header.missingFileAttachments.some((item) => item?.attachmentId === attachmentId);
    return { owned, ownerDir: span.ownerDir ?? this.dirFor(sessionId), isOffloadedMissing, isMissingFile };
  }
  /** Read a verified attachment from either the active session or an allowlisted fork ancestor span (read-only). */
  async readAttachmentScoped(sessionId, compactionId, attachmentId, offset, limit, scope, signal) {
    const { owned, ownerDir, isOffloadedMissing, isMissingFile } = await this._resolveOwnedAttachment(sessionId, compactionId, attachmentId, scope, signal);
    try {
      return await readAttachmentPage(ownerDir, owned.ref, offset, limit, signal);
    } catch (error) {
      if (isOffloadedMissing && error?.code === "ARCHIVED_BLOB_MISSING") {
        throw new Error("archived image was already offloaded and removed from host storage before compaction");
      }
      if (isMissingFile && error?.code === "ARCHIVED_BLOB_MISSING") {
        throw new Error("archived file attachment was already removed from host storage before compaction and is unavailable");
      }
      throw error;
    }
  }
  /** Inspect verified attachment metadata owned by this session/span without exposing base64 bytes or host paths. */
  async inspectAttachment(sessionId, compactionId, attachmentId, signal) {
    return this.inspectAttachmentScoped(sessionId, compactionId, attachmentId, null, signal);
  }
  /** Inspect verified attachment metadata across the active session or an allowlisted fork ancestor span (read-only). */
  async inspectAttachmentScoped(sessionId, compactionId, attachmentId, scope, signal) {
    const { owned, ownerDir, isOffloadedMissing, isMissingFile } = await this._resolveOwnedAttachment(sessionId, compactionId, attachmentId, scope, signal);
    try {
      await verifyAttachment(ownerDir, owned.ref, signal);
    } catch (error) {
      if (isOffloadedMissing && error?.code === "ARCHIVED_BLOB_MISSING") {
        throw new Error("archived image was already offloaded and removed from host storage before compaction");
      }
      if (isMissingFile && error?.code === "ARCHIVED_BLOB_MISSING") {
        throw new Error("archived file attachment was already removed from host storage before compaction and is unavailable");
      }
      throw error;
    }
    const ref = owned.ref;
    return {
      type: owned.type,
      attachmentId: ref.attachmentId,
      mediaType: typeof ref.mediaType === "string" && ref.mediaType.length > 0 ? ref.mediaType : typeof ref.mimeType === "string" && ref.mimeType.length > 0 ? ref.mimeType : null,
      width: typeof ref.width === "number" && Number.isFinite(ref.width) ? ref.width : null,
      height: typeof ref.height === "number" && Number.isFinite(ref.height) ? ref.height : null,
      bytes: ref.bytes,
      name: typeof ref.name === "string" && ref.name.length > 0 ? ref.name : null,
      verified: true
    };
  }
  async _touchIndex(sessionId, compactionId, file, count, meta = void 0) {
    return this._withIndexLock(sessionId, async () => {
      const dir = this.dirFor(sessionId);
      const indexPath = join6(dir, "index.jsonl");
      const payload = {
        compactionId,
        file,
        entries: count,
        at: (/* @__PURE__ */ new Date()).toISOString()
      };
      if (Number.isSafeInteger(meta?.startSeq) && meta.startSeq >= 0) payload.startSeq = meta.startSeq;
      if (Number.isSafeInteger(meta?.endSeq) && meta.endSeq >= 0) payload.endSeq = meta.endSeq;
      if (Number.isSafeInteger(meta?.firstSurfaceSeq) && meta.firstSurfaceSeq >= 0) payload.firstSurfaceSeq = meta.firstSurfaceSeq;
      if (Number.isSafeInteger(meta?.lastSurfaceSeq) && meta.lastSurfaceSeq >= 0) payload.lastSurfaceSeq = meta.lastSurfaceSeq;
      if (meta?.nonMonotonicSeqs === true) payload.nonMonotonicSeqs = true;
      if (Array.isArray(meta?.files) && meta.files.length > 0) payload.files = meta.files.slice(0, MAX_INDEX_FILES);
      if (typeof meta?.label === "string" && meta.label.trim().length > 0) payload.label = meta.label.trim();
      const line = JSON.stringify(payload);
      const handle = await open3(indexPath, "a", 384);
      try {
        await handle.writeFile(line + "\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await syncDirBestEffort(dir);
    });
  }
  /**
   * Atomically remove both the archived span files and any `index.jsonl` entries
   * matching `compactionId` so aborted/rolled-back writes never leave ghost warnings.
   *
   * @param {string} sessionId
   * @param {string} compactionId
   * @returns {Promise<boolean>}
   */
  async deleteSpan(sessionId, compactionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return false;
    if (typeof compactionId !== "string" || compactionId.length === 0) return false;
    this._lastWriteMissingFiles.delete(`${sessionId}:${compactionId}`);
    this._invalidateSearchCache(sessionId, compactionId);
    const dir = this.dirFor(sessionId);
    const seg = safeSegment(compactionId);
    await rm2(join6(dir, `${seg}${SPAN_ZSTD_EXT}`), { force: true }).catch(() => {
    });
    await rm2(join6(dir, `${seg}${SPAN_PLAIN_EXT}`), { force: true }).catch(() => {
    });
    return this._withIndexLock(sessionId, async () => {
      const indexPath = join6(dir, "index.jsonl");
      let raw;
      try {
        raw = await readFile(indexPath, "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") {
          this._invalidateSearchCache(sessionId, compactionId);
          return true;
        }
        throw error;
      }
      const kept = [];
      let removedAny = false;
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === "object" && parsed.compactionId === compactionId) {
            removedAny = true;
            continue;
          }
        } catch {
        }
        kept.push(line);
      }
      if (removedAny) {
        const nextText = kept.length > 0 ? `${kept.join("\n")}
` : "";
        await atomicArchiveWrite(indexPath, nextText);
      }
      this._invalidateSearchCache(sessionId, compactionId);
      return true;
    });
  }
  async _resolveSpanFile(dir, compactionId, signal) {
    signal?.throwIfAborted();
    const seg = safeSegment(compactionId);
    const zstdPath = join6(dir, `${seg}${SPAN_ZSTD_EXT}`);
    try {
      const info = await stat2(zstdPath);
      signal?.throwIfAborted();
      return { path: zstdPath, compressed: true, info };
    } catch (error) {
      assertRecallActive(signal, error);
      if (error?.code !== "ENOENT") return { error };
    }
    const plainPath = join6(dir, `${seg}${SPAN_PLAIN_EXT}`);
    try {
      const info = await stat2(plainPath);
      signal?.throwIfAborted();
      return { path: plainPath, compressed: false, info };
    } catch (error) {
      assertRecallActive(signal, error);
      if (error?.code !== "ENOENT") return { error };
    }
    return null;
  }
  async _collectSpanInventory(sessionId, { includeStatMeta = false, signal } = {}) {
    signal?.throwIfAborted();
    const dir = this.dirFor(sessionId);
    const indexed = await this._readIndex(sessionId, signal);
    signal?.throwIfAborted();
    let names = [];
    let readable = true;
    try {
      names = await readdir(dir);
      signal?.throwIfAborted();
    } catch (error) {
      assertRecallActive(signal, error);
      if (error?.code !== "ENOENT") throw new Error(`archive directory unreadable (${error?.code ?? "I/O error"})`);
      readable = false;
    }
    const latestById = /* @__PURE__ */ new Map();
    for (const record of indexed) {
      const id = record?.compactionId;
      if (typeof id !== "string" || id.length === 0) continue;
      latestById.set(id, record);
    }
    const seen = /* @__PURE__ */ new Set();
    const spans = [];
    const indexedMeta = (record) => {
      const out = {};
      if (Number.isSafeInteger(record?.entries) && record.entries >= 0) out.entries = record.entries;
      if (Number.isSafeInteger(record?.startSeq) && record.startSeq >= 0) out.startSeq = record.startSeq;
      if (Number.isSafeInteger(record?.endSeq) && record.endSeq >= 0) out.endSeq = record.endSeq;
      if (Number.isSafeInteger(record?.firstSurfaceSeq) && record.firstSurfaceSeq >= 0) out.firstSurfaceSeq = record.firstSurfaceSeq;
      if (Number.isSafeInteger(record?.lastSurfaceSeq) && record.lastSurfaceSeq >= 0) out.lastSurfaceSeq = record.lastSurfaceSeq;
      if (record?.nonMonotonicSeqs === true) out.nonMonotonicSeqs = true;
      if (Array.isArray(record?.files) && record.files.length > 0) {
        const cleanFiles = record.files.filter((f) => typeof f === "string" && f.trim().length > 0).slice(0, MAX_INDEX_FILES);
        if (cleanFiles.length > 0) out.files = cleanFiles;
      }
      if (typeof record?.label === "string" && record.label.trim().length > 0) out.label = record.label.trim();
      return out;
    };
    const statFields = (info) => includeStatMeta ? {
      mtimeMs: info?.mtimeMs ?? null,
      ctimeMs: info?.ctimeMs ?? null,
      ino: info?.ino ?? null
    } : {};
    const latestResults = await mapWithConcurrency(
      [...latestById.entries()],
      SEARCH_READ_CONCURRENCY,
      async ([id, record]) => ({ id, record, resolved: await this._resolveSpanFile(dir, id, signal) }),
      signal
    );
    for (const { id, record, resolved } of latestResults) {
      seen.add(id);
      const fallbackPath = typeof record?.file === "string" && record.file ? record.file : join6(dir, `${safeSegment(id)}${SPAN_ZSTD_EXT}`);
      if (resolved && !resolved.error) {
        spans.push({
          compactionId: id,
          path: resolved.path,
          bytes: resolved.info.size,
          modified: resolved.info.mtime?.toISOString() ?? record?.at ?? "",
          present: true,
          ...statFields(resolved.info),
          ...indexedMeta(record)
        });
      } else {
        spans.push({
          compactionId: id,
          path: fallbackPath,
          bytes: 0,
          modified: record?.at ?? "",
          present: false,
          ...statFields(null),
          ...indexedMeta(record)
        });
      }
    }
    if (readable) {
      const discovered = /* @__PURE__ */ new Map();
      for (const name2 of names) {
        if (name2 === "index.jsonl") continue;
        if (name2.endsWith(SPAN_ZSTD_EXT)) {
          const id = name2.slice(0, -SPAN_ZSTD_EXT.length);
          if (id) discovered.set(id, { name: name2, compressed: true });
        } else if (name2.endsWith(SPAN_PLAIN_EXT)) {
          const id = name2.slice(0, -SPAN_PLAIN_EXT.length);
          if (id && !discovered.has(id)) discovered.set(id, { name: name2, compressed: false });
        }
      }
      const unindexed = [];
      for (const [id, entry] of discovered.entries()) {
        if (seen.has(id)) continue;
        seen.add(id);
        unindexed.push({ id, path: join6(dir, entry.name) });
      }
      const unindexedStats = await mapWithConcurrency(unindexed, SEARCH_READ_CONCURRENCY, async ({ id, path }) => {
        try {
          const info = await stat2(path);
          return { id, path, ok: true, info };
        } catch (error) {
          assertRecallActive(signal, error);
          return { id, path, ok: false, info: null };
        }
      }, signal);
      for (const { id, path, ok, info } of unindexedStats) {
        if (ok) {
          spans.push({
            compactionId: id,
            path,
            bytes: info.size,
            modified: info.mtime.toISOString(),
            present: true,
            ...statFields(info)
          });
        } else {
          spans.push({
            compactionId: id,
            path,
            bytes: 0,
            modified: "",
            present: false,
            ...statFields(null)
          });
        }
      }
    }
    spans.sort((a, b) => a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0);
    return spans;
  }
  /**
   * 列出某会话归档过的所有压缩段（新的在前）。
   *
   * ⚠️ 只扫目录是不够的。`index.jsonl` 记着"这个会话本该有哪些段"，
   * 而目录只反映"现在还在哪些文件"。两者不一致时（文件被删、被挪走、
   * 目录读不出来），只扫目录会得出"这里本来就只有这些"的结论 ——
   * 于是搜索对一个已经丢失的段说"历史里没有"。这里以索引为准枚举，
   * 用 `present` 标出文件还在不在。
   */
  async listSpans(sessionId, { signal } = {}) {
    return this._collectSpanInventory(sessionId, { includeStatMeta: false, signal });
  }
  async _listSpansForSearch(sessionId, { signal } = {}) {
    return this._collectSpanInventory(sessionId, { includeStatMeta: true, signal });
  }
  /**
   * 读 `index.jsonl` 的全部记录。坏行/读失败明确报错；不能据残缺索引宣称无历史。
   */
  async _readIndex(sessionId, signal) {
    const indexPath = join6(this.dirFor(sessionId), "index.jsonl");
    let raw;
    try {
      raw = await readFile(indexPath, { encoding: "utf8", signal });
    } catch (error) {
      assertRecallActive(signal, error);
      if (error?.code === "ENOENT") return [];
      throw new Error(`archive index unreadable (${error?.code ?? "I/O error"})`);
    }
    const out = [];
    for (const [i, line] of raw.split("\n").entries()) {
      if (signal && i % 256 === 0) await yieldToRecallCancellation(signal);
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (!record || typeof record.compactionId !== "string" || !record.compactionId || !Number.isSafeInteger(record.entries) || record.entries < 0) throw new Error("invalid record");
        out.push(record);
      } catch {
        throw new Error(`archive index is incomplete or corrupt at line ${i + 1}; search cannot prove absence`);
      }
    }
    return out;
  }
  /**
   * 读一个归档段的全部条目。
   *
   * ⚠️ 坏行**不能静默跳过**。以前 `catch {}` 一吞，用户拿到的是"看起来完整"的
   * 部分原文 —— 回查的人无从判断少了什么。现在返回结构化结果：
   *   - `ok: true`  → 头部、条数、校验和三者都对得上
   *   - `ok: false` → 带上 `reason` 与 `damaged` 明细，调用方必须把它告诉用户
   *
   * @param {string} sessionId
   * @param {string} compactionId
   * @returns {Promise<{ok:boolean, entries:any[], reason?:string, expected?:number, actual?:number, damaged?:number[], header?:any}>}
   */
  async readSpan(sessionId, compactionId, options = {}) {
    const dir = this.dirFor(sessionId);
    return this._readSpanFromDir(dir, sessionId, compactionId, options);
  }
  async _readSpanFromDir(dir, expectedSessionId, compactionId, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const seg = safeSegment(compactionId);
    const zstdFile = join6(dir, `${seg}${SPAN_ZSTD_EXT}`);
    const plainFile = join6(dir, `${seg}${SPAN_PLAIN_EXT}`);
    let raw;
    let compressedBuf = null;
    try {
      compressedBuf = await readFile(zstdFile, { signal });
      signal?.throwIfAborted();
    } catch (error) {
      assertRecallActive(signal, error);
      if (error?.code !== "ENOENT") {
        return { ok: false, entries: [], reason: "unreadable" };
      }
    }
    if (compressedBuf !== null) {
      const maxOutputLength = Number.isSafeInteger(options?.maxDecompressedBytes) && options.maxDecompressedBytes > 0 ? options.maxDecompressedBytes : this.maxDecompressedBytes;
      try {
        const plainBuf = await zstdDecompress(compressedBuf, { maxOutputLength });
        signal?.throwIfAborted();
        raw = plainBuf.toString("utf8");
      } catch (error) {
        assertRecallActive(signal, error);
        return { ok: false, entries: [], reason: "damaged" };
      }
    } else {
      try {
        raw = await readFile(plainFile, { encoding: "utf8", signal });
        signal?.throwIfAborted();
      } catch (error) {
        assertRecallActive(signal, error);
        return { ok: false, entries: [], reason: error?.code === "ENOENT" ? "missing" : "unreadable" };
      }
    }
    const lines = raw.split("\n");
    let header;
    let start = 0;
    if (lines.length > 0 && lines[0].trim().length > 0) {
      try {
        const first = JSON.parse(lines[0]);
        if (first && typeof first === "object" && first.kind === "compaction-weave/span") {
          header = first;
          start = 1;
        }
      } catch {
      }
    }
    const includeRawLines = options?.includeRawLines === true;
    const entries = [];
    const rawLines = includeRawLines ? [] : null;
    const damaged = [];
    for (let index = start; index < lines.length; index += 1) {
      if (signal && (index - start) % 64 === 0) await yieldToRecallCancellation(signal);
      const trimmed = lines[index].trim();
      if (trimmed.length === 0) continue;
      try {
        entries.push(JSON.parse(trimmed));
        if (rawLines) rawLines.push(trimmed);
      } catch {
        damaged.push(index + 1);
      }
    }
    if (damaged.length > 0) {
      return { ok: false, entries, damaged, reason: "damaged", header };
    }
    if (header === void 0) {
      return { ok: false, entries, reason: "unverified", header };
    }
    if (header.version !== SPAN_VERSION && header.version !== 2) {
      return { ok: false, entries, reason: "version", expected: SPAN_VERSION, actual: header.version, header };
    }
    const headerSessionId = typeof header.sessionId === "string" && header.sessionId.length > 0 ? header.sessionId : null;
    if (header.compactionId !== compactionId || !headerSessionId) {
      return {
        ok: false,
        entries,
        reason: "identity",
        expected: { sessionId: expectedSessionId, compactionId },
        actual: { sessionId: header.sessionId, compactionId: header.compactionId },
        header
      };
    }
    if (typeof expectedSessionId === "string") {
      if (headerSessionId !== expectedSessionId) {
        return {
          ok: false,
          entries,
          reason: "identity",
          expected: { sessionId: expectedSessionId, compactionId },
          actual: { sessionId: headerSessionId, compactionId: header.compactionId },
          header
        };
      }
    } else {
      const expectedOwnerDirName = `s-${createHash7("sha256").update(headerSessionId).digest("hex")}`;
      if (basename3(dir) !== expectedOwnerDirName) {
        return {
          ok: false,
          entries,
          reason: "identity",
          expected: { ownerDir: expectedOwnerDirName, compactionId },
          actual: { ownerDir: basename3(dir), compactionId: header.compactionId },
          header
        };
      }
    }
    if (header.entries !== entries.length) {
      return { ok: false, entries, reason: "truncated", expected: header.entries, actual: entries.length, header };
    }
    const body = entries.map((entry) => JSON.stringify(entry)).join("\n");
    if (header.bytes !== Buffer.byteLength(body, "utf8")) {
      return { ok: false, entries, reason: "bytes", expected: header.bytes, actual: Buffer.byteLength(body, "utf8"), header };
    }
    if (typeof header.checksum !== "string" || !/^[0-9a-f]{8}$/i.test(header.checksum)) {
      return { ok: false, entries, reason: "checksum", header };
    }
    if (header.checksum !== checksum(body)) {
      return { ok: false, entries, reason: "checksum", header };
    }
    if (header.version === 2 && (header.missingFileAttachments !== void 0 || entries.some((entry) => entry?.snapshot && typeof entry.snapshot === "object" && Object.hasOwn(entry.snapshot, "missingFileAttachmentIds")))) {
      return { ok: false, entries, reason: "attachment", detail: "attachment manifest mismatch", header };
    }
    if (header.version === 3) {
      try {
        const foreignFallback = header.foreignFallback === true;
        const fallbackOpts = foreignFallback ? { allowForeignFallback: true } : void 0;
        const refs = attachmentReferences(entries, fallbackOpts);
        const bodyMissingImageIds = collectVerifiedBodyMissingImageIds(entries, { allowForeignFallback: foreignFallback });
        const bodyMissingFileIds = collectVerifiedBodyMissingFileIds(entries, { allowForeignFallback: foreignFallback });
        if (foreignFallback && (bodyMissingFileIds.size > 0 || header.missingFileAttachments !== void 0)) {
          throw new Error("attachment manifest mismatch");
        }
        const expectedPreserved = [];
        const expectedMissingOffloaded = [];
        const expectedMissingFiles = [];
        const preservedRefs = [];
        for (const item of refs) {
          const record = { type: item.type, attachmentId: item.ref.attachmentId, bytes: item.ref.bytes };
          if (item.type === "image" && bodyMissingImageIds.has(item.ref.attachmentId)) {
            expectedMissingOffloaded.push(record);
          } else if (item.type === "file" && bodyMissingFileIds.has(item.ref.attachmentId)) {
            expectedMissingFiles.push(record);
          } else {
            expectedPreserved.push(record);
            preservedRefs.push(item);
          }
        }
        verifyMissingAttachmentsHeader(header.offloadedMissingAttachments, expectedMissingOffloaded, "image");
        verifyMissingAttachmentsHeader(header.missingFileAttachments, expectedMissingFiles, "file");
        let toVerify = preservedRefs;
        if (foreignFallback) {
          if (!Array.isArray(header.attachments)) throw new Error("attachment manifest mismatch");
          const refByKey = new Map(preservedRefs.map((item) => [`${item.type}:${item.ref.attachmentId}`, item]));
          const seenKeys = /* @__PURE__ */ new Set();
          toVerify = [];
          for (const recorded of header.attachments) {
            if (!isCanonicalAttachmentRecord(recorded)) throw new Error("attachment manifest mismatch");
            const key = `${recorded.type}:${recorded.attachmentId}`;
            if (seenKeys.has(key)) throw new Error("attachment manifest mismatch");
            seenKeys.add(key);
            if (recorded.type === "image" && bodyMissingImageIds.has(recorded.attachmentId) || recorded.type === "file" && bodyMissingFileIds.has(recorded.attachmentId)) {
              throw new Error("attachment manifest mismatch");
            }
            const matched = refByKey.get(key);
            if (!matched || matched.ref.bytes !== recorded.bytes) {
              throw new Error("attachment manifest mismatch");
            }
            toVerify.push(matched);
          }
        } else if (JSON.stringify(expectedPreserved) !== JSON.stringify(header.attachments)) {
          throw new Error("attachment manifest mismatch");
        }
        if (options.verifyAttachments === "stat") {
          for (const { ref } of toVerify) {
            signal?.throwIfAborted();
            await statAttachment(dir, ref);
          }
          signal?.throwIfAborted();
          return {
            ok: true,
            entries,
            header,
            binaryVerified: false,
            ownerDir: dir,
            ownerSessionId: headerSessionId,
            ...rawLines ? { rawLines } : {}
          };
        }
        for (const { ref } of toVerify) await readAttachmentPage(dir, ref, 0, 1, signal);
        signal?.throwIfAborted();
      } catch (error) {
        assertRecallActive(signal, error);
        return { ok: false, entries, reason: "attachment", detail: error.message, header };
      }
    }
    return {
      ok: true,
      entries,
      header,
      binaryVerified: header.version === 3,
      ownerDir: dir,
      ownerSessionId: headerSessionId,
      ...rawLines ? { rawLines } : {}
    };
  }
  _normalizeArchiveScope(scope) {
    const allowedSet = /* @__PURE__ */ new Set();
    const rawIds = Array.isArray(scope?.allowedCompactionIds) ? scope.allowedCompactionIds : scope?.allowedCompactionIds instanceof Set ? [...scope.allowedCompactionIds] : [];
    for (const rawId of rawIds) {
      if (typeof rawId !== "string") continue;
      const trimmed = rawId.trim();
      if (!trimmed) continue;
      try {
        if (safeSegment(trimmed) === trimmed) allowedSet.add(trimmed);
      } catch {
      }
    }
    const parentHints = [];
    const seenHints = /* @__PURE__ */ new Set();
    const rawHints = Array.isArray(scope?.parentSessionHints) ? scope.parentSessionHints : [];
    for (const hint of rawHints) {
      if (typeof hint !== "string" || !hint.trim() || seenHints.has(hint.trim())) continue;
      seenHints.add(hint.trim());
      parentHints.push(hint.trim());
    }
    return { allowedSet, parentHints };
  }
  async _candidateExternalDirs(sessionId, parentHints = [], signal) {
    signal?.throwIfAborted();
    const currentDirName = basename3(this.dirFor(sessionId));
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      assertRecallActive(signal, error);
      return [];
    }
    signal?.throwIfAborted();
    const byName = /* @__PURE__ */ new Map();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!SHA256_HEX_RE.test(entry.name)) continue;
      if (entry.name === currentDirName) continue;
      byName.set(entry.name, join6(this.root, entry.name));
    }
    if (byName.size === 0) return [];
    const ordered = [];
    const picked = /* @__PURE__ */ new Set();
    for (const hint of parentHints) {
      if (hint === sessionId) continue;
      const dirName = `s-${createHash7("sha256").update(hint).digest("hex")}`;
      const candidatePath = byName.get(dirName);
      if (!candidatePath || picked.has(dirName)) continue;
      try {
        signal?.throwIfAborted();
        const info = await lstat(candidatePath);
        signal?.throwIfAborted();
        if (!info.isDirectory()) continue;
      } catch (error) {
        assertRecallActive(signal, error);
        continue;
      }
      picked.add(dirName);
      ordered.push(candidatePath);
    }
    for (const [dirName, candidatePath] of byName.entries()) {
      if (picked.has(dirName)) continue;
      try {
        signal?.throwIfAborted();
        const info = await lstat(candidatePath);
        signal?.throwIfAborted();
        if (!info.isDirectory()) continue;
      } catch (error) {
        assertRecallActive(signal, error);
        continue;
      }
      ordered.push(candidatePath);
    }
    return ordered;
  }
  async _locateAndReadExternalScopedSpan(sessionId, compactionId, scope, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const normalizedScope = options.normalizedScope ?? this._normalizeArchiveScope(scope);
    const { allowedSet, parentHints } = normalizedScope;
    if (!allowedSet.has(compactionId)) return null;
    let partial = null;
    let unverified = false;
    const readCandidate = async (ownerDir, resolved) => {
      if (!resolved || resolved.error) return null;
      const read = await this._readSpanFromDir(ownerDir, null, compactionId, options);
      signal?.throwIfAborted();
      if (read.ok) return { read, resolved, ownerDir };
      if (read.reason === "missing" || read.reason === "identity") return null;
      if (hasMatchingSpanOwner(read, ownerDir, compactionId)) partial ??= { read, resolved, ownerDir };
      else unverified = true;
      return null;
    };
    const cached = this._getCachedScopedOwnerDir(compactionId);
    const cachedOwnerDir = !parentHints.length || cached === this.dirFor(parentHints[0]) ? cached : null;
    if (cachedOwnerDir && basename3(cachedOwnerDir) !== basename3(this.dirFor(sessionId))) {
      const resolved = await this._resolveSpanFile(cachedOwnerDir, compactionId, signal);
      signal?.throwIfAborted();
      const hit = await readCandidate(cachedOwnerDir, resolved);
      if (hit) return hit;
      this._scopedOwnerDirCache.delete(compactionId);
    }
    const candidateDirs = typeof options.getCandidateExternalDirs === "function" ? await options.getCandidateExternalDirs() : Array.isArray(options.candidateExternalDirs) ? options.candidateExternalDirs : await this._candidateExternalDirs(sessionId, parentHints, signal);
    signal?.throwIfAborted();
    const dirs = Array.isArray(candidateDirs) ? candidateDirs : [];
    for (let offset = 0; offset < dirs.length; offset += SEARCH_READ_CONCURRENCY) {
      const slice = dirs.slice(offset, offset + SEARCH_READ_CONCURRENCY).filter((dir) => dir !== cachedOwnerDir);
      const probes = await mapWithConcurrency(slice, SEARCH_READ_CONCURRENCY, async (ownerDir) => ({
        ownerDir,
        resolved: await this._resolveSpanFile(ownerDir, compactionId, signal)
      }), signal);
      for (const { ownerDir, resolved } of probes) {
        const hit = await readCandidate(ownerDir, resolved);
        if (!hit) continue;
        this._setCachedScopedOwnerDir(compactionId, ownerDir);
        return hit;
      }
    }
    if (partial || !unverified) return partial;
    return { unverified: true, read: { ok: false, entries: [], reason: "unverified" } };
  }
  /** Read a span from the active session or, if allowlisted by session pointers, read-only from its verified owner dir. */
  async readSpanScoped(sessionId, compactionId, scope, options = {}) {
    options.signal?.throwIfAborted();
    const local = await this.readSpan(sessionId, compactionId, options);
    options.signal?.throwIfAborted();
    if (local.ok || local.reason !== "missing") return local;
    const ext = await this._locateAndReadExternalScopedSpan(sessionId, compactionId, scope, options);
    options.signal?.throwIfAborted();
    return ext && !ext.unverified ? ext.read : local;
  }
  /** List spans in the active session plus any read-only allowlisted spans cited from parent/forked checkpoints. */
  async listSpansScoped(sessionId, scope, { signal } = {}) {
    signal?.throwIfAborted();
    const localSpans = await this.listSpans(sessionId, { signal });
    signal?.throwIfAborted();
    const normalizedScope = this._normalizeArchiveScope(scope);
    const { allowedSet, parentHints } = normalizedScope;
    const localIds = new Set(localSpans.map((span) => span.compactionId));
    const missingAllowed = [...allowedSet].filter((cid) => !localIds.has(cid));
    if (missingAllowed.length === 0) return localSpans;
    let candidateDirsPromise = null;
    const readParentDirs = () => {
      candidateDirsPromise ??= this._candidateExternalDirs(sessionId, parentHints, signal);
      return candidateDirsPromise;
    };
    const externalResults = await mapWithConcurrency(missingAllowed, SEARCH_READ_CONCURRENCY, async (cid) => {
      const ext = await this._locateAndReadExternalScopedSpan(sessionId, cid, scope, {
        verifyAttachments: "stat",
        signal,
        normalizedScope,
        getCandidateExternalDirs: readParentDirs
      });
      if (!ext || !ext.read?.ok) return null;
      const meta = extractSpanIndexMetadata(ext.read.entries ?? []);
      return {
        compactionId: cid,
        path: ext.resolved.path,
        bytes: ext.resolved.info?.size ?? 0,
        modified: ext.resolved.info?.mtime?.toISOString() ?? "",
        present: true,
        inherited: true,
        ...Number.isSafeInteger(meta.startSeq) ? { startSeq: meta.startSeq } : {},
        ...Number.isSafeInteger(meta.endSeq) ? { endSeq: meta.endSeq } : {},
        ...Array.isArray(meta.files) && meta.files.length > 0 ? { files: meta.files } : {}
      };
    }, signal);
    const merged = [...localSpans, ...externalResults.filter(Boolean)];
    merged.sort((a, b) => a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0);
    return merged;
  }
  /** Locate `seq` across local spans first, then allowlisted external fork-ancestor spans (read-only). */
  async findSpanBySeqScoped(sessionId, seq, scope, { signal, batch } = {}) {
    signal?.throwIfAborted();
    const spans = batch?.inventory ?? await this.listSpans(sessionId, { signal });
    signal?.throwIfAborted();
    if (batch) batch.inventory = spans;
    const local = await this.findSpanBySeq(sessionId, seq, { signal, batch, spans });
    signal?.throwIfAborted();
    if (local.found || !Number.isSafeInteger(seq) || seq < 0) return local;
    const normalizedScope = this._normalizeArchiveScope(scope);
    const { allowedSet, parentHints } = normalizedScope;
    if (!allowedSet.size) return local;
    const localIds = new Set(spans.map((span) => span.compactionId));
    let dirs = batch?.parentDirs;
    const readParentDirs = () => {
      dirs ??= this._candidateExternalDirs(sessionId, parentHints, signal);
      if (batch) batch.parentDirs = dirs;
      return dirs;
    };
    const unreadable = [...local.unreadable];
    for (const compactionId of allowedSet) {
      if (localIds.has(compactionId)) continue;
      signal?.throwIfAborted();
      const read = async () => {
        const ext = await this._locateAndReadExternalScopedSpan(sessionId, compactionId, scope, {
          signal,
          verifyAttachments: "stat",
          normalizedScope,
          getCandidateExternalDirs: readParentDirs
        });
        if (!ext || ext.unverified) return ext?.read;
        return { ...ext.read, ownerDir: ext.ownerDir };
      };
      const result = batch ? await batch.readSpan(compactionId, read) : await read();
      signal?.throwIfAborted();
      if (!result) continue;
      if (!result.ok) unreadable.push({ compactionId, reason: result.reason ?? "unknown" });
      if (result.entries?.some((entry) => entry?.seq === seq)) {
        return { found: true, compactionId, result, unreadable, ownerDir: result.ownerDir, inherited: true };
      }
    }
    return { found: false, unreadable };
  }
  /** Batch-search local spans plus allowlisted external fork-ancestor spans (read-only, without polluting parent caches). */
  async searchBatchScoped(sessionId, queriesInput, scope, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const normalizedScope = this._normalizeArchiveScope(scope);
    const { allowedSet, parentHints } = normalizedScope;
    if (allowedSet.size === 0) return this.searchBatch(sessionId, queriesInput, options);
    const localSpans = await this.listSpans(sessionId, { signal });
    signal?.throwIfAborted();
    const localIds = new Set(localSpans.map((span) => span.compactionId));
    const missingAllowed = [...allowedSet].filter((cid) => !localIds.has(cid));
    if (missingAllowed.length === 0) return this.searchBatch(sessionId, queriesInput, options);
    let candidateDirsPromise = null;
    const readParentDirs = () => {
      candidateDirsPromise ??= this._candidateExternalDirs(sessionId, parentHints, signal);
      return candidateDirsPromise;
    };
    const externalPrepared = [];
    const extUnreadable = [];
    let extScanned = 0;
    const extReads = await mapWithConcurrency(missingAllowed, SEARCH_READ_CONCURRENCY, async (cid) => ({
      cid,
      ext: await this._locateAndReadExternalScopedSpan(sessionId, cid, scope, {
        verifyAttachments: "stat",
        includeRawLines: true,
        signal,
        normalizedScope,
        getCandidateExternalDirs: readParentDirs
      })
    }), signal);
    for (const { cid, ext } of extReads) {
      if (signal) await yieldToRecallCancellation(signal);
      if (!ext) continue;
      extScanned += 1;
      if (ext.read?.ok === true) {
        externalPrepared.push(
          prepareSpanForSearch({
            compactionId: cid,
            entries: Array.isArray(ext.read.entries) ? ext.read.entries : []
          })
        );
      } else {
        extUnreadable.push({ compactionId: cid, reason: ext.read?.reason ?? "unknown" });
      }
    }
    if (externalPrepared.length === 0 && extUnreadable.length === 0) {
      return this.searchBatch(sessionId, queriesInput, options);
    }
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20;
    const searchOrder = options.order === "chronological" ? "chronological" : "relevance";
    const contextChars = Number.isFinite(options.contextChars) && options.contextChars > 0 ? Math.max(120, Math.min(1200, Math.round(options.contextChars))) : void 0;
    const excerptFn = contextChars !== void 0 ? (text, at, len) => excerptAround(text, at, len, contextChars) : excerptAround;
    const stripAddedScore = options.includeScores !== true;
    const localOutcomes = await this.searchBatch(sessionId, queriesInput, {
      ...options,
      includeScores: true
    });
    signal?.throwIfAborted();
    const extIndex = externalPrepared.length > 0 ? new CompactBM25FIndex(externalPrepared) : null;
    const outcomes = [];
    for (const { query, result } of localOutcomes) {
      if (signal) await yieldToRecallCancellation(signal);
      const baseResult = result ?? { hits: [], totalMatches: 0, scanned: 0, unreadable: [] };
      const localHits = Array.isArray(baseResult.hits) ? baseResult.hits : [];
      const extResult = extIndex ? extIndex.search(query, {
        limit,
        order: searchOrder,
        excerptFn,
        ...contextChars !== void 0 ? { contextChars } : {},
        includeScores: true
      }) : { hits: [], totalMatches: 0 };
      const extHits = Array.isArray(extResult?.hits) ? extResult.hits : [];
      const combined = [...localHits, ...extHits];
      if (searchOrder === "chronological") {
        combined.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      } else {
        combined.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.seq ?? 0) - (a.seq ?? 0));
      }
      const sliced = combined.slice(0, limit).map((hit) => {
        if (!stripAddedScore || !hit || typeof hit !== "object" || !("score" in hit)) return hit;
        const { score: _omit, ...rest } = hit;
        return rest;
      });
      const localTotal = Number.isSafeInteger(baseResult.totalMatches) ? baseResult.totalMatches : localHits.length;
      const extTotal = Number.isSafeInteger(extResult?.totalMatches) ? extResult.totalMatches : extHits.length;
      const mergedUnreadable = [...Array.isArray(baseResult.unreadable) ? baseResult.unreadable : []];
      for (const bad of extUnreadable) {
        if (!mergedUnreadable.some((item) => item?.compactionId === bad.compactionId)) {
          mergedUnreadable.push(bad);
        }
      }
      outcomes.push({
        query,
        result: {
          hits: sliced,
          totalMatches: localTotal + extTotal,
          scanned: (baseResult.scanned ?? 0) + extScanned,
          unreadable: mergedUnreadable
        }
      });
    }
    if (signal) await yieldToRecallCancellation(signal);
    return outcomes;
  }
  /**
   * Locate the archived span containing `seq` (using indexed `[startSeq, endSeq]` hints
   * first and falling back to unindexed/legacy spans). Reports unreadable spans on miss.
   *
   * @param {string} sessionId
   * @param {number} seq
   * @returns {Promise<{found:boolean, compactionId?:string, result?:any, unreadable:Array<{compactionId:string, reason:string}>}>}
   */
  async findSpanBySeq(sessionId, seq, { signal, batch, spans: inventory } = {}) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return { found: false, unreadable: [] };
    }
    const spans = inventory ?? batch?.inventory ?? await this.listSpans(sessionId, { signal });
    signal?.throwIfAborted();
    if (batch) batch.inventory = spans;
    const unreadable = [];
    const seen = /* @__PURE__ */ new Set();
    const tryRead = async (span) => {
      if (signal && seen.size % 32 === 0) await yieldToRecallCancellation(signal);
      seen.add(span.compactionId);
      if (span.present === false) {
        unreadable.push({ compactionId: span.compactionId, reason: "missing" });
        return null;
      }
      signal?.throwIfAborted();
      const read = () => this.readSpan(sessionId, span.compactionId, { verifyAttachments: "stat", signal });
      const result = batch ? await batch.readSpan(span.compactionId, read) : await read();
      signal?.throwIfAborted();
      if (!result?.ok) {
        unreadable.push({ compactionId: span.compactionId, reason: result?.reason ?? "unknown" });
      }
      const entries = Array.isArray(result?.entries) ? result.entries : [];
      if (entries.some((entry) => entry?.seq === seq)) {
        return { found: true, compactionId: span.compactionId, result, unreadable };
      }
      return null;
    };
    const indexedMatches = [];
    const legacyOrUnbounded = [];
    const nonMatchingIndexed = [];
    for (const [index, span] of spans.entries()) {
      if (signal && index > 0 && index % 256 === 0) await yieldToRecallCancellation(signal);
      const hasBounds = Number.isSafeInteger(span?.startSeq) && Number.isSafeInteger(span?.endSeq);
      if (hasBounds) {
        if (seq >= span.startSeq && seq <= span.endSeq) indexedMatches.push(span);
        else nonMatchingIndexed.push(span);
      } else {
        legacyOrUnbounded.push(span);
      }
    }
    for (const span of indexedMatches) {
      const hit = await tryRead(span);
      if (hit) return hit;
    }
    for (const span of legacyOrUnbounded) {
      if (seen.has(span.compactionId)) continue;
      const hit = await tryRead(span);
      if (hit) return hit;
    }
    for (const span of nonMatchingIndexed) {
      if (span.present === false) {
        unreadable.push({ compactionId: span.compactionId, reason: "missing" });
      }
    }
    return { found: false, unreadable };
  }
  /**
   * 在一个会话的全部归档里做全文搜索。
   *
   * ⚠️ 返回值不能只是命中数组。"没搜到"有两种完全不同的含义：
   * - 所有归档都**完整**读过了，确实没有 → 用户可以直接相信"历史里没有"；
   * - 有归档读**不完整**（截断/校验和不对/坏行）→ 那一段里可能有，
   *   只是看不见。
   * 早先只在命中时附 `incomplete`，无命中就把读取失败状态丢了，于是
   * `history_search` 会对着一个截断的归档说"No archived span contains …" ——
   * 比不作答更糟，因为用户会据此认为那条约束从来没存在过。
   *
   * @returns {Promise<{hits: any[], scanned: number, unreadable: {compactionId:string, reason:string}[]}>}
   */
  async search(sessionId, query, options = {}) {
    const [outcome] = await this.searchBatch(sessionId, [query], options);
    return outcome?.result ?? { hits: [], totalMatches: 0, scanned: 0, unreadable: [] };
  }
  // Cached and fresh spans share a memory limit. Only return a prepared span while the batch still fits.
  async _collectSearchSpan(batch, { span, cached, read }, incomplete) {
    const { preparedSpans, queryStates, streamOptions, collectStreamResultForState, signal } = batch;
    const { compactionId } = span;
    const entries = read?.entries ?? [];
    if (batch.streaming && !cached) {
      const results = prepareStreamingBatchFromRawSpan({
        compactionId,
        entries,
        rawLines: read.rawLines ?? null,
        queries: batch.queryTexts,
        incomplete,
        ...streamOptions
      });
      queryStates.forEach((state, index) => collectStreamResultForState(state, results[index]));
      return null;
    }
    const prepared = cached?.prepared ?? prepareSpanForSearch({ compactionId, entries, incomplete });
    const bytes = cached?.bytes ?? estimatePreparedSpanBytes(prepared);
    preparedSpans.push(prepared);
    if (!batch.streaming && batch.preparedBytes + bytes <= this.maxSearchCacheSessionBytes) {
      batch.preparedBytes += bytes;
      return prepared;
    }
    if (!batch.streaming) {
      batch.streaming = true;
      this._dropSearchIndex(batch.sessionCache);
    }
    for (const candidate of preparedSpans) {
      for (const state of queryStates) {
        if (signal) await yieldToRecallCancellation(signal);
        collectStreamResultForState(state, prepareStreamingSpanCandidate(candidate, state.query, streamOptions));
      }
    }
    preparedSpans.length = 0;
    return null;
  }
  /**
   * Single-pass batch search across `queries` for a session archive.
   * Each span is read/decompressed/verified at most once across all queries with
   * controlled read concurrency, stopping cache insertion once streaming triggers,
   * and raw-JSONL pre-screening uncached streaming spans before full tokenization.
   *
   * @param {string} sessionId
   * @param {readonly string[]} queries
   * @param {object} [options]
   * @returns {Promise<Array<{ query: string, result: { hits: any[], totalMatches: number, scanned: number, unreadable: {compactionId:string, reason:string}[] } }>>}
   */
  async searchBatch(sessionId, queriesInput, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20;
    const searchOrder = options.order === "chronological" ? "chronological" : "relevance";
    const contextChars = Number.isFinite(options.contextChars) && options.contextChars > 0 ? Math.max(120, Math.min(1200, Math.round(options.contextChars))) : void 0;
    const excerptFn = contextChars !== void 0 ? (text, at, len) => excerptAround(text, at, len, contextChars) : excerptAround;
    const rawQueries = Array.isArray(queriesInput) ? queriesInput : [queriesInput];
    const queryStrings = rawQueries.map((q) => String(q ?? ""));
    const activeEntries = [];
    for (let i = 0; i < queryStrings.length; i += 1) {
      if (queryStrings[i].trim().length > 0) {
        activeEntries.push({ outIdx: i, query: queryStrings[i] });
      }
    }
    if (activeEntries.length === 0) {
      return queryStrings.map((q) => ({
        query: q,
        result: { hits: [], totalMatches: 0, scanned: 0, unreadable: [] }
      }));
    }
    const spans = await this._listSpansForSearch(sessionId, { signal });
    signal?.throwIfAborted();
    const sessionCache = this._touchSearchSessionCache(sessionId);
    const unreadable = [];
    const preparedSpans = [];
    const compactTextChars = Math.max(512, Math.min(2048, Math.floor(this.maxSearchCacheSessionBytes / 8)));
    const maxDocsPerSpan = Math.max(limit * 4, 40);
    const makeEmptyCorpusStats = () => ({
      totalDocs: 0,
      totalUserLen: 0,
      totalAssistantLen: 0,
      totalToolLen: 0,
      totalCausalLen: 0,
      countUserDocs: 0,
      countAssistantDocs: 0,
      countToolDocs: 0,
      countCausalDocs: 0
    });
    const queryStates = activeEntries.map(({ outIdx, query }) => ({
      outIdx,
      query,
      streamCandidateSpans: [],
      streamCandidateBytes: 0,
      droppedStreamingExactMatches: 0,
      droppedStreamingFuzzyMatches: 0,
      corpusStats: makeEmptyCorpusStats()
    }));
    const collectStreamResultForState = (state, { candidateSpan, stats, matchedDocCount, relevance }) => {
      state.corpusStats.totalDocs += stats.totalDocs;
      state.corpusStats.totalUserLen += stats.totalUserLen;
      state.corpusStats.totalAssistantLen += stats.totalAssistantLen;
      state.corpusStats.totalToolLen += stats.totalToolLen;
      state.corpusStats.totalCausalLen += stats.totalCausalLen;
      state.corpusStats.countUserDocs += stats.countUserDocs;
      state.corpusStats.countAssistantDocs += stats.countAssistantDocs;
      state.corpusStats.countToolDocs += stats.countToolDocs;
      state.corpusStats.countCausalDocs += stats.countCausalDocs;
      if (!candidateSpan) return;
      const candBytes = estimatePreparedSpanBytes(candidateSpan);
      const keptCount = candidateSpan.docs.length;
      const spanDropped = Math.max(0, (matchedDocCount ?? keptCount) - keptCount);
      if ((relevance?.bestExact ?? 0) > 0) state.droppedStreamingExactMatches += spanDropped;
      else state.droppedStreamingFuzzyMatches += spanDropped;
      let minSeq = Infinity;
      let maxSeq = -Infinity;
      for (const d of candidateSpan.docs) {
        if (Number.isFinite(d.seq)) {
          if (d.seq < minSeq) minSeq = d.seq;
          if (d.seq > maxSeq) maxSeq = d.seq;
        }
      }
      state.streamCandidateSpans.push({
        span: candidateSpan,
        bytes: candBytes,
        minSeq,
        maxSeq,
        keptCount,
        bestExact: relevance?.bestExact ?? 0,
        bestTermHits: relevance?.bestTermHits ?? 0,
        bestTokenHits: relevance?.bestTokenHits ?? 0
      });
      state.streamCandidateBytes += candBytes;
      while (state.streamCandidateBytes > this.maxSearchCacheSessionBytes && state.streamCandidateSpans.length > 2) {
        let dropIdx = 0;
        for (let idx = 1; idx < state.streamCandidateSpans.length; idx += 1) {
          const cur = state.streamCandidateSpans[idx];
          const weak = state.streamCandidateSpans[dropIdx];
          if (searchOrder === "chronological") {
            const weakHasExact = weak.bestExact > 0 ? 1 : 0;
            const curHasExact = cur.bestExact > 0 ? 1 : 0;
            const cmpChrono = weakHasExact - curHasExact || cur.minSeq - weak.minSeq || cur.maxSeq - weak.maxSeq || weak.bestExact - cur.bestExact || weak.bestTermHits - cur.bestTermHits || weak.bestTokenHits - cur.bestTokenHits;
            if (cmpChrono > 0) dropIdx = idx;
          } else {
            const cmp = cur.bestExact - weak.bestExact || cur.bestTermHits - weak.bestTermHits || cur.bestTokenHits - weak.bestTokenHits || cur.maxSeq - weak.maxSeq;
            if (cmp < 0) dropIdx = idx;
          }
        }
        const [dropped] = state.streamCandidateSpans.splice(dropIdx, 1);
        state.streamCandidateBytes -= dropped.bytes;
        if ((dropped.bestExact ?? 0) > 0) state.droppedStreamingExactMatches += dropped.keptCount ?? 0;
        else state.droppedStreamingFuzzyMatches += dropped.keptCount ?? 0;
      }
    };
    const batch = {
      signal,
      sessionCache,
      queryStates,
      collectStreamResultForState,
      queryTexts: queryStates.map((state) => state.query),
      streamOptions: { maxDocsPerSpan, compactTextChars, order: searchOrder },
      preparedSpans,
      preparedBytes: 0,
      streaming: false
    };
    const activeCompactionIds = /* @__PURE__ */ new Set();
    const sigParts = [];
    let scanned = 0;
    let allCompleteFromCache = true;
    let allSpansCached = true;
    const spanDir = this.dirFor(sessionId);
    for (let offset = 0; offset < spans.length; offset += SEARCH_READ_CONCURRENCY) {
      const slice = spans.slice(offset, offset + SEARCH_READ_CONCURRENCY);
      if (signal) await yieldToRecallCancellation(signal);
      const fetched = await mapWithConcurrency(slice, SEARCH_READ_CONCURRENCY, async (span) => {
        if (span.present === false) return { kind: "missing", span };
        const sig = `${span.compactionId}\0${span.path}\0${span.bytes}\0${span.mtimeMs ?? ""}\0${span.ctimeMs ?? ""}\0${span.ino ?? ""}`;
        const cached = sessionCache.spans.get(span.compactionId);
        if (cached && cached.sig === sig) {
          if (await canReuseSearchSpan(spanDir, cached, signal)) return { kind: "cached", span, sig, cached };
        }
        signal?.throwIfAborted();
        const read = await this.readSpan(sessionId, span.compactionId, {
          signal,
          verifyAttachments: "stat",
          includeRawLines: true
        });
        return { kind: "read", span, sig, read };
      }, signal);
      for (const item of fetched) {
        if (signal) await yieldToRecallCancellation(signal);
        const { span, cached, sig, read } = item;
        const { compactionId } = span;
        scanned += 1;
        if (!cached) allCompleteFromCache = false;
        const complete = Boolean(cached) || read?.ok === true;
        const incomplete = item.kind === "missing" ? "missing" : read?.reason ?? "unknown";
        if (!complete) {
          unreadable.push({ compactionId, reason: incomplete });
          this._deleteCachedSearchSpan(sessionCache, compactionId);
          allSpansCached = false;
          if (!read?.entries?.length) continue;
        }
        activeCompactionIds.add(compactionId);
        if (complete) sigParts.push(sig);
        const prepared = await this._collectSearchSpan(batch, item, complete ? null : incomplete);
        signal?.throwIfAborted();
        if (prepared && !cached && complete) {
          const attachmentRefs = read.header?.version === 3 ? read.header.attachments ?? [] : [];
          const stored = this._setCachedSearchSpan(sessionCache, compactionId, { sig, prepared, attachmentRefs });
          allSpansCached &&= stored;
        }
      }
    }
    if (signal) await yieldToRecallCancellation(signal);
    for (const cachedId of [...sessionCache.spans.keys()]) {
      if (!activeCompactionIds.has(cachedId)) {
        this._deleteCachedSearchSpan(sessionCache, cachedId);
      }
    }
    const outputs = queryStrings.map((q) => ({
      query: q,
      result: { hits: [], totalMatches: 0, scanned, unreadable }
    }));
    const commonOpts = {
      limit,
      order: searchOrder,
      excerptFn,
      ...contextChars !== void 0 ? { contextChars } : {},
      ...options.includeScores === true ? { includeScores: true } : {}
    };
    if (batch.streaming) {
      this._dropSearchIndex(sessionCache);
      for (const state of queryStates) {
        if (signal) await yieldToRecallCancellation(signal);
        if (state.streamCandidateSpans.length === 0) {
          outputs[state.outIdx].result = {
            hits: [],
            totalMatches: state.droppedStreamingExactMatches + state.droppedStreamingFuzzyMatches,
            scanned,
            unreadable
          };
          continue;
        }
        const result = searchPreparedSpans(
          state.streamCandidateSpans.map((entry) => entry.span),
          state.query,
          { ...commonOpts, corpusStats: state.corpusStats }
        );
        const hits = Array.isArray(result?.hits) ? result.hits : [];
        const retainedMatches = Number.isSafeInteger(result?.totalMatches) ? result.totalMatches : hits.length;
        const droppedTotal = searchOrder === "chronological" && state.streamCandidateSpans.some((entry) => entry.bestExact > 0) ? state.droppedStreamingExactMatches : state.droppedStreamingExactMatches + state.droppedStreamingFuzzyMatches;
        outputs[state.outIdx].result = {
          hits,
          totalMatches: retainedMatches + droppedTotal,
          scanned,
          unreadable
        };
      }
      if (signal) await yieldToRecallCancellation(signal);
      return outputs;
    }
    if (preparedSpans.length === 0) {
      if (unreadable.length > 0) {
        this._dropSearchIndex(sessionCache);
      }
      return outputs;
    }
    let index;
    if (unreadable.length === 0) {
      const combinedSig = sigParts.join("\n");
      const canRetainCombinedIndex = allSpansCached && sessionCache.spans.size === activeCompactionIds.size && (sessionCache.totalBytes ?? 0) <= this.maxSearchCacheSessionBytes;
      index = allCompleteFromCache && sessionCache.combinedSig === combinedSig ? sessionCache.index : null;
      if (!index) {
        this._dropSearchIndex(sessionCache);
        index = new CompactBM25FIndex(preparedSpans);
        const indexBytes = index.estimateRetainedBytes();
        if (canRetainCombinedIndex && sessionCache.totalBytes + indexBytes <= this.maxSearchCacheSessionBytes) {
          sessionCache.combinedSig = combinedSig;
          sessionCache.index = index;
          sessionCache.indexBytes = indexBytes;
          sessionCache.totalBytes += indexBytes;
        }
      } else if (!canRetainCombinedIndex) {
        this._dropSearchIndex(sessionCache);
      }
    } else {
      this._dropSearchIndex(sessionCache);
      index = new CompactBM25FIndex(preparedSpans);
    }
    for (const state of queryStates) {
      if (signal) await yieldToRecallCancellation(signal);
      const result = index.search(state.query, commonOpts);
      const hits = Array.isArray(result?.hits) ? result.hits : [];
      const totalMatches = Number.isSafeInteger(result?.totalMatches) ? result.totalMatches : hits.length;
      outputs[state.outIdx].result = { hits, totalMatches, scanned, unreadable };
    }
    if (signal) await yieldToRecallCancellation(signal);
    return outputs;
  }
  /**
   * Read-only archive storage inventory & conservative orphan classification.
   * Never modifies disk state and never guesses host paths.
   */
  async getStorageStats({
    backupRoot = null,
    stateRoot = null,
    journal = null,
    sessions = null,
    backend = null,
    sessionPersistence = null,
    sessionQuery = null,
    probeSessionExists = null,
    activeSessionIds = null,
    signal = null
  } = {}) {
    const resolvedStateRoot = stateRoot ? resolve4(stateRoot) : join6(dirname3(this.root), "state");
    const resolvedBackupRoot = backupRoot ? resolve4(backupRoot) : null;
    const hostEnum = await collectHostSessionLineage({
      sessions,
      backend,
      sessionPersistence,
      sessionQuery,
      activeSessionIds,
      signal
    });
    const orphanProbeAvailable = !hostEnum.enumerationFailed && Boolean(
      typeof probeSessionExists === "function" || typeof sessionPersistence?.stat === "function" || typeof backend?.findLog === "function" || typeof sessionPersistence?.list === "function" || typeof backend?.list === "function" || typeof sessionQuery?.listSessions === "function"
    );
    const backupBytes = resolvedBackupRoot ? await sumDirectoryBytes(resolvedBackupRoot, signal) : 0;
    let dirEntries = [];
    try {
      dirEntries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        return {
          totalBytes: 0,
          backupBytes,
          sessionCount: 0,
          spanCount: 0,
          legacyPlainSpanCount: 0,
          legacyPlainSpanBytes: 0,
          orphanProbeAvailable,
          orphanSessionCount: 0,
          orphanBytes: 0,
          ambiguousSessionCount: 0,
          sessions: [],
          orphanPreview: []
        };
      }
      throw error;
    }
    let totalBytes = 0;
    let spanCount = 0;
    let legacyPlainSpanCount = 0;
    let legacyPlainSpanBytes = 0;
    let orphanSessionCount = 0;
    let orphanBytes = 0;
    let ambiguousSessionCount = 0;
    const sessionSummaries = [];
    const orphanPreview = [];
    const parentOf = new Map(hostEnum.parentOf);
    const protectedSeeds = new Set(hostEnum.aliveIds);
    for (const entry of dirEntries) {
      signal?.throwIfAborted?.();
      const entryPath = join6(this.root, entry.name);
      if (entry.isSymbolicLink?.()) continue;
      if (entry.isFile()) {
        try {
          totalBytes += (await stat2(entryPath)).size;
        } catch {
        }
        continue;
      }
      if (!entry.isDirectory()) continue;
      const disk = await scanSessionArchiveDir(entryPath, signal);
      totalBytes += disk.bytes;
      spanCount += disk.spanFiles.length;
      legacyPlainSpanCount += disk.plainCount;
      legacyPlainSpanBytes += disk.plainBytes;
      const resolved = await resolveSessionIdForArchiveDir({
        dirPath: entryPath,
        dirName: entry.name,
        spanFiles: disk.spanFiles,
        stateRoot: resolvedStateRoot
      });
      let status = "retained";
      let lastProbeParent = null;
      if (!resolved.sessionId || resolved.ambiguous) {
        status = "ambiguous";
        ambiguousSessionCount += 1;
      } else {
        const sid = resolved.sessionId;
        if (resolved.parentSession && !parentOf.has(sid)) {
          parentOf.set(sid, resolved.parentSession);
        }
        const hasPendingJournal = await checkPendingJournalForSession(sid, journal, dirname3(this.root));
        if (hasPendingJournal) {
          status = "active";
          protectedSeeds.add(sid);
        } else if (hostEnum.enumerationFailed) {
          status = "probe_unavailable";
        } else if (hostEnum.aliveIds.has(sid)) {
          status = "active";
          protectedSeeds.add(sid);
        } else {
          const probe = await probeHostSession({
            sessionId: sid,
            probeSessionExists,
            sessions,
            backend,
            sessionPersistence,
            activeSessionIds,
            listedMissing: hostEnum.authoritativePersistenceList,
            onParent: (parentSid) => {
              lastProbeParent = parentSid;
              if (parentSid && !parentOf.has(sid)) parentOf.set(sid, parentSid);
            },
            signal
          });
          if (probe === "active" || probe === "exists") {
            status = "active";
            protectedSeeds.add(sid);
          } else if (probe === "missing") {
            status = "orphan";
          } else {
            status = probe === "unavailable" ? "probe_unavailable" : "ambiguous";
            if (status === "ambiguous") ambiguousSessionCount += 1;
            protectedSeeds.add(sid);
          }
        }
      }
      const summary = {
        dirName: entry.name,
        sessionId: resolved.sessionId,
        bytes: disk.bytes,
        spanCount: disk.spanFiles.length,
        legacyPlainSpanCount: disk.plainCount,
        legacyPlainSpanBytes: disk.plainBytes,
        lastModified: disk.mtimeMs > 0 ? new Date(disk.mtimeMs).toISOString() : null,
        status,
        ...lastProbeParent ? { parentSession: lastProbeParent } : {}
      };
      Object.defineProperty(summary, "spanCompactionIds", {
        value: resolved.spanCompactionIds ?? [],
        enumerable: false
      });
      sessionSummaries.push(summary);
    }
    const protectedAncestors = collectProtectedAncestorIds(protectedSeeds, parentOf);
    for (const summary of sessionSummaries) {
      if (summary.status === "orphan" && (summary.sessionId && protectedAncestors.has(summary.sessionId) || summary.spanCompactionIds?.some((cid) => hostEnum.referencedCompactionIds.has(cid)))) {
        summary.status = "active";
      }
      if (summary.status === "orphan") {
        orphanSessionCount += 1;
        orphanBytes += summary.bytes;
        orphanPreview.push({
          dirName: summary.dirName,
          sessionId: summary.sessionId,
          bytes: summary.bytes,
          spanCount: summary.spanCount,
          lastModified: summary.lastModified
        });
      }
    }
    const statsResult = {
      totalBytes,
      backupBytes,
      sessionCount: sessionSummaries.length,
      spanCount,
      legacyPlainSpanCount,
      legacyPlainSpanBytes,
      orphanProbeAvailable,
      orphanSessionCount,
      orphanBytes,
      ambiguousSessionCount,
      sessions: sessionSummaries,
      orphanPreview
    };
    Object.defineProperty(statsResult, "_collectedParentOf", { value: parentOf, enumerable: false });
    return statsResult;
  }
  /**
   * Losslessly convert verified legacy plaintext `.jsonl` spans to `.jsonl.zstd`,
   * verify exact roundtrip decompression + checksum + readSpan BEFORE touching
   * index or removing the plaintext `.jsonl`. Never deletes unverified/corrupt files.
   */
  async compressLegacySpans({ signal = null } = {}) {
    let dirEntries = [];
    try {
      dirEntries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { compressedCount: 0, skippedCount: 0, failedCount: 0, bytesBefore: 0, bytesAfter: 0, bytesSaved: 0 };
      }
      throw error;
    }
    let compressedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let bytesBefore = 0;
    let bytesAfter = 0;
    for (const entry of dirEntries) {
      signal?.throwIfAborted?.();
      if (!entry.isDirectory() || entry.isSymbolicLink?.()) continue;
      const entryPath = join6(this.root, entry.name);
      let fileNames = [];
      try {
        fileNames = await readdir(entryPath);
      } catch {
        continue;
      }
      const plainNames = fileNames.filter((n) => n !== "index.jsonl" && n.endsWith(SPAN_PLAIN_EXT));
      if (plainNames.length === 0) continue;
      const resolved = await resolveSessionIdForArchiveDir({
        dirPath: entryPath,
        dirName: entry.name,
        spanFiles: plainNames.map((name2) => ({ name: name2, path: join6(entryPath, name2), compressed: false })),
        stateRoot: join6(dirname3(this.root), "state")
      });
      if (!resolved.sessionId || resolved.ambiguous) {
        skippedCount += plainNames.length;
        continue;
      }
      const sid = resolved.sessionId;
      let targetDir;
      try {
        targetDir = this.dirFor(sid);
      } catch {
        skippedCount += plainNames.length;
        continue;
      }
      for (const plainName of plainNames) {
        signal?.throwIfAborted?.();
        const plainPath = join6(targetDir, plainName);
        const compactionIdFromName = plainName.slice(0, -SPAN_PLAIN_EXT.length);
        let zstdCreated = false;
        const zstdPath = join6(targetDir, `${safeSegment(compactionIdFromName)}${SPAN_ZSTD_EXT}`);
        try {
          const rawPlainBuf = await readFile(plainPath);
          const rawText = rawPlainBuf.toString("utf8");
          const firstLine = rawText.split("\n", 1)[0]?.trim() ?? "";
          const header = firstLine ? JSON.parse(firstLine) : null;
          if (!header || header.kind !== "compaction-weave/span" || header.sessionId !== sid || typeof header.compactionId !== "string" || safeSegment(header.compactionId) !== compactionIdFromName) {
            skippedCount += 1;
            continue;
          }
          let preCheckZstdExisted = true;
          try {
            await stat2(zstdPath);
          } catch {
            preCheckZstdExisted = false;
          }
          if (!preCheckZstdExisted) {
            const plainRead = await this.readSpan(sid, header.compactionId, { verifyAttachments: "stat" });
            if (!plainRead.ok) {
              skippedCount += 1;
              continue;
            }
            const compressed = await zstdCompress(rawPlainBuf, ZSTD_OPTIONS);
            await atomicArchiveWrite(zstdPath, compressed);
            zstdCreated = true;
          }
          const zstdDiskBuf = await readFile(zstdPath);
          const decompressed = await zstdDecompress(zstdDiskBuf, { maxOutputLength: this.maxDecompressedBytes });
          if (Buffer.compare(decompressed, rawPlainBuf) !== 0) {
            throw new Error("zstd roundtrip buffer mismatch");
          }
          const readCheck = await this.readSpan(sid, header.compactionId, { verifyAttachments: "stat" });
          if (!readCheck.ok) {
            throw new Error(`compressed readSpan failed: ${readCheck.reason ?? "unknown"}`);
          }
          await this._touchIndex(
            sid,
            header.compactionId,
            zstdPath,
            header.entries,
            extractSpanIndexMetadata(readCheck.entries)
          );
          await rm2(plainPath);
          this._invalidateSearchCache(sid);
          compressedCount += 1;
          bytesBefore += rawPlainBuf.length;
          bytesAfter += zstdDiskBuf.length;
        } catch (error) {
          if (signal?.aborted) throw error;
          if (zstdCreated) {
            await rm2(zstdPath, { force: true }).catch(() => {
            });
          }
          failedCount += 1;
        }
      }
    }
    return {
      compressedCount,
      skippedCount,
      failedCount,
      bytesBefore,
      bytesAfter,
      bytesSaved: Math.max(0, bytesBefore - bytesAfter)
    };
  }
  /**
   * Explicitly delete ONLY verified orphan whole session directories after `confirmDelete: true`.
   * Fail-closed when host probe is unavailable or ownership/liveness is uncertain.
   */
  async cleanupOrphanArchives({
    confirmDelete = false,
    backupRoot = null,
    stateRoot = null,
    journal = null,
    sessions = null,
    backend = null,
    sessionPersistence = null,
    sessionQuery = null,
    probeSessionExists = null,
    activeSessionIds = null,
    signal = null
  } = {}) {
    if (confirmDelete !== true) {
      throw Object.assign(new Error("Orphan archive cleanup requires explicit confirmDelete: true confirmation."), {
        code: "CONFIRMATION_REQUIRED"
      });
    }
    const stats = await this.getStorageStats({
      backupRoot,
      stateRoot,
      journal,
      sessions,
      backend,
      sessionPersistence,
      sessionQuery,
      probeSessionExists,
      activeSessionIds,
      signal
    });
    if (!stats.orphanProbeAvailable) {
      return {
        supported: false,
        deletedSessions: 0,
        freedBytes: 0,
        skippedCount: stats.sessionCount,
        reason: "ORPHAN_PROBE_UNAVAILABLE"
      };
    }
    let deletedSessions = 0;
    let freedBytes = 0;
    let skippedCount = 0;
    const rootResolved = resolve4(this.root);
    for (const item of stats.sessions) {
      signal?.throwIfAborted?.();
      if (item.status !== "orphan" || !item.sessionId || !item.dirName) {
        skippedCount += 1;
        continue;
      }
      const targetDir = resolve4(rootResolved, item.dirName);
      if (dirname3(targetDir) !== rootResolved) {
        skippedCount += 1;
        continue;
      }
      const recheck = await collectHostSessionLineage({
        sessions,
        backend,
        sessionPersistence,
        sessionQuery,
        activeSessionIds,
        signal
      });
      if (recheck.enumerationFailed) {
        skippedCount += 1;
        continue;
      }
      const mergedParentOf = new Map(stats._collectedParentOf ?? []);
      for (const [childSid, parentSid] of recheck.parentOf) mergedParentOf.set(childSid, parentSid);
      const recheckProtected = collectProtectedAncestorIds(recheck.aliveIds, mergedParentOf);
      if (recheck.aliveIds.has(item.sessionId) || recheckProtected.has(item.sessionId) || sessions?.get?.(item.sessionId) || item.spanCompactionIds?.some((cid) => recheck.referencedCompactionIds.has(cid))) {
        skippedCount += 1;
        continue;
      }
      if (await checkPendingJournalForSession(item.sessionId, journal, dirname3(rootResolved))) {
        skippedCount += 1;
        continue;
      }
      const recheckProbe = await probeHostSession({
        sessionId: item.sessionId,
        probeSessionExists,
        sessions,
        backend,
        sessionPersistence,
        activeSessionIds,
        listedMissing: recheck.authoritativePersistenceList,
        signal
      });
      if (recheckProbe !== "missing") {
        skippedCount += 1;
        continue;
      }
      await rm2(targetDir, { recursive: true, force: true });
      this._invalidateSearchCache(item.sessionId);
      deletedSessions += 1;
      freedBytes += item.bytes;
    }
    return {
      supported: true,
      deletedSessions,
      freedBytes,
      skippedCount
    };
  }
};
function sha256Hex2(value) {
  return createHash7("sha256").update(value).digest("hex");
}
async function sumDirectoryBytes(rootDir, signal = null, depth = 0) {
  if (depth > 8) return 0;
  let total = 0;
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    signal?.throwIfAborted?.();
    if (entry.isSymbolicLink?.()) continue;
    const p = join6(rootDir, entry.name);
    if (entry.isFile()) {
      try {
        total += (await stat2(p)).size;
      } catch {
      }
    } else if (entry.isDirectory()) {
      total += await sumDirectoryBytes(p, signal, depth + 1);
    }
  }
  return total;
}
async function scanSessionArchiveDir(dirPath, signal = null, depth = 0) {
  let bytes = 0;
  let mtimeMs = 0;
  let plainCount = 0;
  let plainBytes = 0;
  const spanFiles = [];
  if (depth > 4) return { bytes, mtimeMs, plainCount, plainBytes, spanFiles };
  let entries = [];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return { bytes, mtimeMs, plainCount, plainBytes, spanFiles };
  }
  for (const entry of entries) {
    signal?.throwIfAborted?.();
    if (entry.isSymbolicLink?.()) continue;
    const p = join6(dirPath, entry.name);
    if (entry.isDirectory()) {
      const sub = await scanSessionArchiveDir(p, signal, depth + 1);
      bytes += sub.bytes;
      if (sub.mtimeMs > mtimeMs) mtimeMs = sub.mtimeMs;
      continue;
    }
    if (!entry.isFile()) continue;
    let info;
    try {
      info = await stat2(p);
    } catch {
      continue;
    }
    bytes += info.size;
    if (info.mtimeMs > mtimeMs) mtimeMs = info.mtimeMs;
    if (depth === 0 && entry.name !== "index.jsonl") {
      if (entry.name.endsWith(SPAN_ZSTD_EXT)) {
        spanFiles.push({ name: entry.name, path: p, size: info.size, compressed: true });
      } else if (entry.name.endsWith(SPAN_PLAIN_EXT)) {
        plainCount += 1;
        plainBytes += info.size;
        spanFiles.push({ name: entry.name, path: p, size: info.size, compressed: false });
      }
    }
  }
  return { bytes, mtimeMs, plainCount, plainBytes, spanFiles };
}
async function readSpanHeaderOnly(filePath, compressed, maxDecompressedBytes = MAX_SPAN_UNCOMPRESSED_BYTES) {
  try {
    let text;
    if (compressed) {
      const buf = await readFile(filePath);
      text = (await zstdDecompress(buf, { maxOutputLength: maxDecompressedBytes })).toString("utf8");
    } else {
      const handle = await open3(filePath, "r");
      try {
        const buf = Buffer.alloc(65536);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        text = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }
    }
    const line = text.split("\n", 1)[0]?.trim() ?? "";
    if (!line) return null;
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === "object" && parsed.kind === "compaction-weave/span") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}
async function resolveSessionIdForArchiveDir({ dirPath, dirName, spanFiles, stateRoot }) {
  const hashMatch = SHA256_HEX_RE.exec(dirName);
  const expectedHex = hashMatch ? hashMatch[1] : null;
  const ids = /* @__PURE__ */ new Set();
  const spanCompactionIds = [];
  let parentSession = null;
  const recordParentCandidate = (obj) => {
    if (parentSession || !obj || typeof obj !== "object") return;
    const cand = obj.parentSession ?? obj.parentSessionId;
    if (typeof cand === "string" && cand.trim().length > 0) parentSession = cand.trim();
  };
  const ordered = [...spanFiles].sort((a, b) => a.compressed === b.compressed ? 0 : a.compressed ? -1 : 1);
  for (const sf of ordered) {
    const header = await readSpanHeaderOnly(sf.path, sf.compressed);
    if (!header || typeof header.sessionId !== "string" || !header.sessionId) continue;
    if (expectedHex && sha256Hex2(header.sessionId) !== expectedHex) {
      return { sessionId: null, ambiguous: true, parentSession: null, spanCompactionIds: [] };
    }
    ids.add(header.sessionId);
    if (typeof header.compactionId === "string" && header.compactionId.length > 0) {
      spanCompactionIds.push(header.compactionId);
    }
    recordParentCandidate(header);
    if (ids.size > 1) return { sessionId: null, ambiguous: true, parentSession: null, spanCompactionIds: [] };
  }
  let stateParent = null;
  let stateSessionId = null;
  if (expectedHex && stateRoot) {
    try {
      const raw = await readFile(join6(stateRoot, `${expectedHex}.json`), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed?.kind === "compaction-weave/state" && typeof parsed.sessionId === "string" && parsed.sessionId.length > 0 && sha256Hex2(parsed.sessionId) === expectedHex) {
        stateSessionId = parsed.sessionId;
        const cand = parsed.data?.parentSession ?? parsed.data?.parentSessionId ?? parsed.parentSession ?? parsed.parentSessionId;
        if (typeof cand === "string" && cand.trim().length > 0) stateParent = cand.trim();
      }
    } catch {
    }
  }
  if (ids.size === 1) {
    return { sessionId: [...ids][0], ambiguous: false, parentSession: parentSession ?? stateParent, spanCompactionIds };
  }
  if (stateSessionId) {
    return { sessionId: stateSessionId, ambiguous: false, parentSession: stateParent, spanCompactionIds };
  }
  return { sessionId: null, ambiguous: true, parentSession: null, spanCompactionIds: [] };
}
async function checkPendingJournalForSession(sessionId, journal, storageRoot) {
  if (journal && typeof journal.pending === "function") {
    try {
      const pending = await journal.pending(sessionId);
      if (Array.isArray(pending) && pending.length > 0) return true;
    } catch {
      return true;
    }
  }
  const jFile = typeof journal?.file === "function" ? journal.file(sessionId) : join6(storageRoot, "journal", `${sha256Hex2(sessionId)}.json`);
  try {
    await stat2(jFile);
    return true;
  } catch (error) {
    return error?.code !== "ENOENT";
  }
}
var MAX_LINEAGE_ANCESTOR_DEPTH = 64;
function extractParentSessionId(obj, sessionId = null) {
  if (!obj || typeof obj !== "object") return null;
  const candidates = [
    obj.parentSession,
    obj.parentSessionId,
    obj.header?.parentSession,
    obj.header?.parentSessionId
  ];
  for (const raw of candidates) {
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && trimmed !== sessionId) return trimmed;
    }
  }
  return null;
}
function collectProtectedAncestorIds(seeds, parentOf) {
  const protectedIds = /* @__PURE__ */ new Set();
  for (const seed of seeds) {
    if (typeof seed !== "string" || !seed) continue;
    let cur = seed;
    const visited = /* @__PURE__ */ new Set([cur]);
    for (let depth = 0; depth < MAX_LINEAGE_ANCESTOR_DEPTH; depth += 1) {
      const parent = parentOf.get(cur);
      if (!parent || visited.has(parent)) break;
      visited.add(parent);
      protectedIds.add(parent);
      cur = parent;
    }
  }
  return protectedIds;
}
function collectLiveSessionCompactionRefs(sourceObj, out) {
  if (!sourceObj || typeof sourceObj !== "object" || typeof sourceObj.eventAt !== "function") return;
  const addRef = (cid) => {
    if (typeof cid === "string" && cid.trim().length > 0) out.add(cid.trim());
  };
  const addRefList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) addRef(item);
  };
  const seqs = Array.isArray(sourceObj.surface?.nodes) ? sourceObj.surface.nodes : [];
  for (const seq of seqs) {
    try {
      const ev = sourceObj.eventAt(seq);
      const src = ev?.data?.source ?? ev?.data?.message?.source;
      if (src && typeof src === "object") {
        addRef(src.compactionId);
        addRef(src.archive?.compactionId);
        addRefList(src.archive?.childIds);
        addRefList(src.childIds);
        addRefList(src.childArchiveIds);
        addRefList(src.continuation?.parents);
      }
    } catch {
    }
  }
}
async function collectHostSessionLineage({
  sessions,
  backend,
  sessionPersistence,
  sessionQuery,
  activeSessionIds,
  signal
}) {
  const aliveIds = /* @__PURE__ */ new Set();
  const parentOf = /* @__PURE__ */ new Map();
  const referencedCompactionIds = /* @__PURE__ */ new Set();
  let enumerationFailed = false;
  let authoritativePersistenceList = false;
  const recordSession = (sid, sourceObj) => {
    if (typeof sid !== "string" || !sid) return;
    aliveIds.add(sid);
    collectLiveSessionCompactionRefs(sourceObj, referencedCompactionIds);
    let parent = extractParentSessionId(sourceObj, sid);
    if (!parent && typeof sourceObj?.eventAt === "function") {
      const count = typeof sourceObj.seq === "number" ? Math.min(sourceObj.seq, 8) : 8;
      for (let i = 0; i < count; i += 1) {
        try {
          const ev = sourceObj.eventAt(i);
          if (ev?.type === "session/header") {
            parent = extractParentSessionId(ev.data, sid);
            if (parent) break;
          }
        } catch {
          break;
        }
      }
    }
    if (parent && !parentOf.has(sid)) parentOf.set(sid, parent);
  };
  if (activeSessionIds) {
    for (const sid of activeSessionIds) {
      if (typeof sid !== "string" || !sid) continue;
      let liveObj = null;
      try {
        liveObj = typeof sessions?.get === "function" ? sessions.get(sid) : null;
      } catch {
      }
      recordSession(sid, liveObj);
    }
  }
  if (typeof sessions?.list === "function") {
    try {
      const listed = await sessions.list();
      if (!Array.isArray(listed)) {
        enumerationFailed = true;
      } else {
        for (const s of listed) {
          recordSession(s?.id ?? s?.header?.id, s);
        }
      }
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.code === "ABORTED") throw error;
      enumerationFailed = true;
    }
  } else if (sessions && typeof sessions.values === "function") {
    try {
      for (const s of sessions.values()) {
        recordSession(s?.id ?? s?.header?.id, s);
      }
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.code === "ABORTED") throw error;
      enumerationFailed = true;
    }
  }
  const persistenceListProviders = [];
  if (typeof sessionPersistence?.list === "function") persistenceListProviders.push(sessionPersistence);
  if (backend && backend !== sessionPersistence && typeof backend?.list === "function") persistenceListProviders.push(backend);
  for (const provider of persistenceListProviders) {
    try {
      const snapshots = await provider.list(signal ? { signal } : void 0);
      if (!Array.isArray(snapshots)) {
        enumerationFailed = true;
        continue;
      }
      authoritativePersistenceList = true;
      for (const snap of snapshots) {
        const hdr = snap?.header ?? snap;
        recordSession(hdr?.id ?? snap?.id ?? snap?.sessionId, hdr);
      }
    } catch (error) {
      assertRecallActive(signal, error);
      enumerationFailed = true;
    }
  }
  if (typeof sessionQuery?.listSessions === "function") {
    try {
      const res = await sessionQuery.listSessions(signal);
      let rows = null;
      if (Array.isArray(res)) {
        rows = res;
      } else if (res && typeof res === "object" && Array.isArray(res.sessions) && !res.nextCursor && !res.hasMore) {
        rows = res.sessions;
      } else {
        enumerationFailed = true;
      }
      if (rows) {
        for (const row of rows) {
          const hdr = row?.header ?? row;
          recordSession(hdr?.id ?? row?.id ?? row?.sessionId, hdr);
        }
      }
    } catch (error) {
      assertRecallActive(signal, error);
      enumerationFailed = true;
    }
  }
  return { aliveIds, parentOf, referencedCompactionIds, enumerationFailed, authoritativePersistenceList };
}
async function probeHostSession({
  sessionId,
  probeSessionExists,
  sessions,
  backend,
  sessionPersistence,
  activeSessionIds,
  listedMissing = false,
  onParent = null,
  signal
}) {
  const liveSession = sessions?.get?.(sessionId);
  if (activeSessionIds?.has?.(sessionId) || liveSession) {
    const parent = extractParentSessionId(liveSession, sessionId);
    if (parent) onParent?.(parent);
    return "active";
  }
  if (typeof probeSessionExists === "function") {
    try {
      const res = await probeSessionExists(sessionId, { signal });
      if (res === true) return "exists";
      if (res === false) return "missing";
      return "unknown";
    } catch {
      return "unknown";
    }
  }
  const hasStat = typeof sessionPersistence?.stat === "function";
  const hasFindLog = typeof backend?.findLog === "function";
  if (!hasStat && !hasFindLog && !listedMissing) return "unavailable";
  if (hasStat) {
    try {
      const st = await sessionPersistence.stat(sessionId, signal ? { signal } : void 0);
      if (st) {
        const parent = extractParentSessionId(st, sessionId);
        if (parent) onParent?.(parent);
        return "exists";
      }
    } catch (error) {
      if (error?.code !== "ENOENT") return "unknown";
    }
  }
  if (hasFindLog) {
    try {
      const found = await backend.findLog(sessionId, signal);
      if (found && (found.sourcePath || found.currentPath)) return "exists";
    } catch (error) {
      if (error?.code !== "ENOENT") return "unknown";
    }
  }
  return "missing";
}
function excerptAround(text, at, length, contextChars = 240) {
  const pad = Number.isFinite(contextChars) && contextChars > 0 ? Math.max(60, Math.min(600, Math.floor(contextChars / 2))) : 120;
  const from = Math.max(0, at - pad);
  const to = Math.min(text.length, at + length + pad);
  const prefix = from > 0 ? "\u2026" : "";
  const suffix = to < text.length ? "\u2026" : "";
  return prefix + text.slice(from, to).replace(/\s+/g, " ") + suffix;
}
function checksum(text) {
  let hash2 = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash2 ^= text.charCodeAt(index) & 255;
    hash2 = Math.imul(hash2, 16777619) >>> 0;
    hash2 ^= text.charCodeAt(index) >>> 8 & 255;
    hash2 = Math.imul(hash2, 16777619) >>> 0;
  }
  return hash2.toString(16).padStart(8, "0");
}
var isNonNegSafeInt2 = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
function isCanonicalAttachmentRecord(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  return Object.keys(item).length === 3 && (item.type === "image" || item.type === "file") && typeof item.attachmentId === "string" && item.attachmentId.length > 0 && isNonNegSafeInt2(item.bytes);
}
function collectVerifiedBodyMissingAttachmentIds(entries, { field, validAssetIds = null, collectEntryIds }) {
  const bodyMissingIds = /* @__PURE__ */ new Set();
  const entryMeta = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const entryAssetIds = collectEntryIds(entry);
    const declaredRaw = entry?.snapshot?.[field];
    let declaredSet = null;
    if (declaredRaw !== void 0) {
      if (!Array.isArray(declaredRaw) || declaredRaw.length === 0) {
        throw new Error("attachment manifest mismatch");
      }
      declaredSet = /* @__PURE__ */ new Set();
      for (let i = 0; i < declaredRaw.length; i += 1) {
        const id = declaredRaw[i];
        if (typeof id !== "string" || id.length === 0) throw new Error("attachment manifest mismatch");
        if (i > 0 && declaredRaw[i - 1] >= id) throw new Error("attachment manifest mismatch");
        if (validAssetIds && !validAssetIds.has(id) || !entryAssetIds.has(id)) {
          throw new Error("attachment manifest mismatch");
        }
        declaredSet.add(id);
        bodyMissingIds.add(id);
      }
    }
    entryMeta.push({ entryAssetIds, declaredSet });
  }
  for (const { entryAssetIds, declaredSet } of entryMeta) {
    for (const id of entryAssetIds) {
      if (bodyMissingIds.has(id) && !declaredSet?.has(id)) {
        throw new Error("attachment manifest mismatch");
      }
    }
  }
  return bodyMissingIds;
}
function collectVerifiedBodyMissingImageIds(entries, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const fallbackOpts = allowForeignFallback ? { allowForeignFallback: true } : void 0;
  return collectVerifiedBodyMissingAttachmentIds(entries, {
    field: "offloadedMissingImageIds",
    validAssetIds: collectOffloadedOnlyImageIds(entries, fallbackOpts),
    collectEntryIds: (entry) => collectEntryImageIds(entry, fallbackOpts)
  });
}
function collectVerifiedBodyMissingFileIds(entries, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const fallbackOpts = allowForeignFallback ? { allowForeignFallback: true } : void 0;
  return collectVerifiedBodyMissingAttachmentIds(entries, {
    field: "missingFileAttachmentIds",
    collectEntryIds: (entry) => collectEntryFileIds(entry, fallbackOpts)
  });
}
function verifyMissingAttachmentsHeader(missingRecorded, expectedMissing, expectedType = "image") {
  if (expectedMissing.length === 0) {
    if (missingRecorded !== void 0) throw new Error("attachment manifest mismatch");
    return;
  }
  if (!Array.isArray(missingRecorded) || missingRecorded.length === 0) {
    throw new Error("attachment manifest mismatch");
  }
  const seenIds = /* @__PURE__ */ new Set();
  for (const item of missingRecorded) {
    if (!isCanonicalAttachmentRecord(item) || item.type !== expectedType || seenIds.has(item.attachmentId)) {
      throw new Error("attachment manifest mismatch");
    }
    seenIds.add(item.attachmentId);
  }
  if (JSON.stringify(expectedMissing) !== JSON.stringify(missingRecorded)) {
    throw new Error("attachment manifest mismatch");
  }
}
function messageToText(message) {
  if (!message || typeof message !== "object") return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "tool-call") {
      parts.push(`[tool-call ${block.name ?? "?"}] ${safeJson(block.arguments ?? block.args)}`);
    } else if (block.type === "tool-result") {
      parts.push(`[tool-result ${block.callId ?? block.toolCallId ?? "?"}] ${blocksToPlain(block.content)}`);
    } else if (typeof block.type === "string") parts.push(`[${block.type}]`);
  }
  return parts.length === 0 ? null : parts.join("\n");
}
function eventToText(event) {
  if (!event || typeof event !== "object") return null;
  const data = event.data;
  if (data === void 0) return null;
  if (typeof data === "string") return data;
  if (typeof data === "object" && typeof data.text === "string") return data.text;
  return safeJson(data);
}
function blocksToPlain(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return safeJson(content);
  const parts = [];
  for (const block of content) {
    if (block && typeof block === "object" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.length === 0 ? safeJson(content) : parts.join("\n");
}
function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
var HISTORY_TOOLS = Object.freeze([
  {
    name: "history_list",
    description: "List archived spans (skip if compactionId is already shown; prefer history_search).",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "Limit (1-100)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "history_read",
    description: "Read span/entry/attachment (prefer search/pattern/seqs; raw:true=JSON).",
    parameters: {
      type: "object",
      properties: {
        compactionId: { type: "string", description: "Span id." },
        attachmentId: { type: "string", description: "Id." },
        rawBase64: { type: "boolean", description: "Base64." },
        byteOffset: { type: "integer", description: "Byte offset (>=0)." },
        byteLimit: { type: "integer", description: "Byte limit (1-32768)." },
        offset: { type: "integer", description: "Offset (>=0)." },
        limit: { type: "integer", description: "Limit (1-40)." },
        seq: { type: "integer", description: "Seq (>=0)." },
        seqs: {
          type: "array",
          items: { type: "integer" },
          description: "<=8 non-negative seqs."
        },
        lineStart: { type: "integer", description: "Start (>=1)." },
        lineEnd: { type: "integer", description: "End (>=1)." },
        pattern: { type: "string", description: "Filter pattern (1-200 chars)." },
        raw: {
          type: "boolean",
          description: "Raw."
        },
        charOffset: { type: "integer", description: "Char offset (>=0)." },
        charLimit: { type: "integer", description: "Char limit (1-24000)." },
        full: {
          type: "boolean",
          description: "Non-text."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "history_search",
    description: "Search spans (exact+BM25F) with excerpts & lines. Batch up to 6 topics in queries:[...].",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Query." },
        queries: {
          type: "array",
          items: { type: "string" },
          description: "1-6 queries."
        },
        limit: { type: "integer", description: "Limit (1-100)." },
        order: { type: "string", enum: ["relevance", "chronological"], description: "Order." },
        contextChars: { type: "integer", description: "Context chars (120-1200)." },
        inlineShortEntries: { type: "boolean", description: "Inline." }
      },
      additionalProperties: false
    }
  }
]);
async function syncDirBestEffort(dir) {
  if (process.platform === "win32") return;
  let handle;
  try {
    handle = await open3(dir, "r");
    await handle.sync();
  } catch {
  } finally {
    if (handle) await handle.close().catch(() => {
    });
  }
}
async function atomicArchiveWrite(file, content, signal) {
  signal?.throwIfAborted?.();
  const temp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  let handle;
  try {
    handle = await open3(temp, "wx", 384);
    if (typeof content === "string") await handle.writeFile(content, "utf8");
    else await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    signal?.throwIfAborted?.();
    await atomicReplace(temp, file, { storageTarget: `history/${basename3(file)}` });
    await syncDirBestEffort(dirname3(file));
  } finally {
    if (handle) await handle.close().catch(() => {
    });
    await rm2(temp, { force: true }).catch(() => {
    });
  }
}

// lib/journal.js
import { mkdir as mkdir3, readFile as readFile2, readdir as readdir2, rm as rm3, writeFile, open as open4 } from "node:fs/promises";
import { mkdirSync as mkdirSync4, openSync as openSync5, writeFileSync as writeFileSync4, fsyncSync as fsyncSync4, closeSync as closeSync5, unlinkSync as unlinkSync4 } from "node:fs";
import { basename as basename4, dirname as dirname4, join as join7, resolve as resolve5 } from "node:path";
var JOURNAL_DIR_NAME = "journal";
function safeSegment2(value) {
  return String(value ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
}
var CompactionJournal = class _CompactionJournal {
  /** @param {{ root?: string|null }} [options] */
  constructor(options = {}) {
    this.root = options.root ? resolve5(options.root) : join7(process.cwd(), JOURNAL_DIR_NAME);
  }
  /** 由归档根目录推出日志根目录（两者共用 DSH_HOME 下的同一个 storage 目录）。 */
  static alongside(archiveRoot) {
    if (typeof archiveRoot !== "string" || archiveRoot.length === 0) return new _CompactionJournal({});
    return new _CompactionJournal({ root: join7(dirname4(archiveRoot), JOURNAL_DIR_NAME) });
  }
  dirFor(sessionId) {
    return sessionDirectory(this.root, sessionId, "journal");
  }
  fileFor(sessionId, compactionId) {
    return join7(this.dirFor(sessionId), `${safeSegment2(compactionId)}.json`);
  }
  /**
   * 记一笔"我要做/我正在做"。
   *
   * ⚠️ 写失败**必须抛**。日志写不进去时继续往下做，就等于放弃跨进程恢复：
   * 崩溃之后没人知道这次压缩做到哪一步了。宁可这次不压，也不能留一个
   * 谁也说不清的半成品事务。
   *
   * @param {{ sessionId: string, compactionId: string, phase: string, startSeq?: number, endSeq?: number, note?: string }} record
   * @returns {Promise<string>} 日志文件路径
   */
  async record({ sessionId, compactionId, phase, startSeq, endSeq, note, snapshot, startEventSeq, failuresBefore, failureKind, atomic }) {
    const dir = this.dirFor(sessionId);
    await mkdir3(dir, { recursive: true, mode: 448 });
    const file = this.fileFor(sessionId, compactionId);
    const payload = {
      kind: "compaction-weave/journal",
      version: 1,
      sessionId,
      compactionId,
      phase,
      ...failuresBefore === void 0 ? {} : { failuresBefore },
      ...failureKind === void 0 ? {} : { failureKind },
      ...atomic === void 0 ? {} : { atomic },
      ...startEventSeq === void 0 ? {} : { startEventSeq },
      ...startSeq === void 0 ? {} : { startSeq },
      ...endSeq === void 0 ? {} : { endSeq },
      ...note === void 0 ? {} : { note },
      ...snapshot === void 0 ? {} : { snapshot },
      at: (/* @__PURE__ */ new Date()).toISOString()
    };
    const temp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    let handle;
    try {
      handle = await open4(temp, "wx", 384);
      await handle.writeFile(`${JSON.stringify(payload)}
`, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await atomicReplace(temp, file, { storageTarget: `journal/${basename4(file)}` });
    } finally {
      if (handle) await handle.close().catch(() => {
      });
      await rm3(temp, { force: true }).catch(() => {
      });
    }
    return file;
  }
  // The short stock-host commit section must not yield between the durable
  // decision and publication. The record has the same schema as record().
  recordSync(record) {
    const { file: ignored2, corrupt: ignoredCorrupt, ...data } = record;
    const file = this.fileFor(data.sessionId, data.compactionId);
    mkdirSync4(dirname4(file), { recursive: true, mode: 448 });
    const temp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    let fd;
    try {
      fd = openSync5(temp, "wx", 384);
      writeFileSync4(fd, JSON.stringify({ ...data, kind: "compaction-weave/journal", version: 1, at: (/* @__PURE__ */ new Date()).toISOString() }) + "\n");
      fsyncSync4(fd);
      closeSync5(fd);
      fd = void 0;
      atomicReplaceSync(temp, file, { storageTarget: `journal/${basename4(file)}` });
    } finally {
      if (fd !== void 0) closeSync5(fd);
      try {
        unlinkSync4(temp);
      } catch {
      }
    }
    return file;
  }
  /** 事务正常收尾后清掉痕迹。清失败不算致命 —— 下次启动最多多做一次幂等收尾。 */
  async clear(sessionId, compactionId) {
    try {
      const file = this.fileFor(sessionId, compactionId);
      await rm3(file, { force: true });
      await rm3(file + ".rollback", { force: true }).catch(() => {
      });
      await rm3(file + ".tail", { force: true }).catch(() => {
      });
      return true;
    } catch {
      return false;
    }
  }
  /**
   * 列出某会话所有**没走完**的事务。
   * 目录不存在 = 没有未完成事务（这是正常情况，不是错误）。
   *
   * @param {string} sessionId
   * @returns {Promise<{compactionId: string, phase: string, startSeq?: number, endSeq?: number, at?: string, file: string, corrupt?: boolean}[]>}
   */
  async pending(sessionId) {
    const dir = this.dirFor(sessionId);
    let names;
    try {
      names = await readdir2(dir);
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    const out = [];
    for (const name2 of names) {
      if (!name2.endsWith(".json")) continue;
      const file = join7(dir, name2);
      const compactionId = name2.slice(0, -".json".length);
      try {
        const raw = await readFile2(file, "utf8");
        const record = JSON.parse(raw);
        if (!record || record.kind !== "compaction-weave/journal" || record.version !== 1 || record.sessionId !== sessionId || record.compactionId !== compactionId || record.failureKind !== void 0 && !["failed", "cancelled", "interrupted"].includes(record.failureKind) || !["started", "committing", "replaced", "closing", "committed"].includes(record.phase)) {
          out.push({ compactionId, phase: "unknown", file, corrupt: true });
          continue;
        }
        out.push({
          compactionId: typeof record.compactionId === "string" ? record.compactionId : compactionId,
          phase: typeof record.phase === "string" ? record.phase : "unknown",
          ...record.failuresBefore === void 0 ? {} : { failuresBefore: record.failuresBefore },
          ...record.failureKind === void 0 ? {} : { failureKind: record.failureKind },
          ...record.atomic === void 0 ? {} : { atomic: record.atomic },
          ...record.startEventSeq === void 0 ? {} : { startEventSeq: record.startEventSeq },
          ...record.startSeq === void 0 ? {} : { startSeq: record.startSeq },
          ...record.endSeq === void 0 ? {} : { endSeq: record.endSeq },
          ...record.at === void 0 ? {} : { at: record.at },
          ...record.snapshot === void 0 ? {} : { snapshot: record.snapshot },
          file
        });
      } catch {
        out.push({ compactionId, phase: "unknown", file, corrupt: true });
      }
    }
    return out;
  }
};

// lib/core/types.js
var UNIVERSAL_ACTORS = Object.freeze(
  /** @type {const} */
  ["human", "assistant", "tool", "system", "agent", "unknown"]
);
var UNIVERSAL_MESSAGE_KINDS = Object.freeze(
  /** @type {const} */
  ["message", "checkpoint", "state-snapshot", "foreign-fold"]
);
var HOST_TIERS = Object.freeze(
  /** @type {const} */
  [1, 2, 3]
);

// lib/meter.js
function approxTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code >= 19968 && code <= 40959 || code >= 13312 && code <= 19903 || code >= 12352 && code <= 12543 || code >= 44032 && code <= 55215) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk + other / 4);
}
function isDetachedSessionStateError(error) {
  if (!error || typeof error !== "object") return false;
  if (error.code === "SESSION_STATE_UNREGISTERED") return true;
  if ((error instanceof TypeError || error.name === "TypeError") && /\bgetState\b/.test(error.message ?? "")) {
    return true;
  }
  return false;
}
function safeSessionRequestHeader(session, { allowLogFallback = true } = {}) {
  if (!session || typeof session.requestHeader !== "function") return void 0;
  try {
    return session.requestHeader();
  } catch (error) {
    if (!isDetachedSessionStateError(error)) throw error;
    if (!allowLogFallback) return void 0;
    const endSeq = typeof session.seq === "number" && Number.isFinite(session.seq) ? session.seq : 0;
    const minSeq = typeof session.baseSeq === "number" && Number.isFinite(session.baseSeq) ? Math.max(0, session.baseSeq) : 0;
    if (typeof session.eventAt === "function" && endSeq >= minSeq) {
      for (let seq = endSeq; seq >= minSeq; seq -= 1) {
        const event = session.eventAt(seq);
        if (event?.type === "request/header" && event.data?.header !== void 0) {
          return event.data.header;
        }
      }
    }
    return void 0;
  }
}

// lib/foreign-fold.js
var BILI_UNIQUE_TOOLS = Object.freeze(
  /* @__PURE__ */ new Set([
    "acp_status",
    "acp_cache",
    "acp_rule",
    "acp_retrieve",
    "acp_retire",
    "acp_restore",
    "acp_rewrite",
    "acp_read_original_image"
  ])
);
var BILI_GENERIC_TOOLS = Object.freeze(
  /* @__PURE__ */ new Set([
    "compress",
    "decompress",
    "search_context",
    "absorb"
  ])
);
var BILI_SNAPSHOT_RE = /<bili-snapshot\s+v\d+\b[^>]*\/>/;
var BILI_COMPRESSED_SECTION_RE = /\[Compressed conversation section\]/;
var BILI_CHAIN_RE = /<bili-chain\s+[^>]*\/>/;
var BILI_HANDOFF_HEADER_RE = /\[bili\] context summary after compaction:/;
var TYAN_SUMMARY_PREFIX = "[Model-written summary \u2014 not user words; re-verify any obligations before relying on them]";
var BILI_CHECKPOINT_ACP_MARKER_RE = /\[acp-stored\s+#m\d+\b|<acp-retrieved(?:-file)?\s+ref="m\d+"/i;
var BILI_CORROBORATION_RE = /\[acp-result:\s*PARTIAL\b|\[ACP\]\s+acp_status result:|(?:\u{1F4E6}|\u274C)\s*\[ACP\]\s|\[acp-stored\s+#m\d+\b|\[acp-retrieved\s+#m\d+\b|<acp-retrieved(?:-file)?\s+ref="m\d+"|\[acp-crush:|\[acp-absorb-input\]|\[bili\]\[resized\]|\[bili\]\s+\u539F\u56FE\u5DF2\u8BFB\u53D6|Compressed\s+.+?\s*\u2192\s*\d+\s+block\(s\),\s*~\d+\s+tokens saved\./u;
var BILI_REF_ID_RE = /^m\d{3,}$/;
var BILI_BLOCK_ID_RE = /^b\d+$/;
function joinTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}
function extractEventText(event) {
  if (!event || typeof event !== "object") return "";
  if (event.type === "user/message") {
    return joinTextContent(event.data?.content);
  }
  if (event.type === "assistant/message" || event.type === "tool/result") {
    return joinTextContent(event.data?.message?.content ?? event.data?.content);
  }
  return "";
}
function extractToolCalls(event) {
  if (!event || typeof event !== "object") return [];
  if (event.type === "assistant/message") {
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) return [];
    const calls = [];
    for (const block of content) {
      if (block && typeof block === "object" && block.type === "tool-call" && typeof block.name === "string") {
        calls.push({
          id: typeof block.id === "string" ? block.id : null,
          name: block.name,
          arguments: block.arguments ?? block.args ?? null
        });
      }
    }
    return calls;
  }
  if (event.type === "tool/call" && typeof event.data?.name === "string") {
    return [
      {
        id: typeof event.data.callId === "string" ? event.data.callId : null,
        name: event.data.name,
        arguments: event.data.arguments ?? null
      }
    ];
  }
  return [];
}
function toolResultCallId(event) {
  if (!event || event.type !== "tool/result") return null;
  const id = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId ?? event.data?.callId;
  return typeof id === "string" && id.length > 0 ? id : null;
}
function toolResultToolName(event) {
  if (!event || event.type !== "tool/result") return null;
  const raw = event.data?.message?.toolName ?? event.data?.message?.source?.toolName ?? event.data?.toolName ?? event.data?.name;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}
function parseArgsObject(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function hasBiliToolArgs(toolName, rawArgs) {
  const args = parseArgsObject(rawArgs);
  if (!args) return false;
  if (toolName === "compress") {
    if (Array.isArray(args.ranges) && args.ranges.length > 0) {
      return args.ranges.some(
        (r) => r && typeof r === "object" && (BILI_REF_ID_RE.test(String(r.startRef ?? r.start ?? "")) || BILI_REF_ID_RE.test(String(r.endRef ?? r.end ?? "")))
      );
    }
    return BILI_REF_ID_RE.test(String(args.startRef ?? "")) || BILI_REF_ID_RE.test(String(args.endRef ?? ""));
  }
  if (toolName === "decompress") {
    if (BILI_BLOCK_ID_RE.test(String(args.blockId ?? ""))) return true;
    if (Array.isArray(args.blockIds) && args.blockIds.some((id) => BILI_BLOCK_ID_RE.test(String(id ?? "")))) {
      return true;
    }
    return false;
  }
  if (toolName === "absorb") {
    return BILI_REF_ID_RE.test(String(args.ref ?? "")) && typeof args.summary === "string";
  }
  if (toolName === "search_context") {
    if (BILI_BLOCK_ID_RE.test(String(args.blockId ?? ""))) return true;
    if (Array.isArray(args.blockIds) && args.blockIds.some((id) => BILI_BLOCK_ID_RE.test(String(id ?? "")))) {
      return true;
    }
    return false;
  }
  return false;
}
function isNativeWeaveCheckpointSource(source) {
  if (!source || typeof source !== "object") return false;
  if (typeof source.compactionId === "string" && source.compactionId.startsWith("weave-")) return true;
  if (source.migratedFrom === "billion-context") return true;
  if (Array.isArray(source.memorySources) || Array.isArray(source.preserved)) return true;
  return false;
}
function isMigratedWeaveCheckpointEvent(event) {
  return event?.type === "user/message" && event.data?.source?.kind === "compact-checkpoint" && event.data?.source?.migratedFrom === "billion-context";
}
function leadingForeignBiliOutputReason(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.replace(/^\uFEFF/, "").trimStart();
  if (/^<bili-snapshot\s+v\d+\b[^>]*\/?>/i.test(trimmed)) return "bili_snapshot_checkpoint";
  if (/^\[Compressed conversation section\]/.test(trimmed)) return "bili_compressed_section_checkpoint";
  return null;
}
function isExternalFoldEvent(event) {
  if (!event || typeof event !== "object") return null;
  if (event.type !== "user/message" && event.type !== "assistant/message") return null;
  const source = event.type === "assistant/message" ? event.data?.message?.source ?? event.data?.source : event.data?.source;
  if (isNativeWeaveCheckpointSource(source)) return null;
  if (event.type === "assistant/message") {
    if (extractToolCalls(event).length > 0) return null;
    const isMissingOrModelSource = !source || typeof source !== "object" || !source.kind || source.kind === "model" || source.kind === "compact-checkpoint" || source.kind === "plugin" || typeof source.kind === "string" && source.kind.startsWith("plugin:");
    if (!isMissingOrModelSource) return null;
    const text2 = extractEventText(event);
    const reason = leadingForeignBiliOutputReason(text2);
    if (!reason) return null;
    return {
      kind: "external-fold",
      variant: "ranxianglei-authored-checkpoint",
      reason
    };
  }
  if (source?.kind === "user") return null;
  if (source?.kind === "plugin:billion-context-dsh" || source?.kind === "plugin" && source.plugin === "billion-context-dsh") {
    return {
      kind: "plugin:billion-context-dsh",
      variant: "billion-context-dsh",
      reason: "bili_dsh_source_kind"
    };
  }
  if (source?.kind === "plugin:acp-nudge" || source?.kind === "plugin" && source.plugin === "acp-nudge") {
    return {
      kind: "plugin:acp-nudge",
      variant: "billion-context-dsh",
      reason: "bili_acp_nudge_source"
    };
  }
  const isLegacyMissingSource = !source || typeof source !== "object" || typeof source.kind !== "string" || !source.kind;
  const isForeignCheckpoint = source?.kind === "compact-checkpoint" || source?.kind === "plugin:compact" || source?.kind === "plugin:billion-context" || source?.kind === "plugin" && ["compact", "billion-context", "bili"].includes(source.plugin);
  if (!isForeignCheckpoint && !isLegacyMissingSource) return null;
  const text = extractEventText(event);
  if (!text) return null;
  if (isLegacyMissingSource) {
    const blocks = Array.isArray(event.data?.content) ? event.data.content.filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string").map((b) => b.text) : [text];
    const reason = leadingForeignBiliOutputReason(text) ?? blocks.map(leadingForeignBiliOutputReason).find(Boolean) ?? null;
    if (!reason) return null;
    return {
      kind: "external-fold",
      variant: "ranxianglei-authored-checkpoint",
      reason
    };
  }
  if (BILI_SNAPSHOT_RE.test(text)) {
    return {
      kind: "external-fold",
      variant: "ranxianglei-authored-checkpoint",
      reason: "bili_snapshot_checkpoint"
    };
  }
  if (BILI_COMPRESSED_SECTION_RE.test(text)) {
    return {
      kind: "external-fold",
      variant: "ranxianglei-authored-checkpoint",
      reason: "bili_compressed_section_checkpoint"
    };
  }
  if (BILI_CHAIN_RE.test(text)) {
    return {
      kind: "external-fold",
      variant: "ranxianglei-authored-checkpoint",
      reason: "bili_chain_checkpoint"
    };
  }
  if (BILI_HANDOFF_HEADER_RE.test(text)) {
    return {
      kind: "external-fold",
      variant: "ranxianglei-authored-checkpoint",
      reason: "bili_handoff_checkpoint"
    };
  }
  if (text.includes(TYAN_SUMMARY_PREFIX)) {
    return {
      kind: "external-fold",
      variant: "billion-context-dsh",
      reason: "bili_dsh_model_summary"
    };
  }
  if (BILI_CHECKPOINT_ACP_MARKER_RE.test(text)) {
    return {
      kind: "external-fold",
      variant: "ranxianglei-authored-checkpoint",
      reason: "bili_acp_marker_checkpoint"
    };
  }
  return null;
}
function inspectTailLifecycle(session) {
  const totalSeq = typeof session?.seq === "number" && session.seq > 0 ? session.seq : 0;
  let openTurn = null;
  let unmatchedCompactionStart = null;
  let unmatchedCompactionId = null;
  let latestEndSeedSeq = null;
  for (let cursor = totalSeq - 1; cursor >= 0; cursor -= 1) {
    const event = typeof session?.eventAt === "function" ? session.eventAt(cursor) : void 0;
    if (!event) continue;
    if (latestEndSeedSeq === null && event.type === "session/end-seed") {
      latestEndSeedSeq = cursor;
    }
    if (unmatchedCompactionStart === null) {
      if (event.type === "compaction/end") {
        unmatchedCompactionStart = false;
      } else if (event.type === "compaction/start") {
        unmatchedCompactionStart = cursor;
        unmatchedCompactionId = typeof event.data?.compactionId === "string" ? event.data.compactionId : null;
      }
    }
    if (openTurn === null) {
      if (event.type === "turn/end") {
        openTurn = false;
      } else if (event.type === "turn/start") {
        openTurn = true;
      }
    }
    if (openTurn !== null && unmatchedCompactionStart !== null && latestEndSeedSeq !== null) break;
  }
  const activeUnmatchedStart = typeof unmatchedCompactionStart === "number" && (latestEndSeedSeq === null || unmatchedCompactionStart > latestEndSeedSeq) ? unmatchedCompactionStart : null;
  return {
    hasOpenTurn: openTurn === true,
    staleCompactionStartSeq: activeUnmatchedStart,
    staleCompactionId: activeUnmatchedStart !== null ? unmatchedCompactionId : null
  };
}
function emptyDetection(hasOpenTurn = false) {
  return {
    detected: false,
    variant: null,
    strategy: null,
    surfaceNodeCount: 0,
    estimatedSurfaceTokens: 0,
    foldBlockCount: 0,
    biliToolCount: 0,
    hasBrokenToolPairing: false,
    canConvert: false,
    needsBackup: false,
    hasOpenTurn,
    reasons: [],
    foldSeqs: [],
    biliToolSeqs: []
  };
}
function detectBiliSession(session) {
  if (!session || typeof session.eventAt !== "function") return emptyDetection(false);
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  const lifecycle = inspectTailLifecycle(session);
  if (nodes.length === 0) return emptyDetection(lifecycle.hasOpenTurn);
  const foldSeqSet = /* @__PURE__ */ new Set();
  const biliToolSeqSet = /* @__PURE__ */ new Set();
  const variants = /* @__PURE__ */ new Set();
  const reasons = /* @__PURE__ */ new Set();
  let runningDelta = 0;
  let hasBrokenToolPairing = false;
  const openCallIds = /* @__PURE__ */ new Set();
  const callToolNameById = /* @__PURE__ */ new Map();
  const biliUniqueCallIds = /* @__PURE__ */ new Set();
  const genericCallsById = /* @__PURE__ */ new Map();
  const genericCallsList = [];
  let nonSystemSurfaceCount = 0;
  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (!event) continue;
    if (event.type !== "system/message") nonSystemSurfaceCount += 1;
    if (isMigratedWeaveCheckpointEvent(event)) continue;
    const fold = isExternalFoldEvent(event);
    if (fold) {
      foldSeqSet.add(seq);
      variants.add(fold.variant);
      reasons.add(fold.reason);
      continue;
    }
    if (event.type === "assistant/message") {
      const calls = extractToolCalls(event);
      runningDelta += calls.length;
      for (const call of calls) {
        if (call.id) openCallIds.add(call.id);
        if (call.id && call.name) callToolNameById.set(call.id, call.name);
        if (BILI_UNIQUE_TOOLS.has(call.name)) {
          if (call.id) biliUniqueCallIds.add(call.id);
          biliToolSeqSet.add(seq);
          variants.add("ranxianglei-proxy-raw");
          reasons.add("bili_unique_tool_call");
        } else if (BILI_GENERIC_TOOLS.has(call.name)) {
          const entry = {
            callId: call.id,
            seq,
            name: call.name,
            hasBiliArgs: hasBiliToolArgs(call.name, call.arguments),
            resultSeq: null,
            resultCorroborated: false
          };
          genericCallsList.push(entry);
          if (call.id) genericCallsById.set(call.id, entry);
        }
      }
      continue;
    }
    if (event.type === "tool/call") {
      const calls = extractToolCalls(event);
      for (const call of calls) {
        if (call.id && call.name) callToolNameById.set(call.id, call.name);
      }
      continue;
    }
    if (event.type === "tool/result") {
      runningDelta -= 1;
      const callId = toolResultCallId(event);
      if (runningDelta < 0) {
        hasBrokenToolPairing = true;
      }
      if (callId) {
        if (!openCallIds.has(callId)) {
          hasBrokenToolPairing = true;
        } else {
          openCallIds.delete(callId);
        }
      }
      const text = extractEventText(event);
      if (callId && biliUniqueCallIds.has(callId)) {
        biliToolSeqSet.add(seq);
      } else if (callId && genericCallsById.has(callId)) {
        const entry = genericCallsById.get(callId);
        entry.resultSeq = seq;
        if (BILI_CORROBORATION_RE.test(text)) {
          entry.resultCorroborated = true;
        }
      } else {
        let resolvedToolName = (callId ? callToolNameById.get(callId) : null) ?? toolResultToolName(event);
        if (!resolvedToolName && Array.isArray(event.sourceEventSeqs)) {
          for (const sSeq of event.sourceEventSeqs) {
            const sEv = Number.isSafeInteger(sSeq) ? session.eventAt(sSeq) : null;
            if (sEv?.type === "tool/call" && typeof sEv.data?.name === "string" && sEv.data.name.trim()) {
              resolvedToolName = sEv.data.name.trim();
              break;
            }
          }
        }
        const isKnownNonBiliTool = typeof resolvedToolName === "string" && resolvedToolName.length > 0 && !BILI_UNIQUE_TOOLS.has(resolvedToolName) && !BILI_GENERIC_TOOLS.has(resolvedToolName);
        if (!isKnownNonBiliTool && BILI_CORROBORATION_RE.test(text)) {
          biliToolSeqSet.add(seq);
          variants.add("ranxianglei-proxy-raw");
          reasons.add("bili_tool_result_marker");
        }
      }
    }
  }
  if (runningDelta !== 0 || openCallIds.size > 0) {
    hasBrokenToolPairing = true;
  }
  const hasTier1Evidence = foldSeqSet.size > 0 || biliToolSeqSet.size > 0;
  for (const entry of genericCallsList) {
    if (entry.resultCorroborated || entry.hasBiliArgs || hasTier1Evidence) {
      biliToolSeqSet.add(entry.seq);
      if (entry.resultSeq !== null) biliToolSeqSet.add(entry.resultSeq);
      variants.add("ranxianglei-proxy-raw");
      reasons.add(entry.resultCorroborated ? "bili_generic_tool_corroborated" : "bili_generic_tool_args");
    }
  }
  const totalSeq = typeof session.seq === "number" && session.seq > 0 ? session.seq : 0;
  let latestAcpBlockSeq = -1;
  let latestMigratedWeaveSeq = -1;
  for (let i = 0; i < totalSeq; i += 1) {
    const event = session.eventAt(i);
    if (event && (event.type === "acp/block" || event.type === "plugin:acp/block")) {
      latestAcpBlockSeq = i;
    } else if (isMigratedWeaveCheckpointEvent(event)) {
      latestMigratedWeaveSeq = i;
    }
  }
  let hasUnmigratedAcpBlock = false;
  if (latestAcpBlockSeq >= 0) {
    const alreadyMigrated = latestMigratedWeaveSeq > latestAcpBlockSeq && foldSeqSet.size === 0 && biliToolSeqSet.size === 0;
    if (!alreadyMigrated && nonSystemSurfaceCount > 0) {
      hasUnmigratedAcpBlock = true;
      variants.add("billion-context-dsh");
      reasons.add("bili_acp_block_event");
    }
  }
  const foldSeqs = [...foldSeqSet].sort((a, b) => a - b);
  const biliToolSeqs = [...biliToolSeqSet].sort((a, b) => a - b);
  const detected = foldSeqs.length > 0 || biliToolSeqs.length > 0 || hasUnmigratedAcpBlock;
  let variant = null;
  if (detected) {
    if (variants.size === 1) {
      variant = [...variants][0];
    } else if (variants.size > 1) {
      variant = "mixed";
    }
  }
  if (detected && hasBrokenToolPairing) {
    reasons.add("broken_tool_pairing");
  }
  const strategy = detected ? foldSeqs.length > 0 ? "fold-adopt" : hasBrokenToolPairing ? "local-repair" : "proxy-raw-rolling" : null;
  let estimatedSurfaceTokens = 0;
  if (detected) {
    for (const seq of nodes) {
      const event = session.eventAt(seq);
      if (!event || event.type === "system/message") continue;
      estimatedSurfaceTokens += approxTokens(extractEventText(event));
    }
  }
  return {
    detected,
    variant,
    strategy,
    surfaceNodeCount: nonSystemSurfaceCount,
    estimatedSurfaceTokens,
    foldBlockCount: foldSeqs.length,
    biliToolCount: biliToolSeqs.length,
    hasBrokenToolPairing,
    canConvert: detected && !lifecycle.hasOpenTurn,
    needsBackup: detected,
    hasOpenTurn: lifecycle.hasOpenTurn,
    reasons: [...reasons].sort(),
    foldSeqs,
    biliToolSeqs
  };
}

// lib/failure-diagnostics.js
import { readdirSync as readdirSync3, readFileSync as readFileSync6 } from "node:fs";
import { AsyncLocalStorage as AsyncLocalStorage2 } from "node:async_hooks";
import { randomUUID as randomUUID6, createHash as createHash8 } from "node:crypto";
import { mkdir as mkdir4, open as open5, rename as rename3, readdir as readdir3, stat as stat3, rm as rm4 } from "node:fs/promises";
import { join as join8, resolve as resolve6 } from "node:path";
import { fileURLToPath } from "node:url";

// lib/locale.js
function normalizeLocaleTag(raw) {
  if (typeof raw !== "string") return null;
  const tag = raw.trim().toLowerCase();
  if (!tag) return null;
  if (tag === "zh" || tag.startsWith("zh-") || tag.startsWith("zh_")) return "zh";
  if (tag === "en" || tag.startsWith("en-") || tag.startsWith("en_")) return "en";
  return null;
}
function resolveUiLocale({ locale, language, hostLocale } = {}) {
  const explicit = normalizeLocaleTag(locale);
  if (explicit) return explicit;
  const configured = normalizeLocaleTag(language);
  if (configured) return configured;
  const host = normalizeLocaleTag(hostLocale);
  if (host) return host;
  return "zh";
}
function resolveMessageLocale({ locale, language, hostLocale } = {}) {
  const explicit = normalizeLocaleTag(locale);
  if (explicit) return explicit;
  const configured = normalizeLocaleTag(language);
  if (configured) return configured;
  const host = normalizeLocaleTag(hostLocale);
  if (host) return host;
  return "bilingual";
}

// lib/summary-timeout.js
var TIMING_FIELDS = ["elapsedMs", "firstChunkMs", "lastChunkMs", "firstTextMs", "lastTextMs", "firstProgressMs", "lastProgressMs", "idleMs", "textIdleMs", "maxProgressGapMs"];
var COUNT_FIELDS = ["chunks", "textChars", "reasoningChars"];
function safeProgress(error) {
  const out = {};
  for (const key of [...TIMING_FIELDS, ...COUNT_FIELDS]) {
    const parsed = new RegExp(`(?:^|[ (,])${key}=(none|[0-9]+)(?=[ ,)]|$)`).exec(error.message ?? "");
    const value = error.diagnostics && Object.hasOwn(error.diagnostics, key) ? error.diagnostics[key] : parsed ? parsed[1] === "none" ? null : Number(parsed[1]) : void 0;
    if (value === null) out[key] = null;
    else if (Number.isSafeInteger(value) && value >= 0 && value <= (TIMING_FIELDS.includes(key) ? 864e5 : 1e9)) out[key] = value;
  }
  return Number.isSafeInteger(out.textChars) && Object.hasOwn(out, "firstProgressMs") ? out : void 0;
}
function summaryTimeoutInfo(error) {
  const seen = /* @__PURE__ */ new Set();
  for (let current = error, depth = 0; current && depth < 8 && !seen.has(current); current = current.cause, depth++) {
    seen.add(current);
    if (current.code === "SUMMARY_TIMEOUT") {
      const parsed = /timed out after (\d+)ms/.exec(current.message ?? "");
      const ms = Number.isFinite(current.timeoutMs) ? current.timeoutMs : parsed ? Number(parsed[1]) : null;
      const diagnostics = safeProgress(current);
      return { code: "SUMMARY_TIMEOUT", timeoutMs: ms > 0 && ms <= 864e5 ? ms : null, ...diagnostics ? { diagnostics } : {} };
    }
    if (current.code === "SUMMARY_ALL_FAILED" && Array.isArray(current.failures) && current.failures.length && current.failures.every((f) => f.code === "SUMMARY_TIMEOUT")) {
      return summaryTimeoutInfo(current.failures[0]);
    }
  }
  return null;
}
function summaryTimeoutText(errorOrInfo, options = {}) {
  const info = summaryTimeoutInfo(errorOrInfo);
  if (!info) return null;
  const locale = resolveMessageLocale({ locale: options?.locale });
  const buildEn = () => {
    const duration = info.timeoutMs === null ? "" : ` (${Math.ceil(info.timeoutMs / 1e3)}s)`;
    const d = info.diagnostics;
    let progress = "";
    if (d?.textChars > 0 && Number.isSafeInteger(d.textIdleMs)) {
      progress = ` Received ${d.textChars} text chars; last text progress was ${Math.ceil(d.textIdleMs / 1e3)}s ago.`;
    } else if (d?.firstChunkMs === null) {
      progress = " No stream chunks received.";
    } else if (d && d.firstProgressMs === null) {
      progress = " Stream chunks received, but no observable content progress yet.";
    } else if (d && Number.isSafeInteger(d.idleMs)) {
      progress = ` No text received yet; last observable progress was ${Math.ceil(d.idleMs / 1e3)}s ago.`;
    }
    return `Summary request timed out${duration}.${progress} Compaction stopped and unfinished original context is intact. Retry manually with /compact later.`;
  };
  const buildZh = () => {
    const duration = info.timeoutMs === null ? "" : `\uFF08${Math.ceil(info.timeoutMs / 1e3)} \u79D2\uFF09`;
    const d = info.diagnostics;
    let progress = "";
    if (d?.textChars > 0 && Number.isSafeInteger(d.textIdleMs)) {
      progress = `\u5DF2\u6536\u5230 ${d.textChars} \u5B57\u7B26\u6B63\u6587\uFF0C\u6700\u540E\u6B63\u6587\u8FDB\u5C55\u8DDD\u4ECA ${Math.ceil(d.textIdleMs / 1e3)} \u79D2\u3002`;
    } else if (d?.firstChunkMs === null) {
      progress = "\u5C1A\u672A\u6536\u5230\u6D41\u5206\u7247\u3002";
    } else if (d && d.firstProgressMs === null) {
      progress = "\u5DF2\u6536\u5230\u6D41\u5206\u7247\uFF0C\u4F46\u5C1A\u65E0\u53EF\u89C2\u6D4B\u7684\u5185\u5BB9\u8FDB\u5C55\u3002";
    } else if (d && Number.isSafeInteger(d.idleMs)) {
      progress = `\u5C1A\u672A\u6536\u5230\u6B63\u6587\uFF0C\u6700\u540E\u53EF\u89C2\u6D4B\u5185\u5BB9\u8FDB\u5C55\u8DDD\u4ECA ${Math.ceil(d.idleMs / 1e3)} \u79D2\u3002`;
    }
    return `\u6458\u8981\u8BF7\u6C42\u8D85\u65F6${duration}\u3002${progress}\u672C\u6B21\u538B\u7F29\u5DF2\u505C\u6B62\uFF0C\u672A\u5B8C\u6210\u533A\u95F4\u7684\u539F\u4E0A\u4E0B\u6587\u4ECD\u4FDD\u7559\u3002\u8BF7\u7A0D\u540E\u624B\u52A8\u6267\u884C /compact \u91CD\u8BD5\u3002`;
  };
  if (locale === "en") return buildEn();
  if (locale === "zh") return buildZh();
  return `${buildZh()} ${buildEn()}`;
}

// lib/continuation-budget.js
function continuationBudgetInfo(error) {
  const seen = /* @__PURE__ */ new Set();
  for (let e = error, n = 0; e && n < 8 && !seen.has(e); e = e.cause, n++) {
    seen.add(e);
    if (e.code === "CONTINUATION_CALL_BUDGET") {
      const values = {};
      for (const key of ["acceptedPages", "totalPages", "requests", "extraCalls", "requestsThisAttempt", "acceptedPagesThisAttempt"]) {
        const parsed = new RegExp(`\\b${key}=(\\d+)`).exec(e.message ?? "");
        const value = e.continuationProgress?.[key] ?? (parsed ? Number(parsed[1]) : void 0);
        if (Number.isSafeInteger(value) && value >= 0) values[key] = value;
      }
      return values;
    }
    if (e.code === "SUMMARY_ALL_FAILED" && e.failures?.length && e.failures.every((f) => f.code === "CONTINUATION_CALL_BUDGET")) return continuationBudgetInfo(e.failures[0]);
  }
  return null;
}
function continuationBudgetText(error, options = {}) {
  const info = continuationBudgetInfo(error);
  if (!info) return null;
  const locale = resolveMessageLocale({ locale: options?.locale });
  const buildEn = () => {
    const pages = Number.isSafeInteger(info.acceptedPages) && Number.isSafeInteger(info.totalPages) ? `Saved ${info.acceptedPages}/${info.totalPages} page(s). ` : "";
    const calls = Number.isSafeInteger(info.requests) ? `Total calls: ${info.requests}. ` : "";
    const attempt = Number.isSafeInteger(info.requestsThisAttempt) && Number.isSafeInteger(info.acceptedPagesThisAttempt) ? `This attempt: ${info.requestsThisAttempt} call(s), ${info.acceptedPagesThisAttempt} accepted page(s). ` : "";
    return `Continuation call budget exhausted. ${pages}${calls}${attempt}Original context and accepted pages are preserved; automatic processing is paused. Run /compact resume to grant a bounded new budget (may incur summary cost).`;
  };
  const buildZh = () => {
    const pages = Number.isSafeInteger(info.acceptedPages) && Number.isSafeInteger(info.totalPages) ? `\u5DF2\u4FDD\u5B58 ${info.acceptedPages}/${info.totalPages} \u9875\uFF0C` : "";
    const calls = Number.isSafeInteger(info.requests) ? `\u7D2F\u8BA1\u8C03\u7528 ${info.requests} \u6B21\u3002` : "";
    const attempt = Number.isSafeInteger(info.requestsThisAttempt) && Number.isSafeInteger(info.acceptedPagesThisAttempt) ? `\u672C\u6B21\u65B0\u8C03\u7528 ${info.requestsThisAttempt} \u6B21\uFF0C\u63A5\u53D7 ${info.acceptedPagesThisAttempt} \u9875\u3002` : "";
    return `\u63A5\u7EED\u8C03\u7528\u9884\u7B97\u5DF2\u8017\u5C3D\uFF0C${pages}${calls}${attempt}\u539F\u4E0A\u4E0B\u6587\u548C\u5DF2\u63A5\u53D7\u9875\u9762\u5747\u4FDD\u7559\u3002\u81EA\u52A8\u5904\u7406\u5DF2\u6682\u505C\u3002\u624B\u52A8\u6267\u884C /compact resume \u53EF\u6388\u4E88\u4E00\u4EFD\u65B0\u7684\u6709\u9650\u989D\u5EA6\uFF0C\u4ECE\u672A\u5B8C\u6210\u9875\u7EE7\u7EED\uFF0C\u53EF\u80FD\u4EA7\u751F\u65B0\u7684\u6458\u8981\u8D39\u7528\u3002`;
  };
  if (locale === "en") return buildEn();
  if (locale === "zh") return buildZh();
  return `${buildZh()} ${buildEn()}`;
}

// lib/failure-diagnostics.js
function selectLocalizedText(locale, zh, en) {
  if (locale === "en") return en;
  if (locale === "zh") return zh;
  return `${zh} ${en}`;
}
function formatFailureLead(message, locale) {
  if (message.length <= 200 || /。|\. /.test(message.slice(0, 200))) return message;
  const start = message.indexOf(locale === "zh" ? "\uFF08" : " (");
  if (start > 0 && start < 200) {
    const separator = locale === "zh" ? "\u3002\u8BE6\u60C5" : ". Details";
    return message.slice(0, start) + separator + message.slice(start);
  }
  return (locale === "zh" ? "\u538B\u7F29\u672A\u5B8C\u6210\u3002" : "Compaction did not complete. ") + message;
}
function pickLocale(locale, zh, en) {
  return selectLocalizedText(locale, formatFailureLead(zh, "zh"), formatFailureLead(en, "en"));
}
var scopes = new AsyncLocalStorage2();
var MAX_BYTES = 256 * 1024;
var SUPPORTED_DSH_VERSION = (() => {
  try {
    return JSON.parse(readFileSync6(new URL("../package.json", import.meta.url), "utf8")).engines?.dsh ?? null;
  } catch {
    return null;
  }
})();
var PLUGIN_ROOT_LOWER = resolve6(fileURLToPath(new URL("../", import.meta.url))).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
function collectPluginLibFiles(dir, prefix = "", out = /* @__PURE__ */ new Set()) {
  try {
    for (const entry of readdirSync3(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        collectPluginLibFiles(join8(dir, entry.name), rel, out);
      } else if (/\.m?js$/i.test(entry.name)) {
        out.add(rel);
      }
    }
  } catch {
  }
  return out;
}
var PLUGIN_LIB_FILES = collectPluginLibFiles(fileURLToPath(new URL("./", import.meta.url)));
var numericKeys = ["elapsedMs", "firstChunkMs", "lastChunkMs", "firstTextMs", "lastTextMs", "firstProgressMs", "lastProgressMs", "idleMs", "textIdleMs", "maxProgressGapMs", "chunks", "textChars", "reasoningChars", "reasoningTokens", "attemptedMaxTokens", "acceptedPages", "totalPages", "requests", "requestsThisAttempt", "acceptedPagesThisAttempt", "unknownUsage", "resumedPages"];
var isSafeDiagnosticCode = (value) => typeof value === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(value) && !hasSecretPrefix(value) && !containsSecretCredential(value);
var safeCode = (value) => isSafeDiagnosticCode(value) ? value : "UNKNOWN";
var SAFE_REASONING_EFFORTS = /* @__PURE__ */ new Set(["auto", "low", "none", "off", "disabled", "minimal", "medium", "high", "xhigh", "max", "inherit"]);
var safeReasoningEffort = (value) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return SAFE_REASONING_EFFORTS.has(trimmed) ? trimmed : null;
};
var SAFE_CORDIS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,48}$/;
var SAFE_SHORT_QUOTED_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,31}$/;
function classifyRuntimeError(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (!message) return null;
  let m;
  if (m = /cannot\s+get\s+property\s+["']([A-Za-z_$][A-Za-z0-9_$.-]{0,48})["']\s+without\s+inject/i.exec(message)) {
    return { code: "CORDIS_CONTEXT_ERROR", subReason: `cordis_missing_inject:${m[1]}` };
  }
  if (m = /cannot\s+set\s+property\s+["']([A-Za-z_$][A-Za-z0-9_$.-]{0,48})["']\s+without\s+provide/i.exec(message)) {
    return { code: "CORDIS_CONTEXT_ERROR", subReason: `cordis_missing_provide:${m[1]}` };
  }
  if (m = /cannot\s+get\s+required\s+service\s+["']([A-Za-z_$][A-Za-z0-9_$.-]{0,48})["']\s+in\s+inactive\s+context/i.exec(message)) {
    return { code: "CORDIS_CONTEXT_ERROR", subReason: `cordis_inactive_service:${m[1]}` };
  }
  if (/cannot\s+create\s+effect\s+on\s+inactive\s+context/i.test(message)) {
    return { code: "CORDIS_CONTEXT_ERROR", subReason: "cordis_inactive_effect" };
  }
  return null;
}
function extractPluginStackFrame(stack) {
  if (typeof stack !== "string" || !stack) return null;
  const lines = stack.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const rawLine = lines[i].trim();
    if (!rawLine) continue;
    const m = /\(([^()]+):(\d{1,6}):(\d{1,6})\)\s*$/.exec(rawLine) ?? /^\s*at\s+(?:async\s+)?([^\s()]+):(\d{1,6}):(\d{1,6})\s*$/.exec(rawLine);
    if (!m) continue;
    let filePart = m[1];
    const lineNo = m[2];
    const colNo = m[3];
    if (/^file:\/\//i.test(filePart)) {
      try {
        filePart = fileURLToPath(filePart);
      } catch {
        filePart = filePart.replace(/^file:\/\/\/?/i, "");
      }
    }
    const normalized = filePart.replace(/\\/g, "/");
    const lower = normalized.toLowerCase();
    let rel = null;
    if (lower.startsWith(`${PLUGIN_ROOT_LOWER}/lib/`)) {
      rel = normalized.slice(PLUGIN_ROOT_LOWER.length + 1);
    } else {
      const pkgMatch = /(?:^|\/)dsh-compaction-weave\/(lib\/[A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9._-]{1,64})?\.m?js)$/i.exec(normalized);
      if (pkgMatch) {
        rel = pkgMatch[1];
      } else if (!lower.includes("/node_modules/")) {
        const fallbackMatch = /(?:^|\/)(lib\/([A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9._-]{1,64})?\.m?js))$/i.exec(normalized);
        if (fallbackMatch && PLUGIN_LIB_FILES.has(fallbackMatch[2])) {
          rel = fallbackMatch[1];
        }
      }
    }
    if (!rel || rel.includes("..")) continue;
    const candidate = `${rel}:${lineNo}:${colNo}`;
    if (/^lib\/[A-Za-z0-9._/-]{1,80}:\d{1,6}:\d{1,6}$/.test(candidate)) {
      return candidate;
    }
  }
  return null;
}
function sanitizeUnknownDetail(rawMessage) {
  if (typeof rawMessage !== "string" || !rawMessage) return null;
  const pemRedacted = redactPemPrivateKeys(rawMessage, "[redacted-private-key]");
  let line = "";
  for (const part of pemRedacted.split(/\r?\n/)) {
    const cleaned = part.replace(/[\x00-\x1f\x7f]/g, " ").trim();
    if (cleaned) {
      line = cleaned;
      break;
    }
  }
  if (!line) return null;
  for (let pass = 0; pass < 3; pass += 1) {
    line = line.replace(/\{[^{}]{0,400}\}/g, "[json]");
  }
  line = line.replace(/\{(?=[^}]*[:"]).*$/g, "[json]");
  line = line.replace(/\[(?!redacted-private-key\])[^\[\]]{16,}\]/g, "[array]");
  line = line.replace(/\[[^\[\]]*(?:\[json\]|["'])[^\[\]]*\]/g, "[array]");
  line = line.replace(/\b(?:https?|wss?|file):\/\/[^\s"'`<>()[\]{}]+/gi, "[url]");
  line = redactCredentials(line, {
    pemReplacement: "[redacted-private-key]",
    tokenReplacement: "[redacted]",
    bearerReplacement: "Bearer [redacted]"
  });
  line = line.replace(
    /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|token|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)|\b(?:set-)?cookie\s*[:=]\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_.-]+=[^\s;]*(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s;]*)*|\S+)/gi,
    "[redacted]"
  );
  line = line.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted]");
  line = line.replace(/\b[a-f0-9]{24,}\b/gi, "[redacted]");
  line = line.replace(/\b(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}\b/g, "[redacted]");
  line = line.replace(/(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+[\\/])[^\s"'`<>|*?()[\]{}]+/g, "[redacted-path]");
  line = line.replace(/(?:~\/|\/(?:Users|home|var|tmp|opt|etc|mnt|srv|root|private|Volumes)\/)[^\s"'`<>()[\]{}]+/g, "[redacted-path]");
  line = line.replace(/(?<![A-Za-z0-9.:/])\/(?:[^/\s"'`<>()[\]{}]+\/)+[^/\s"'`<>()[\]{}]+/g, "[redacted-path]");
  const formatQuoted = (openQ, closeQ, inner) => {
    const trimmed = inner.trim();
    if (trimmed === "[redacted-path]") return `${openQ}[redacted-path]${closeQ}`;
    if (SAFE_SHORT_QUOTED_IDENT_RE.test(trimmed) && !hasSecretPrefix(trimmed) && !containsSecretCredential(trimmed)) {
      return `${openQ}${trimmed}${closeQ}`;
    }
    return `${openQ}[redacted]${closeQ}`;
  };
  line = line.replace(/"([^"]*)"/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/(?<![A-Za-z])'([^']*)'/g, (_, inner) => formatQuoted("'", "'", inner));
  line = line.replace(/`([^`]*)`/g, (_, inner) => formatQuoted("`", "`", inner));
  line = line.replace(/「([^」]*)」/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/『([^』]*)』/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/“([^”]*)”/g, (_, inner) => formatQuoted('"', '"', inner));
  line = line.replace(/‘([^’]*)’/g, (_, inner) => formatQuoted("'", "'", inner));
  line = line.replace(/(["'`「『“‘])([^"'`」』”’]{0,500})$/, (_, q, inner) => {
    const open7 = q === "\u300C" || q === "\u300E" || q === "\u201C" ? '"' : q === "\u2018" ? "'" : q;
    const trimmed = inner.trim();
    if (SAFE_SHORT_QUOTED_IDENT_RE.test(trimmed) && !hasSecretPrefix(trimmed) && !containsSecretCredential(trimmed)) {
      return `${open7}${trimmed}${open7}`;
    }
    return `${open7}[redacted]${open7}`;
  });
  line = line.replace(/[^\x20-\x7E]+/g, "[redacted]");
  line = line.replace(/(?:\[redacted\]\s*){2,}/g, "[redacted] ");
  line = line.replace(/\s+/g, " ").trim();
  if (!line) return null;
  const stripped = line.replace(/\[(?:redacted(?:-private-key|-path)?|json|array|url|path)\]/g, "").replace(/[\s"'`.,:;!?()[\]{}<>/_-]+/g, "");
  if (!stripped) return null;
  return line.length > 120 ? `${line.slice(0, 117).trimEnd()}...` : line;
}
var SAFE_MEMORY_SOURCE_REASONS = /* @__PURE__ */ new Set([
  "missing_event",
  "sha_mismatch",
  "fragment_mismatch",
  "source_part_mismatch",
  "non_user_source",
  "missing_text",
  "decision_replay_mismatch",
  "legacy_occurrence_ambiguous"
]);
var safeCordisSubReason = (value) => {
  if (typeof value !== "string") return null;
  if (value === "cordis_inactive_effect") return value;
  const m = /^(cordis_(?:missing_inject|missing_provide|inactive_service)):(.+)$/.exec(value);
  return m && SAFE_CORDIS_IDENT_RE.test(m[2]) ? value : null;
};
var SAFE_WINDOW_LOOKUP_REASONS = /* @__PURE__ */ new Set(["missing-resolver", "lookup-error", "missing-window"]);
var SAFE_WINDOW_LOOKUP_SOURCES = /* @__PURE__ */ new Set(["summary-capacity", "session-window"]);
var SAFE_WINDOW_LOOKUP_CODES = /* @__PURE__ */ new Set([
  "UNKNOWN",
  "OTHER",
  "UNKNOWN_MODEL",
  "MODEL_NOT_FOUND",
  "PROVIDER_NOT_FOUND",
  "NO_ADAPTER",
  "ADAPTER_NOT_FOUND",
  "RESOLVER_UNAVAILABLE",
  "UNSUPPORTED_MODEL",
  "INVALID_MODEL",
  "INVALID_PROVIDER",
  "RESOLVE_MODEL_INFO_TIMEOUT",
  "TIMEOUT",
  "ABORTED",
  "CANCELLED",
  "CORDIS_CONTEXT_ERROR",
  "SERVICE_UNAVAILABLE",
  "RATE_LIMITED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "BAD_GATEWAY",
  "GATEWAY_TIMEOUT",
  "NETWORK_ERROR",
  "FETCH_FAILED",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EAI_AGAIN",
  "EPIPE",
  "EACCES",
  "EPERM",
  "ENOENT",
  "EIO",
  "ERR_ABORTED",
  "ERR_INVALID_ARG_TYPE",
  "ERR_INVALID_URL",
  "ERR_HTTP_REQUEST_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_ABORTED"
]);
var SAFE_WINDOW_LOOKUP_ERROR_NAMES = /* @__PURE__ */ new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AggregateError",
  "InternalError",
  "SystemError",
  "AssertionError",
  "AbortError",
  "TimeoutError",
  "DOMException",
  "FetchError",
  "NetworkError",
  "HttpError",
  "LlmError",
  "ModelError",
  "AdapterError",
  "ProviderError",
  "CordisError",
  "ContextError"
]);
function sanitizeWindowLookupCode(rawCode, error) {
  const classifiedCode = error ? classifyRuntimeError(error)?.code : null;
  const safeClassified = typeof classifiedCode === "string" && SAFE_WINDOW_LOOKUP_CODES.has(classifiedCode) ? classifiedCode : null;
  if (typeof rawCode === "string") {
    const trimmed = rawCode.trim();
    if (trimmed) {
      if (hasSecretPrefix(trimmed) || containsSecretCredential(trimmed)) return "UNKNOWN";
      const upper = trimmed.toUpperCase();
      const matched = SAFE_WINDOW_LOOKUP_CODES.has(trimmed) ? trimmed : SAFE_WINDOW_LOOKUP_CODES.has(upper) ? upper : null;
      if (matched && matched !== "UNKNOWN") return matched;
      if (safeClassified) return safeClassified;
      return matched === "UNKNOWN" ? "UNKNOWN" : "OTHER";
    }
  }
  return safeClassified ?? "UNKNOWN";
}
function sanitizeWindowLookupErrorName(rawName) {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  if (!trimmed || hasSecretPrefix(trimmed) || containsSecretCredential(trimmed)) return null;
  return SAFE_WINDOW_LOOKUP_ERROR_NAMES.has(trimmed) ? trimmed : null;
}
function sanitizeWindowLookupFailure(value) {
  if (!value || typeof value !== "object") return null;
  const reason = typeof value.reason === "string" && SAFE_WINDOW_LOOKUP_REASONS.has(value.reason) ? value.reason : null;
  if (!reason) return null;
  let code = null;
  let name2 = null;
  if (reason === "lookup-error") {
    const rawCode = value.code ?? value.error?.failureCode ?? value.error?.code;
    code = sanitizeWindowLookupCode(rawCode, value.error);
    const rawName = value.name ?? value.error?.name;
    name2 = sanitizeWindowLookupErrorName(rawName);
  }
  const provider = safeRoute(value.provider);
  const model = safeRoute(value.model);
  const fallbackWindow = Number.isSafeInteger(value.fallbackWindow) && value.fallbackWindow > 0 ? value.fallbackWindow : null;
  const source = typeof value.source === "string" && SAFE_WINDOW_LOOKUP_SOURCES.has(value.source) ? value.source : null;
  const usedFallback = typeof value.usedFallback === "boolean" ? value.usedFallback : null;
  return {
    reason,
    code,
    name: name2,
    provider,
    model,
    fallbackWindow,
    source,
    usedFallback
  };
}
var safeMemorySourceReason = (value) => typeof value === "string" && SAFE_MEMORY_SOURCE_REASONS.has(value) ? value : null;
var SAFE_DIAG_STORAGE_TARGET_RE = /^[a-z0-9_-]+(?:\/[A-Za-z0-9._-]{1,64}){1,3}$/;
function safeStorageTarget(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\\/g, "/");
  if (!normalized || normalized.length > 120) return null;
  if (normalized.includes("..") || normalized.includes(":") || normalized.startsWith("/")) return null;
  return SAFE_DIAG_STORAGE_TARGET_RE.test(normalized) ? normalized : null;
}
function safeSyscall(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[a-z][a-z0-9_]{0,23}$/i.test(trimmed) ? trimmed : null;
}
function safeMemorySourceMeta(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out = {};
  if (Number.isSafeInteger(value.seq) && value.seq >= 0) out.seq = value.seq;
  if (typeof value.sourceKind === "string" && /^[a-z0-9_.:-]{1,48}$/i.test(value.sourceKind.trim())) {
    out.sourceKind = value.sourceKind.trim();
  }
  if (value.blockTypes && typeof value.blockTypes === "object" && !Array.isArray(value.blockTypes)) {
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
    const m = /^(\d{1,3})\./.exec(String(item ?? "").trim());
    if (m) nums.push(Number(m[1]));
  }
  return nums.length > 0 ? nums : null;
}
var safeRoute = (value) => typeof value === "string" && /^[A-Za-z0-9@][A-Za-z0-9._/@:+-]{0,199}$/.test(value) && !hasSecretPrefix(value) && !containsSecretCredential(value) ? value : null;
var TELEMETRY_BREAKDOWN_KEYS = Object.freeze([
  "proseBytes",
  "verbatimUserBytes",
  "reinjectBytes",
  "metadataBytes"
]);
function buildWindowBudgetStatus(spec) {
  if (!Number.isSafeInteger(spec?.workingWindow) || spec.workingWindow <= 0 || !Number.isSafeInteger(spec.thresholdTokens) || spec.thresholdTokens <= 0 || typeof spec.largeWindowSoftCapApplied !== "boolean") return {};
  const ratio2 = spec.effectiveMinimumReductionRatio ?? resolveEffectiveMinimumReductionRatio(spec.policy, spec);
  if (!Number.isFinite(ratio2) || ratio2 < 0 || ratio2 > 1) return {};
  return {
    workingWindow: spec.workingWindow,
    largeWindowSoftCapApplied: spec.largeWindowSoftCapApplied,
    thresholdTokens: spec.thresholdTokens,
    effectiveMinimumReductionRatio: ratio2
  };
}
var SAFE_THROW_SITES = /* @__PURE__ */ new Set(["budget-arith-exhausted", "continuation-preflight-budget"]);
var safeThrowSite = (value) => typeof value === "string" && SAFE_THROW_SITES.has(value) ? value : null;
function numbers(value) {
  const out = {};
  for (const key of numericKeys) if (value?.[key] === null || Number.isSafeInteger(value?.[key]) && value[key] >= 0) out[key] = value[key];
  return out;
}
var SAFE_CAPACITY_REASONS = /* @__PURE__ */ new Set(["reduction-target-not-met", "over-message-budget", "over-threshold"]);
var SAFE_ARCHIVE_FAILURE_STAGES = /* @__PURE__ */ new Set(["oversize", "attachments", "write"]);
var safeArchiveFailureStage = (value) => typeof value === "string" && SAFE_ARCHIVE_FAILURE_STAGES.has(value) ? value : null;
var ARCHIVE_CAUSE_FS_CODES = /* @__PURE__ */ new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "EBUSY",
  "ENOSPC",
  "EIO",
  "EROFS",
  "EMFILE",
  "ENOTDIR",
  "EISDIR"
]);
var SAFE_DETAIL_ERROR_CODES = /* @__PURE__ */ new Set([
  "UNKNOWN",
  "TRANSPORT",
  "STREAM_ERROR",
  "EMPTY_RESPONSE",
  "SERVER",
  "OVERLOADED",
  "RATE_LIMIT",
  "INVALID_REQUEST",
  "UNSUPPORTED_CONTENT",
  "ARCHIVE_FAILED",
  "ARCHIVE_OVERSIZE"
]);
function buildContributorFields(item) {
  if (!Number.isSafeInteger(item?.tokens) || item.tokens < 0) return {};
  const { category, tokens, seq } = item;
  if (["system-head", "tool-definitions", "unattributed-overhead"].includes(category)) {
    return { topRetainedContributor: { category, tokens } };
  }
  const nodes = ["user-message", "assistant-message", "assistant-tool-call", "tool-result", "checkpoint", "surface-node"];
  if (!nodes.includes(category) || !Number.isSafeInteger(seq) || seq < 0) return {};
  return { topRetainedContributor: { category, tokens, seq } };
}
function causes(error) {
  const rows = [], seen = /* @__PURE__ */ new Set();
  for (let e = error; e && rows.length < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    const rawStatus = e.status ?? e.statusCode ?? e.httpStatus ?? e.response?.status ?? e.failure?.status;
    const status = typeof rawStatus === "string" && /^\d{3}$/.test(rawStatus) ? Number(rawStatus) : rawStatus;
    const rawCode = safeCode(e.failureCode ?? e.code ?? e.failure?.code);
    const runtime = rawCode === "UNKNOWN" ? classifyRuntimeError(e) : null;
    const code = runtime?.code ?? rawCode;
    const subReason = safeCordisSubReason(runtime?.subReason) ?? safeMemorySourceReason(e.memorySourceReason);
    const pluginFrame = code === "UNKNOWN" || code === "CORDIS_CONTEXT_ERROR" ? extractPluginStackFrame(e.stack) : null;
    const inArchiveChain = error?.code === "ARCHIVE_FAILED" || rows.some((r) => r.code === "ARCHIVE_FAILED");
    const rawDetailMessage = typeof e.message === "string" && e.message ? e.message : typeof e.failure?.message === "string" && e.failure.message ? e.failure.message : safeErrorText(e, "") || null;
    const allowSafeDetail = SAFE_DETAIL_ERROR_CODES.has(code) || inArchiveChain && ARCHIVE_CAUSE_FS_CODES.has(code);
    const safeDetail = allowSafeDetail ? sanitizeUnknownDetail(rawDetailMessage) : null;
    const archiveFailureStage = safeArchiveFailureStage(e.archiveFailureStage);
    const wlf = sanitizeWindowLookupFailure(e.windowLookupFailure);
    const rowConstraintSourceKinds = (() => {
      const kinds = /* @__PURE__ */ new Set();
      if (Array.isArray(e.constraintSourceKinds)) {
        for (const k of e.constraintSourceKinds) {
          if (typeof k === "string" && k && k !== "user" && k !== "compact-checkpoint" && SAFE_SOURCE_KIND_RE.test(k)) {
            kinds.add(k);
          }
        }
      }
      if (typeof e.constraintSourceKind === "string" && e.constraintSourceKind && e.constraintSourceKind !== "user" && e.constraintSourceKind !== "compact-checkpoint" && SAFE_SOURCE_KIND_RE.test(e.constraintSourceKind)) {
        kinds.add(e.constraintSourceKind);
      }
      return [...kinds].slice(0, 16);
    })();
    rows.push({
      code,
      name: safeCode(e.name),
      ...subReason ? { subReason } : {},
      ...pluginFrame ? { pluginFrame } : {},
      ...safeDetail ? { safeDetail } : {},
      ...rowConstraintSourceKinds.length > 0 ? { nonUserSourceKinds: rowConstraintSourceKinds } : {},
      ...Number.isInteger(status) && status >= 100 && status <= 599 ? { httpStatus: status } : {},
      ...Number.isSafeInteger(e.timeoutMs) ? { timeoutMs: e.timeoutMs } : {},
      ...Number.isSafeInteger(e.contextWindow) && e.contextWindow >= 0 ? { contextWindow: e.contextWindow } : {},
      ...Number.isSafeInteger(e.reservedCompletionTokens) && e.reservedCompletionTokens >= 0 ? { reservedCompletionTokens: e.reservedCompletionTokens } : {},
      ...Number.isSafeInteger(e.retainTokens) && e.retainTokens >= 0 ? { retainTokens: e.retainTokens } : {},
      ...Number.isSafeInteger(e.thresholdTokens) && e.thresholdTokens >= 0 ? { thresholdTokens: e.thresholdTokens } : {},
      ...buildContributorFields(e.topRetainedContributor),
      ...safeThrowSite(e.throwSite) ? { throwSite: safeThrowSite(e.throwSite) } : {},
      ...Number.isSafeInteger(e.retainedTokens) && e.retainedTokens >= 0 ? { retainedTokens: e.retainedTokens } : {},
      ...Number.isSafeInteger(e.reductionTarget) && e.reductionTarget >= 0 ? { reductionTarget: e.reductionTarget } : {},
      ...Number.isSafeInteger(e.archivedTokens) && e.archivedTokens >= 0 ? { archivedTokens: e.archivedTokens } : {},
      ...Number.isSafeInteger(e.available) ? { available: e.available } : {},
      ...Number.isSafeInteger(e.measuredTokens) && e.measuredTokens >= 0 ? { measuredTokens: e.measuredTokens } : {},
      ...Number.isSafeInteger(e.targetTokens) && e.targetTokens >= 0 ? { targetTokens: e.targetTokens } : {},
      ...Number.isSafeInteger(e.messageBudgetTokens) && e.messageBudgetTokens >= 0 ? { messageBudgetTokens: e.messageBudgetTokens } : {},
      ...Number.isSafeInteger(e.retainedTailTokens) && e.retainedTailTokens >= 0 ? { retainedTailTokens: e.retainedTailTokens } : {},
      ...Number.isSafeInteger(e.committedChunks) && e.committedChunks >= 0 ? { committedChunks: e.committedChunks } : {},
      ...e.partialCommit === true ? { partialCommit: true } : {},
      ...e.userCancelled === true ? { userCancelled: true } : {},
      ...typeof e.retryable === "boolean" ? { retryable: e.retryable } : {},
      ...Number.isSafeInteger(e.remainingSeqsCount) && e.remainingSeqsCount >= 0 ? { remainingSeqsCount: e.remainingSeqsCount } : {},
      ...typeof e.causeCode === "string" && e.causeCode ? { causeCode: safeCode(e.causeCode) } : {},
      ...typeof e.minimumReductionRatio === "number" && Number.isFinite(e.minimumReductionRatio) && e.minimumReductionRatio >= 0 && e.minimumReductionRatio <= 1 ? { minimumReductionRatio: e.minimumReductionRatio } : {},
      ...typeof e.capacityReason === "string" && SAFE_CAPACITY_REASONS.has(e.capacityReason) ? { capacityReason: e.capacityReason } : {},
      ...e.localCapacityRejection === true ? { localCapacityRejection: true } : {},
      ...typeof e.zeroTextReasoning === "boolean" ? { zeroTextReasoning: e.zeroTextReasoning } : {},
      ...e.reasoningExhausted === true ? { reasoningExhausted: true } : {},
      ...Number.isSafeInteger(e.textChars) && e.textChars >= 0 ? { textChars: e.textChars } : {},
      ...Number.isSafeInteger(e.reasoningChars) && e.reasoningChars >= 0 ? { reasoningChars: e.reasoningChars } : {},
      ...Number.isSafeInteger(e.reasoningTokens) && e.reasoningTokens >= 0 ? { reasoningTokens: e.reasoningTokens } : {},
      ...Number.isSafeInteger(e.attemptedMaxTokens) && e.attemptedMaxTokens > 0 ? { attemptedMaxTokens: e.attemptedMaxTokens } : {},
      ...safeReasoningEffort(e.effectiveReasoningEffort) ? { effectiveReasoningEffort: safeReasoningEffort(e.effectiveReasoningEffort) } : {},
      ...wlf ? { windowLookupFailure: wlf } : {},
      ...safeSyscall(e.syscall) ? { syscall: safeSyscall(e.syscall) } : {},
      ...safeStorageTarget(e.storageTarget) ? { storageTarget: safeStorageTarget(e.storageTarget) } : {},
      ...archiveFailureStage ? { archiveFailureStage } : {},
      ...e.archiveOversize === true ? { archiveOversize: true } : {},
      ...Number.isSafeInteger(e.estimatedBytes) && e.estimatedBytes >= 0 ? { estimatedBytes: e.estimatedBytes } : {},
      ...Number.isSafeInteger(e.maxBytes) && e.maxBytes >= 0 ? { maxBytes: e.maxBytes } : {},
      ...safeMemorySourceMeta(e.memorySourceMeta) ? { memorySource: safeMemorySourceMeta(e.memorySourceMeta) } : {},
      ...Array.isArray(e.detectedHeadings) ? { detectedHeadingCount: e.detectedHeadings.length, ...safeDetectedHeadingNumbers(e.detectedHeadings) ? { detectedHeadingNumbers: safeDetectedHeadingNumbers(e.detectedHeadings) } : {} } : {},
      progress: numbers(e.diagnostics),
      continuation: numbers(e.continuationProgress),
      ...Array.isArray(e.failureCodes) ? { failureCodes: e.failureCodes.slice(0, 8).map(safeCode) } : {}
    });
  }
  return rows;
}
function errorChainMessages(error) {
  const parts = [], seen = /* @__PURE__ */ new Set();
  for (let e = error; e && parts.length < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (typeof e.message === "string" && e.message) parts.push(e.message);
  }
  return parts.join("\n");
}
function busyExplanation(error, locale = "bilingual") {
  const msg = errorChainMessages(error);
  if (/open\s+turn/i.test(msg)) {
    return pickLocale(
      locale,
      "\u5F53\u524D\u4F1A\u8BDD\u5B58\u5728\u672A\u7ED3\u675F\u7684\u5BF9\u8BDD\u56DE\u5408\uFF0C\u8BF7\u7B49\u5F85\u56DE\u590D\u5B8C\u6210\u540E\u518D\u8BD5\u3002",
      "This session has an open turn. Wait for the reply to finish and retry."
    );
  }
  if (/session\s+compaction\s+lock/i.test(msg)) {
    return pickLocale(
      locale,
      "\u68C0\u6D4B\u5230\u5F53\u524D\u4F1A\u8BDD\u5B58\u5728\u672A\u95ED\u5408\u7684\u538B\u7F29\u9501\uFF0C\u8BF7\u5148\u91CD\u65B0\u6253\u5F00\u4F1A\u8BDD\u6216\u91CD\u8BD5 /compact \u81EA\u52A8\u6062\u590D\u3002",
      "A stale compaction lock was found for this session. Reopen the session or retry /compact to recover."
    );
  }
  if (/already\s+in\s+progress|already\s+active\s+for\s+this\s+logical\s+session/i.test(msg)) {
    return pickLocale(
      locale,
      "\u5F53\u524D\u4F1A\u8BDD\u5DF2\u6709\u538B\u7F29\u6216\u8FC1\u79FB\u4EFB\u52A1\u6B63\u5728\u8FD0\u884C\uFF0C\u8BF7\u7B49\u5F85\u5B8C\u6210\u6216\u5728\u8FDB\u5EA6\u5361\u7247\u4E2D\u6682\u505C\u540E\u518D\u8BD5\u3002",
      "A compaction or migration task is already running in this session. Wait or pause it in the progress card."
    );
  }
  return pickLocale(
    locale,
    "\u5F53\u524D\u4F1A\u8BDD\u6B63\u5728\u5DE5\u4F5C\u6216\u5DF2\u6709\u538B\u7F29\u8FDB\u884C\u4E2D\uFF0C\u8BF7\u7A7A\u95F2\u540E\u518D\u8BD5\u3002",
    "This session is busy or compaction is already running. Retry once idle."
  );
}
var SAFE_SOURCE_KIND_RE = /^[A-Za-z0-9@._/:+-]{1,80}$/;
function collectNonUserSourceKinds(error) {
  const kinds = /* @__PURE__ */ new Set();
  const addKind = (val) => {
    if (typeof val !== "string" || !val || val === "user" || val === "compact-checkpoint") return;
    if (SAFE_SOURCE_KIND_RE.test(val) && kinds.size < 16) kinds.add(val);
  };
  const inspectEntry = (e) => {
    if (!e || typeof e !== "object") return;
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
    if (typeof e.message === "string") {
      const m = /\bsource=([A-Za-z0-9@._/:+-]{1,80})/.exec(e.message);
      if (m) addKind(m[1]);
    }
  };
  const seen = /* @__PURE__ */ new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    inspectEntry(e);
    if (Array.isArray(e.failures)) {
      for (const sub of e.failures) inspectEntry(sub);
    }
  }
  return [...kinds];
}
function extractConstraintMeta(error) {
  const seen = /* @__PURE__ */ new Set();
  let seq = null;
  let source = null;
  let reason = null;
  const SAFE_CONSTRAINT_REASON_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const nonUserSourceKinds = collectNonUserSourceKinds(error);
  const inspectOne = (e) => {
    if (!e || typeof e !== "object") return;
    if (seq === null && Number.isSafeInteger(e.constraintSeq) && e.constraintSeq >= 0) seq = e.constraintSeq;
    if (source === null && typeof e.constraintSourceKind === "string" && SAFE_SOURCE_KIND_RE.test(e.constraintSourceKind)) {
      source = e.constraintSourceKind;
    }
    if (reason === null && typeof e.constraintReason === "string" && SAFE_CONSTRAINT_REASON_RE.test(e.constraintReason)) {
      reason = e.constraintReason;
    }
    if ((seq === null || source === null || reason === null) && typeof e.message === "string") {
      const m = /\bseq=(\d+)\b(?:,\s*(?:source|reason)=([A-Za-z0-9@._/:+-]{1,80}))?/.exec(e.message);
      if (m) {
        if (seq === null && Number.isSafeInteger(Number(m[1]))) seq = Number(m[1]);
        if (source === null && m[2] && /\bsource=/.test(m[0])) source = m[2];
        if (reason === null && m[2] && /\breason=/.test(m[0]) && SAFE_CONSTRAINT_REASON_RE.test(m[2])) reason = m[2];
      }
      if (reason === null) {
        const rm6 = /\breason=([A-Za-z0-9_-]{1,64})\b/.exec(e.message);
        if (rm6) reason = rm6[1];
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
  const seen = /* @__PURE__ */ new Set();
  const inspect = (e) => {
    if (!e || typeof e !== "object") return null;
    let reason = e.constraintReason === "provenance" ? "provenance" : null;
    let line = typeof e.provenanceLine === "string" && e.provenanceLine.trim() ? e.provenanceLine.trim() : null;
    let kind = typeof e.provenanceKind === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(e.provenanceKind) ? e.provenanceKind : null;
    if (typeof e.message === "string") {
      const m = /\breason=provenance,\s*kind=([A-Za-z0-9_-]{1,64}),\s*line="([^"]*)"/.exec(e.message);
      if (m) {
        reason = "provenance";
        kind ??= m[1];
        if (!line && m[2]) line = m[2].trim();
      } else if (/\breason=provenance\b/i.test(e.message)) {
        reason = "provenance";
      }
    }
    return reason === "provenance" ? { kind: kind ?? "missing-source", line: line ?? "" } : null;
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
  const seen = /* @__PURE__ */ new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e.hookCancelled === true) return e;
  }
  return null;
}
function extractWindowLookupFailure(error) {
  const seen = /* @__PURE__ */ new Set();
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
  const seen = /* @__PURE__ */ new Set();
  for (let e = error; e && seen.size < 8 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e.localCapacityRejection === true) return true;
  }
  return false;
}
function formatWindowLookupDetail(wlf, locale = "bilingual") {
  if (!wlf) return "";
  const target = wlf.provider && wlf.model ? `${wlf.provider}/${wlf.model}` : null;
  const en = (() => {
    const reasonText = wlf.reason === "missing-resolver" ? `host missing resolveModelInfo (missing-resolver${target ? `, ${target}` : ""})` : wlf.reason === "missing-window" ? `model adapter (resolveModelInfo) returned no context window (missing-window${target ? `, ${target}` : ""})` : `model window lookup (resolveModelInfo) failed (code=${wlf.code ?? "UNKNOWN"}${wlf.name ? `, name=${wlf.name}` : ""}${target ? `, ${target}` : ""})`;
    if (wlf.usedFallback !== false && Number.isSafeInteger(wlf.fallbackWindow)) {
      return `${reasonText}; fell back to windowFallback=${wlf.fallbackWindow}`;
    }
    if (wlf.usedFallback !== false) {
      return `${reasonText}; fell back to windowFallback`;
    }
    return reasonText;
  })();
  const zh = (() => {
    const reasonText = wlf.reason === "missing-resolver" ? `\u5BBF\u4E3B\u672A\u63D0\u4F9B\u6A21\u578B\u7A97\u53E3\u67E5\u8BE2\u63A5\u53E3\uFF08resolveModelInfo \u7F3A\u5931 / missing-resolver${target ? `\uFF0C${target}` : ""}\uFF09` : wlf.reason === "missing-window" ? `\u6A21\u578B\u9002\u914D\u5668\uFF08resolveModelInfo\uFF09\u672A\u8FD4\u56DE\u4E0A\u4E0B\u6587\u7A97\u53E3\u5B57\u6BB5\uFF08missing-window${target ? `\uFF0C${target}` : ""}\uFF09` : `\u6A21\u578B\u7A97\u53E3\u67E5\u8BE2\uFF08resolveModelInfo\uFF09\u5931\u8D25\uFF08code=${wlf.code ?? "UNKNOWN"}${wlf.name ? `\uFF0Cname=${wlf.name}` : ""}${target ? `\uFF0C${target}` : ""}\uFF09`;
    if (wlf.usedFallback !== false && Number.isSafeInteger(wlf.fallbackWindow)) {
      return `${reasonText}\uFF0C\u5DF2\u56DE\u9000\u5230 windowFallback=${wlf.fallbackWindow}`;
    }
    if (wlf.usedFallback !== false) {
      return `${reasonText}\uFF0C\u5DF2\u56DE\u9000\u5230 windowFallback`;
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
    const rChars = Number.isSafeInteger(c.reasoningChars) ? c.reasoningChars : Number.isSafeInteger(c.progress?.reasoningChars) ? c.progress.reasoningChars : 0;
    const rTokens = Number.isSafeInteger(c.reasoningTokens) ? c.reasoningTokens : Number.isSafeInteger(c.progress?.reasoningTokens) ? c.progress.reasoningTokens : 0;
    const tChars = Number.isSafeInteger(c.textChars) ? c.textChars : Number.isSafeInteger(c.progress?.textChars) ? c.progress.textChars : null;
    if (c.reasoningExhausted === true || c.zeroTextReasoning === true && tChars === 0 && (rChars >= 4e3 || rTokens >= 1024)) {
      return {
        reasoningChars: rChars,
        reasoningTokens: rTokens,
        attemptedMaxTokens: c.attemptedMaxTokens ?? c.progress?.attemptedMaxTokens ?? null,
        effort: c.effectiveReasoningEffort ?? null,
        attemptCount: attemptsList.length
      };
    }
  }
  for (let i = attemptsList.length - 1; i >= 0; i -= 1) {
    const a = attemptsList[i];
    if (!a) continue;
    const rChars = Number.isSafeInteger(a.progress?.reasoningChars) ? a.progress.reasoningChars : 0;
    const rTokens = Number.isSafeInteger(a.usage?.reasoningTokens) ? a.usage.reasoningTokens : Number.isSafeInteger(a.progress?.reasoningTokens) ? a.progress.reasoningTokens : 0;
    const tChars = Number.isSafeInteger(a.progress?.textChars) ? a.progress.textChars : null;
    if ((a.zeroTextReasoning === true || tChars === 0) && (rChars >= 4e3 || rTokens >= 1024)) {
      return {
        reasoningChars: rChars,
        reasoningTokens: rTokens,
        attemptedMaxTokens: a.maxTokens ?? a.progress?.attemptedMaxTokens ?? null,
        effort: a.effort ?? null,
        attemptCount: attemptsList.length
      };
    }
  }
  return null;
}
function serviceFailureText(causeRows, locale = "bilingual") {
  const status = causeRows.findLast((x) => x.httpStatus)?.httpStatus;
  const quota = /^(?:QUOTA|QUOTA_EXCEEDED|ACCOUNT_QUOTA|INSUFFICIENT_QUOTA|PAYMENT_REQUIRED)$/i;
  const limited = /^(?:RATE_LIMIT|RATE_LIMITED|RATE_LIMIT_EXCEEDED|TOO_MANY_REQUESTS)$/i;
  const serverErr = /^(?:SERVER|SERVER_ERROR|SERVICE_UNAVAILABLE|BAD_GATEWAY|GATEWAY_TIMEOUT|OVERLOADED|HTTP_5\d\d)$/i;
  const timeoutCode = /^(?:TIMEOUT|ETIMEDOUT|SUMMARY_TIMEOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/i;
  const networkCode = /^(?:NETWORK|NETWORK_ERROR|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|FETCH_FAILED|UND_ERR_SOCKET)$/i;
  const denied = /AUTH|CREDENTIAL|PERMISSION/;
  const serviceCode = causeRows.findLast(
    (x) => quota.test(x.code) || limited.test(x.code) || serverErr.test(x.code) || timeoutCode.test(x.code) || networkCode.test(x.code) || denied.test(x.code)
  )?.code ?? causeRows.findLast((x) => x.failureCodes?.length)?.failureCodes.at(-1);
  if (status === 402 || quota.test(serviceCode)) {
    return pickLocale(
      locale,
      `\u6458\u8981\u670D\u52A1\u989D\u5EA6\u6216\u4F59\u989D\u4E0D\u8DB3\uFF08${status ?? 402}/QUOTA\uFF09\uFF0C\u8BF7\u68C0\u67E5\u8BA1\u8D39\u989D\u5EA6\u6216\u66F4\u6362\u6458\u8981\u6A21\u578B\u3002`,
      `Summary service quota or balance exhausted (${status ?? 402}/QUOTA). Check billing quota or switch summary model.`
    );
  }
  if (status === 401 || status === 403 || denied.test(serviceCode)) {
    return pickLocale(
      locale,
      `\u6458\u8981\u670D\u52A1\u62D2\u7EDD\u8BBF\u95EE\uFF08${status ?? serviceCode}\uFF09\uFF0C\u8BF7\u68C0\u67E5\u51ED\u636E\u6216\u6743\u9650\u3002`,
      `Summary service rejected credentials or permissions (${status ?? serviceCode}). Check API key and access scope.`
    );
  }
  if (status === 429 || limited.test(serviceCode)) {
    return pickLocale(
      locale,
      "\u6458\u8981\u670D\u52A1\u89E6\u53D1\u9650\u6D41\uFF08429/RATE_LIMIT\uFF09\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u6216\u964D\u4F4E\u6458\u8981\u5E76\u53D1\u6570\u3002",
      "Summary service rate-limited (429/RATE_LIMITED). Retry later or lower summary concurrency."
    );
  }
  if (status === 503 || typeof status === "number" && status >= 500 && status <= 599 || serverErr.test(serviceCode)) {
    const label = serviceCode && /^HTTP_5\d\d$/i.test(serviceCode) ? serviceCode : status ?? serviceCode ?? 503;
    const codeTag = String(label).toUpperCase() === "SERVER" ? "SERVER" : `${label}/SERVER`;
    return pickLocale(
      locale,
      `\u6458\u8981\u670D\u52A1\u6682\u65F6\u4E0D\u53EF\u7528\uFF08${codeTag}\uFF09\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u6216\u5207\u6362\u6458\u8981\u6A21\u578B\u3002`,
      `Summary service temporarily unavailable (${codeTag}). Retry later or switch summary model.`
    );
  }
  if (timeoutCode.test(serviceCode)) {
    return pickLocale(
      locale,
      `\u6458\u8981\u670D\u52A1\u8FDE\u63A5\u6216\u54CD\u5E94\u8D85\u65F6\uFF08${serviceCode}\uFF09\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u6216\u68C0\u67E5\u8D85\u65F6\u8BBE\u7F6E\u4E0E\u6458\u8981\u6A21\u578B\u5EF6\u8FDF\u3002`,
      `Summary request timed out (${serviceCode}). Retry later or check summaryTimeoutMs / model latency.`
    );
  }
  if (networkCode.test(serviceCode)) {
    return pickLocale(
      locale,
      `\u6458\u8981\u670D\u52A1\u7F51\u7EDC\u5F02\u5E38\uFF08${serviceCode}\uFF09\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u8FDE\u63A5\u6216\u4EE3\u7406\u914D\u7F6E\u540E\u91CD\u8BD5\u3002`,
      `Network error contacting summary service (${serviceCode}). Check connectivity/proxy and retry.`
    );
  }
  return null;
}
function buildRetentionAdvice({ topRetainedContributor: item, thresholdTokens, retainedTokens }, locale = "bilingual") {
  const seq = item?.seq === void 0 ? "" : ", seq=" + item.seq;
  const en = (() => {
    const detail = item ? `Largest retained item: ${item.category}${seq} (~${item.tokens} tokens). ` : "";
    if (Number.isSafeInteger(thresholdTokens) && retainedTokens >= thresholdTokens - 1) {
      return detail + "Retained region already fills threshold-1; lowering minimumReductionRatio alone cannot help. Review retained items, try /compact --all, or start a new session.";
    }
    return detail + "Lower minimumReductionRatio or retainRatio in Settings \u2192 Context Compaction (Weave), or run /compact --all.";
  })();
  const zh = (() => {
    const detail = item ? "\u6700\u5927\u4FDD\u7559\u9879\u4E3A " + item.category + seq + "\uFF0C\u7EA6 " + item.tokens + " tokens\u3002" : "";
    if (Number.isSafeInteger(thresholdTokens) && retainedTokens >= thresholdTokens - 1) {
      return detail + "\u4FDD\u7559\u533A\u5DF2\u8FBE\u9608\u503C\u51CF\u4E00\uFF0C\u4EC5\u8C03\u5C0F minimumReductionRatio \u65E0\u6CD5\u89E3\u51B3\u5F53\u524D\u9009\u533A\u3002\u8BF7\u68C0\u67E5\u8D85\u5927\u4FDD\u7559\u9879\uFF0C\u8003\u8651 /compact --all \u6216\u65B0\u4F1A\u8BDD\u3002";
    }
    return detail + "\u5EFA\u8BAE\u5728\u300C\u8BBE\u7F6E \u2192 \u4E0A\u4E0B\u6587\u538B\u7F29\u300D\u9002\u5F53\u8C03\u5C0F minimumReductionRatio \u6216 retainRatio\uFF0C\u6216\u5728\u5FC5\u8981\u65F6\u6267\u884C /compact --all \u540E\u91CD\u8BD5\u3002";
  })();
  return pickLocale(locale, zh, en);
}
function failureExplanation(error, scopeWindowLookupFailure = null, scopeAttempts = null, options = {}) {
  const locale = resolveMessageLocale({ locale: options?.locale });
  const causeRows = causes(error);
  const codes = causeRows.flatMap((x) => [x.code, ...x.failureCodes ?? []]);
  if (codes.includes("RECOVERY_REQUIRED") || causeRows.some((row) => row.causeCode === "RECOVERY_REQUIRED")) {
    return pickLocale(
      locale,
      "\u538B\u7F29\u672A\u80FD\u6B63\u5E38\u63D0\u4EA4\u6216\u4FDD\u5B58\uFF08RECOVERY_REQUIRED\uFF09\u3002\u8BF7\u4FDD\u7559\u6062\u590D\u8BB0\u5F55\uFF0C\u5148\u91CD\u8F7D DSH \u5E76\u91CD\u65B0\u6253\u5F00\u539F\u4F1A\u8BDD\uFF0C\u7B49\u5F85\u6062\u590D\u5B8C\u6210\u3002\u82E5\u4ECD\u63D0\u793A\u6062\u590D\u5931\u8D25\uFF0C\u8BF7\u6682\u505C\u91CD\u8BD5\u3002",
      "Recovery required (RECOVERY_REQUIRED). Keep the recovery journal, reload DSH, reopen this session, and wait for recovery to finish before retrying."
    );
  }
  const hookCancel = findHookCancellation(error);
  if (hookCancel) {
    const detail = redactCredentials(String(hookCancel.hookReason ?? hookCancel.message ?? "")).replace(/^compaction cancelled by weave\/pre-compact hook:\s*/i, "").trim();
    return pickLocale(
      locale,
      `\u672C\u6B21\u538B\u7F29\u5DF2\u88AB\u63D2\u4EF6\u94A9\u5B50\uFF08weave/pre-compact\uFF09\u53D6\u6D88\u3002${detail}`,
      `Compaction cancelled by weave/pre-compact hook.${detail ? " " + detail : ""}`
    );
  }
  const budget = continuationBudgetText(error, { locale });
  if (budget) return budget;
  const code = codes.find((x) => !["UNKNOWN", "summary", "commit", "persistence", "SUMMARY_ALL_FAILED", "COMPACTION_AUTOMATIC_BLOCKED", "COMPACTION_CAPACITY_BLOCKED"].includes(x)) ?? codes[0] ?? "UNKNOWN";
  const cancelled = causeRows.some((row) => row.userCancelled) || error?.name === "AbortError" || ["cancelled", "ABORTED", "CANCELLED"].includes(error?.code);
  if (error?.compactionStage === "commit" || ["commit", "persistence"].includes(error?.code) || cancelled && error?.partialCommit) {
    const partialRow = causeRows.find((x) => x.partialCommit === true || Number.isSafeInteger(x.committedChunks) && x.committedChunks > 0);
    const isPartialCommit = error?.partialCommit === true || causeRows.some((x) => x.partialCommit === true);
    const committedChunks = Number.isSafeInteger(error?.committedChunks) ? error.committedChunks : Number.isSafeInteger(partialRow?.committedChunks) ? partialRow.committedChunks : 0;
    const remainingSeqsCount = Number.isSafeInteger(error?.remainingSeqsCount) ? error.remainingSeqsCount : Number.isSafeInteger(partialRow?.remainingSeqsCount) ? partialRow.remainingSeqsCount : null;
    const retryableFlag = typeof error?.retryable === "boolean" ? error.retryable : causeRows.find((x) => typeof x.retryable === "boolean")?.retryable;
    if (isPartialCommit && committedChunks > 0 && retryableFlag !== false) {
      const en = (() => {
        const remText = Number.isSafeInteger(remainingSeqsCount) && remainingSeqsCount > 0 ? ` (${remainingSeqsCount} remaining)` : "";
        const reason = cancelled ? "Compaction was cancelled." : serviceFailureText(causeRows, "en") ?? `Interrupted (${code}).`;
        const next = remainingSeqsCount === 0 ? "Check compaction status; no pending messages remain." : "Check status and run /compact resume.";
        return `Committed ${committedChunks} checkpoint(s)${remText}. ${reason} ${next}`;
      })();
      const zh = (() => {
        const remText = Number.isSafeInteger(remainingSeqsCount) && remainingSeqsCount > 0 ? `\uFF0C\u5269\u4F59 ${remainingSeqsCount} \u6761\u5F85\u7EE7\u7EED` : "";
        const reason = cancelled ? "\u672C\u6B21\u538B\u7F29\u5DF2\u53D6\u6D88\u3002" : serviceFailureText(causeRows, "zh") ?? `\u672C\u6B21\u538B\u7F29\u4E2D\u65AD\uFF08${code}\uFF09\u3002`;
        const next = remainingSeqsCount === 0 ? "\u8BF7\u5148\u68C0\u67E5\u538B\u7F29\u72B6\u6001\uFF0C\u5F53\u524D\u672A\u8BB0\u5F55\u5F85\u7EED\u538B\u7684\u6D88\u606F\u3002" : "\u8BF7\u5148\u68C0\u67E5\u538B\u7F29\u72B6\u6001\uFF0C\u82E5\u6709\u53EF\u7528\u65AD\u70B9\uFF0C\u53EF\u70B9\u51FB\u300C\u7EE7\u7EED\u538B\u7F29\u300D\u6216\u6267\u884C /compact resume\u3002";
        return `\u5DF2\u5B89\u5168\u63D0\u4EA4 ${committedChunks} \u6BB5\u538B\u7F29\u68C0\u67E5\u70B9${remText}\u3002${reason}${next}`;
      })();
      return pickLocale(locale, zh, en);
    }
    return pickLocale(
      locale,
      `\u538B\u7F29\u672A\u80FD\u6B63\u5E38\u63D0\u4EA4\u6216\u4FDD\u5B58\uFF08${code}\uFF09\u3002\u90E8\u5206\u6B65\u9AA4\u53EF\u80FD\u5DF2\u5B8C\u6210\uFF0C\u8BF7\u5148\u68C0\u67E5\u4FDD\u7559\u7684\u6062\u590D\u8BB0\u5F55\uFF0C\u518D\u51B3\u5B9A\u662F\u5426\u91CD\u8BD5\u3002`,
      `Compaction could not be committed or saved (${code}). Inspect the recovery record before retrying.`
    );
  }
  if (cancelled) {
    return pickLocale(
      locale,
      "\u672C\u6B21\u538B\u7F29\u5DF2\u53D6\u6D88\u3002\u8BF7\u5148\u68C0\u67E5\u538B\u7F29\u72B6\u6001\uFF0C\u82E5\u6709\u53EF\u7528\u65AD\u70B9\uFF0C\u53EF\u6267\u884C /compact resume\u3002",
      "Compaction cancelled. Check for a resumable checkpoint and run /compact resume if available."
    );
  }
  const serviceFailure = serviceFailureText(causeRows, locale);
  if (serviceFailure && (causeRows.some((row) => row.code === "SUMMARY_ALL_FAILED") || /^(?:QUOTA|QUOTA_EXCEEDED|RATE_LIMITED|TIMEOUT|NETWORK|SERVER)$/i.test(code))) {
    return serviceFailure;
  }
  if (code === "SUMMARY_TOOL_CALL" || codes.includes("SUMMARY_TOOL_CALL")) {
    return pickLocale(
      locale,
      "\u6458\u8981\u6A21\u578B\u5728\u672A\u8F93\u51FA\u6B63\u6587\u7684\u60C5\u51B5\u4E0B\u53D1\u8D77\u4E86\u5DE5\u5177\u8C03\u7528\uFF08SUMMARY_TOOL_CALL\uFF09\uFF0C\u672A\u63D0\u4EA4\u6458\u8981\uFF0C\u539F\u4E0A\u4E0B\u6587\u4ECD\u4FDD\u7559\u3002\u8BF7\u91CD\u8BD5\u6216\u5207\u6362\u66F4\u9075\u5FAA\u6458\u8981\u6307\u4EE4\u7684\u6458\u8981\u6A21\u578B\u3002",
      "Summary model issued a tool call without summary text (SUMMARY_TOOL_CALL); original context retained. Retry or switch summary model."
    );
  }
  const reasoningExhausted = findZeroTextReasoningExhaustion(error, causeRows, scopeAttempts);
  if (reasoningExhausted) {
    const enParts = [];
    const zhParts = [];
    if (reasoningExhausted.reasoningChars > 0) {
      zhParts.push(`thinking\u2248${reasoningExhausted.reasoningChars} \u5B57\u7B26`);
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
    const zhStats = zhParts.length > 0 ? `\uFF08${zhParts.join("\uFF0C")}\uFF0C\u6B63\u6587\u8F93\u51FA 0 \u5B57\u7B26\uFF09` : "\uFF08\u6B63\u6587\u8F93\u51FA 0 \u5B57\u7B26\uFF09";
    const enStats = enParts.length > 0 ? ` (${enParts.join(", ")}, 0 text chars)` : " (0 text chars)";
    return pickLocale(
      locale,
      `\u6458\u8981\u6A21\u578B\u5C06\u989D\u5EA6\u8017\u5C3D\u5728\u5185\u90E8\u63A8\u7406\u800C\u672A\u80FD\u4EA7\u51FA\u6B63\u6587${zhStats}\uFF08${code}\uFF09\uFF0C\u539F\u4E0A\u4E0B\u6587\u4ECD\u4FDD\u7559\u3002\u5EFA\u8BAE\u5C06 summaryReasoningEffort \u8C03\u4E3A none \u6216 low\u3001\u68C0\u67E5 maxTokens \u4E0A\u9650\uFF0C\u6216\u66F4\u6362\u6458\u8981\u6A21\u578B\u540E\u91CD\u8BD5\u3002`,
      `Summary model exhausted output budget on reasoning without text${enStats} (${code}); original context retained. Set summaryReasoningEffort to none/low, check maxTokens, or switch summary model.`
    );
  }
  const timeout = summaryTimeoutText(error, { locale });
  if (timeout) return timeout;
  if (codes.some((c) => /^(?:TIMEOUT|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(c))) {
    return pickLocale(
      locale,
      `\u6458\u8981\u670D\u52A1\u8FDE\u63A5\u6216\u54CD\u5E94\u8D85\u65F6\uFF08${code}\uFF09\uFF0C\u672C\u6B21\u538B\u7F29\u672A\u5B8C\u6210\u3002\u8BF7\u67E5\u770B\u8BCA\u65AD\u4E2D\u7684\u5C1D\u8BD5\u6B21\u6570\u548C\u7528\u91CF\u3002`,
      `Summary service timed out (${code}). Retry later or check attempts and usage in diagnostics.`
    );
  }
  if (serviceFailure) return serviceFailure;
  if (code === "COMPACTION_INVALID_BUDGET" || codes.includes("COMPACTION_INVALID_BUDGET")) {
    const c = causes(error).find((x) => x.code === "COMPACTION_INVALID_BUDGET") ?? causes(error)[0];
    const parts = ["COMPACTION_INVALID_BUDGET"];
    if (Number.isSafeInteger(c?.contextWindow)) parts.push(`contextWindow=${c.contextWindow}`);
    if (Number.isSafeInteger(c?.reservedCompletionTokens)) parts.push(`reservedCompletionTokens=${c.reservedCompletionTokens}`);
    return pickLocale(
      locale,
      `\u4E0A\u4E0B\u6587\u7A97\u53E3\u6D88\u606F\u9884\u7B97\u4E0D\u8DB3\uFF08${parts.join("\uFF0C")}\uFF09\uFF1A\u6263\u9664\u9884\u7559 maxTokens \u540E\u53EF\u7528\u9884\u7B97 <= 0\u3002\u8BF7\u68C0\u67E5 contextWindow\u3001maxTokens\u3001windowProviderMap \u6216 windowFallback \u914D\u7F6E\u3002`,
      `Invalid compaction budget (${parts.join(", ")}): message budget after reserving maxTokens is <= 0. Check contextWindow, maxTokens, windowProviderMap, or windowFallback.`
    );
  }
  if (code === "COMPACTION_RETAIN_EXCEEDS_THRESHOLD" || codes.includes("COMPACTION_RETAIN_EXCEEDS_THRESHOLD")) {
    const c = causes(error).find((x) => x.code === "COMPACTION_RETAIN_EXCEEDS_THRESHOLD") ?? causes(error)[0];
    const parts = ["COMPACTION_RETAIN_EXCEEDS_THRESHOLD"];
    if (Number.isSafeInteger(c?.retainTokens)) parts.push(`retainTokens=${c.retainTokens}`);
    if (Number.isSafeInteger(c?.thresholdTokens)) parts.push(`thresholdTokens=${c.thresholdTokens}`);
    if (Number.isSafeInteger(c?.contextWindow)) parts.push(`contextWindow=${c.contextWindow}`);
    if (Number.isSafeInteger(c?.reservedCompletionTokens)) parts.push(`reservedCompletionTokens=${c.reservedCompletionTokens}`);
    return pickLocale(
      locale,
      `\u538B\u7F29\u4FDD\u7559\u9884\u7B97\u5927\u4E8E\u6216\u7B49\u4E8E\u89E6\u53D1\u9608\u503C\uFF08${parts.join("\uFF0C")}\uFF09\u3002\u8BF7\u8C03\u4F4E retainTokens / retainRatio\uFF0C\u6216\u8C03\u9AD8 thresholdRatio / contextWindow\u3002`,
      `Retain budget >= compaction threshold (${parts.join(", ")}). Lower retainTokens/retainRatio, or raise thresholdRatio/contextWindow.`
    );
  }
  const wlf = extractWindowLookupFailure(error) ?? sanitizeWindowLookupFailure(scopeWindowLookupFailure);
  const localCap = hasLocalCapacityRejection(error);
  if (code === "CONTEXT_WINDOW_EXCEEDED" || codes.includes("CONTEXT_WINDOW_EXCEEDED")) {
    if (localCap && wlf && wlf.usedFallback !== false) {
      return pickLocale(
        locale,
        `\u672C\u5730\u5BB9\u91CF\u9884\u68C0\u62D2\u8F7D\uFF08CONTEXT_WINDOW_EXCEEDED\uFF0ClocalCapacityRejection\uFF09\u3002${formatWindowLookupDetail(wlf, "zh")}\u3002\u8BF7\u5728 windowProviderMap \u6216 windowFallback \u6307\u5B9A\u51C6\u786E\u7A97\u53E3\u540E\u91CD\u8BD5\u3002`,
        `Local capacity preflight rejected request (CONTEXT_WINDOW_EXCEEDED, localCapacityRejection). ${formatWindowLookupDetail(wlf, "en")}. Set windowProviderMap or windowFallback and retry.`
      );
    }
    if (localCap) {
      return pickLocale(
        locale,
        "\u672C\u5730\u5BB9\u91CF\u9884\u68C0\u62D2\u8F7D\uFF08CONTEXT_WINDOW_EXCEEDED\uFF0ClocalCapacityRejection\uFF09\uFF1A\u6458\u8981\u8BF7\u6C42\u8D85\u51FA\u53EF\u7528\u4E0A\u4E0B\u6587\u7A97\u53E3\u4E0E\u9884\u7559\u9884\u7B97\u3002\u8BF7\u7F29\u5C0F\u8DE8\u5EA6\u6216\u68C0\u67E5\u7A97\u53E3\u914D\u7F6E\u3002",
        "Local capacity preflight rejected request (CONTEXT_WINDOW_EXCEEDED, localCapacityRejection): summary request exceeds context window minus reserved output. Shrink the span or check window settings."
      );
    }
    if (wlf && wlf.usedFallback !== false) {
      return pickLocale(
        locale,
        `\u6A21\u578B\u4E0A\u4E0B\u6587\u7A97\u53E3\u8D85\u9650\uFF08CONTEXT_WINDOW_EXCEEDED\uFF09\u3002\u8BF7\u5728\u300C\u8BBE\u7F6E \u2192 \u4E0A\u4E0B\u6587\u538B\u7F29 \u2192 \u7A97\u53E3\u4E0E\u5BB9\u91CF\u63A7\u5236\u300D\u6216 windowProviderMap / windowFallback \u8986\u76D6\u3002\u8BE6\u60C5\uFF1A${formatWindowLookupDetail(wlf, "zh")}\u3002`,
        `Context window exceeded (CONTEXT_WINDOW_EXCEEDED). Override windowProviderMap or windowFallback in Settings \u2192 Window & capacity control. Details: ${formatWindowLookupDetail(wlf, "en")}.`
      );
    }
    return pickLocale(
      locale,
      "\u6A21\u578B\u4E0A\u4E0B\u6587\u7A97\u53E3\u8D85\u9650\uFF08CONTEXT_WINDOW_EXCEEDED\uFF09\u3002\u8BF7\u7F29\u5C0F\u5355\u6279\u8DE8\u5EA6\u6216\u68C0\u67E5\u6A21\u578B\u7A97\u53E3\u4E0E maxTokens \u914D\u7F6E\u3002",
      "Context window exceeded (CONTEXT_WINDOW_EXCEEDED). Shrink the span or check the model context window and maxTokens."
    );
  }
  if (code === "BREAKER_BLOCK_POLICY" || codes.includes("BREAKER_BLOCK_POLICY")) {
    return pickLocale(
      locale,
      "\u5F53\u524D\u7194\u65AD\u7B56\u7565\u4E3A\u4E25\u683C\u963B\u65AD\uFF08BREAKER_BLOCK_POLICY\uFF09\uFF0C\u5DF2\u7981\u6B62\u7ED5\u8FC7\u6216\u8DF3\u8FC7\u538B\u7F29\u3002\u8BF7\u6392\u67E5\u539F\u56E0\u540E\u6267\u884C /compact reset\u3002",
      "Circuit breaker is in block mode (BREAKER_BLOCK_POLICY); bypassing or skipping compaction is disabled. Check diagnostics or run /compact reset after fixing the cause."
    );
  }
  if (code === "COMPACTION_STOPPED" || codes.includes("COMPACTION_STOPPED")) {
    return pickLocale(
      locale,
      "\u81EA\u52A8\u538B\u7F29\u5DF2\u89E6\u53D1\u7194\u65AD\u6682\u505C\uFF08COMPACTION_STOPPED\uFF09\u3002\u8BF7\u67E5\u770B\u8BCA\u65AD\u6392\u67E5\u539F\u56E0\uFF0C\u4FEE\u590D\u540E\u6267\u884C /compact reset\uFF08\u82E5\u7B56\u7565\u5141\u8BB8\u4E5F\u53EF\u6267\u884C /compact skip-once \u5355\u6B21\u8DF3\u8FC7\u8F6F\u538B\u529B\u538B\u7F29\uFF09\u3002",
      "Automatic compaction is paused by the circuit breaker (COMPACTION_STOPPED). Review diagnostics, fix the issue, and run /compact reset (or use /compact skip-once if allowed)."
    );
  }
  if ((code === "SUMMARY_GROUP_TOO_LARGE" || code === "COMPACTION_REQUEST_BUDGET_EXCEEDED") && wlf && wlf.usedFallback !== false) {
    return pickLocale(
      locale,
      `\u672C\u5730\u5BB9\u91CF\u9884\u7B97\u4E0D\u8DB3\uFF08${code}\uFF09\uFF1A\u8BF7\u5728 windowProviderMap / windowFallback \u6307\u5B9A\u6B63\u786E\u7A97\u53E3\u3002\u8BE6\u60C5\uFF1A${formatWindowLookupDetail(wlf, "zh")}\u3002`,
      `Local capacity budget exceeded (${code}). Configure windowProviderMap / windowFallback in Settings \u2192 Window & capacity control. Details: ${formatWindowLookupDetail(wlf, "en")}.`
    );
  }
  if (code === "COMPACTION_REQUEST_BUDGET_EXCEEDED" || codes.includes("COMPACTION_REQUEST_BUDGET_EXCEEDED")) {
    return pickLocale(
      locale,
      "\u4E0A\u4E0B\u6587\u5DF2\u8D85\u51FA\u6D88\u606F\u786C\u9884\u7B97\uFF08COMPACTION_REQUEST_BUDGET_EXCEEDED\uFF09\uFF0C\u65E0\u6CD5\u76F4\u63A5\u53D1\u9001\u3002\u8BF7\u5148\u538B\u7F29\u5386\u53F2\u3001\u8C03\u4F4E\u4FDD\u7559\u9884\u7B97\uFF0C\u6216\u68C0\u67E5 windowProviderMap \u4E0E maxTokens \u914D\u7F6E\u3002",
      "Context exceeds the hard message budget (COMPACTION_REQUEST_BUDGET_EXCEEDED). Compact history first, lower retained tokens, or check windowProviderMap / maxTokens."
    );
  }
  const allCauses = causes(error);
  if (code === "COMPACTION_CAPACITY_BLOCKED" || code === "COMPACTION_AUTOMATIC_BLOCKED" && codes.includes("COMPACTION_CAPACITY_BLOCKED")) {
    const hasCapMeta = (x) => Number.isSafeInteger(x?.measuredTokens) || Number.isSafeInteger(x?.targetTokens) || Number.isSafeInteger(x?.messageBudgetTokens) || Boolean(x?.capacityReason);
    const cap = allCauses.find((x) => x.code === "COMPACTION_CAPACITY_BLOCKED" && hasCapMeta(x)) ?? allCauses.find(hasCapMeta) ?? allCauses.find((x) => x.code === "COMPACTION_CAPACITY_BLOCKED") ?? allCauses[0];
    const details = [];
    const enDetails = [];
    if (Number.isSafeInteger(cap?.measuredTokens)) {
      details.push(`\u5F53\u524D\u7EA6 ${cap.measuredTokens} tokens`);
      enDetails.push(`current ~${cap.measuredTokens} tokens`);
    }
    if (Number.isSafeInteger(cap?.targetTokens)) {
      details.push(`\u76EE\u6807 <= ${cap.targetTokens} tokens`);
      enDetails.push(`target <= ${cap.targetTokens} tokens`);
    }
    if (cap?.capacityReason === "over-message-budget" && Number.isSafeInteger(cap?.messageBudgetTokens)) {
      details.push(`\u6D88\u606F\u786C\u9884\u7B97 ${cap.messageBudgetTokens} tokens`);
      enDetails.push(`message budget ${cap.messageBudgetTokens} tokens`);
    } else if (Number.isSafeInteger(cap?.thresholdTokens) && (cap?.capacityReason === "over-threshold" || !Number.isSafeInteger(cap?.targetTokens))) {
      details.push(`\u89E6\u53D1\u7EBF ${cap.thresholdTokens} tokens`);
      enDetails.push(`threshold ${cap.thresholdTokens} tokens`);
    }
    const isOverTail = Number.isSafeInteger(cap?.retainedTailTokens) && Number.isSafeInteger(cap?.retainTokens) && cap.retainTokens > 0 && cap.retainedTailTokens > cap.retainTokens * 1.5;
    if (Number.isSafeInteger(cap?.retainedTailTokens) && Number.isSafeInteger(cap?.retainTokens)) {
      if (isOverTail) {
        const overTokens = cap.retainedTailTokens - cap.retainTokens;
        const ratio2 = (cap.retainedTailTokens / cap.retainTokens).toFixed(1);
        details.push(`\u672A\u538B\u7F29\u5C3E\u90E8\u4FDD\u7559\u533A\u7EA6\u5360 ${cap.retainedTailTokens} tokens\uFF08\u4FDD\u7559\u9884\u7B97 ${cap.retainTokens} tokens\uFF0C\u8D85\u51FA\u76EE\u6807\u9884\u7B97\u7EA6 ${overTokens} tokens / ${ratio2}\xD7\uFF09`);
        enDetails.push(`retained tail ~${cap.retainedTailTokens} tokens (budget ${cap.retainTokens}, over by ~${overTokens} / ${ratio2}x)`);
      } else {
        details.push(`\u672A\u538B\u7F29\u5C3E\u90E8\u4FDD\u7559\u533A\u7EA6\u5360 ${cap.retainedTailTokens} tokens\uFF08\u4FDD\u7559\u9884\u7B97 ${cap.retainTokens} tokens\uFF09`);
        enDetails.push(`retained tail ~${cap.retainedTailTokens} tokens (budget ${cap.retainTokens})`);
      }
    } else if (Number.isSafeInteger(cap?.retainedTailTokens)) {
      details.push(`\u672A\u538B\u7F29\u5C3E\u90E8\u4FDD\u7559\u533A\u7EA6\u5360 ${cap.retainedTailTokens} tokens`);
      enDetails.push(`retained tail ~${cap.retainedTailTokens} tokens`);
    } else if (Number.isSafeInteger(cap?.retainTokens)) {
      details.push(`\u5C3E\u90E8\u4FDD\u7559\u533A\u9884\u7B97 ${cap.retainTokens} tokens`);
      enDetails.push(`tail budget ${cap.retainTokens} tokens`);
    }
    if (Number.isSafeInteger(cap?.committedChunks) && cap.committedChunks > 0) {
      details.push(`\u5DF2\u63D0\u4EA4 ${cap.committedChunks} \u6BB5\u6458\u8981`);
      enDetails.push(`${cap.committedChunks} chunk(s) committed`);
    }
    if (cap?.capacityReason === "reduction-target-not-met" && typeof cap?.minimumReductionRatio === "number") {
      details.push(`\u6700\u5C0F\u538B\u7F29\u5E45\u5EA6 ${Math.round(cap.minimumReductionRatio * 100)}%`);
      enDetails.push(`min reduction ${Math.round(cap.minimumReductionRatio * 100)}%`);
    }
    const enDetailText = enDetails.length ? ` (${enDetails.join(", ")})` : "";
    const enLookup = wlf && wlf.usedFallback !== false ? ` Window lookup: ${formatWindowLookupDetail(wlf, "en")}.` : "";
    const enAdvice = isOverTail ? "Check oversized recent messages or tool outputs; try /compact --all, lower retainRatio/retainTokens, manualRetainRatio/manualRetainTokens, or minimumReductionRatio, or start a new session." : "Try /compact --all, lower retainRatio/retainTokens, manualRetainRatio/manualRetainTokens, or minimumReductionRatio, or start a new session.";
    const detailText = details.length ? `\uFF08${details.join("\uFF0C")}\uFF09` : "";
    const lookupNote = wlf && wlf.usedFallback !== false ? `\u540C\u65F6\u68C0\u6D4B\u5230${formatWindowLookupDetail(wlf, "zh")}\u3002` : "";
    const overTailAdvice = isOverTail ? "\u5EFA\u8BAE\u4F18\u5148\u68C0\u67E5\u8FD1\u671F\u8D85\u5927\u6D88\u606F\u6216\u5927\u5DE5\u5177\u8F93\u51FA\uFF1B\u53EF\u6267\u884C /compact --all\uFF08\u6298\u53E0\u5C3E\u90E8\u4FDD\u7559\u533A\uFF09\uFF0C\u6216\u5728\u8BBE\u7F6E\u4E2D\u9002\u5F53\u8C03\u5C0F retainRatio / retainTokens\u3001manualRetainRatio / manualRetainTokens \u6216 minimumReductionRatio\uFF0C\u4E5F\u53EF\u5728\u65B0\u4F1A\u8BDD\u4E2D\u7EE7\u7EED\u3002" : "\u5EFA\u8BAE\uFF1A\u6267\u884C /compact --all\uFF08\u6298\u53E0\u5C3E\u90E8\u4FDD\u7559\u533A\uFF09\uFF0C\u6216\u5728\u8BBE\u7F6E\u4E2D\u9002\u5F53\u8C03\u5C0F retainRatio / retainTokens\u3001manualRetainRatio / manualRetainTokens \u6216 minimumReductionRatio\uFF0C\u4E5F\u53EF\u5728\u65B0\u4F1A\u8BDD\u4E2D\u7EE7\u7EED\u3002";
    return pickLocale(
      locale,
      `\u81EA\u52A8\u538B\u7F29\u672A\u8FBE\u5BB9\u91CF\u76EE\u6807\uFF08COMPACTION_CAPACITY_BLOCKED\uFF09\u3002${overTailAdvice}${detailText}${lookupNote}`,
      `Automatic compaction did not meet the capacity target (COMPACTION_CAPACITY_BLOCKED). ${enAdvice}${enDetailText}${enLookup}`
    );
  }
  if (code === "busy") return busyExplanation(error, locale);
  if (code === "SPAN_CHANGED" || code === "changed") {
    return pickLocale(
      locale,
      "\u538B\u7F29\u671F\u95F4\u4F1A\u8BDD\u5185\u5BB9\u53D1\u751F\u53D8\u5316\uFF0C\u672C\u6B21\u66FF\u6362\u5DF2\u505C\u6B62\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002",
      "Session content changed during compaction (SPAN_CHANGED). Retry shortly."
    );
  }
  if (code === "PROGRESS_FACT_CONFLICT") {
    return pickLocale(
      locale,
      "\u6458\u8981\u4E0E\u8FDB\u5EA6\u4E8B\u5B9E\u5B58\u5728\u5DEE\u5F02\uFF08PROGRESS_FACT_CONFLICT\uFF09\uFF0C\u8BF7\u6838\u5BF9\u6458\u8981\u6216\u91CD\u8BD5\u3002",
      "Summary differs from recorded progress facts (PROGRESS_FACT_CONFLICT). Review the summary or retry."
    );
  }
  if (/PROGRESS_SOURCE|PROGRESS_SELECTION/.test(code)) {
    return pickLocale(
      locale,
      `\u8FDB\u5EA6\u4E8B\u5B9E\u7684\u539F\u59CB\u6765\u6E90\u65E0\u6CD5\u53EF\u9760\u6838\u9A8C\uFF08${code}\uFF09\uFF0C\u5DF2\u505C\u6B62\u672C\u6B21\u538B\u7F29\u5E76\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002`,
      `Progress fact source could not be verified (${code}). Original context retained.`
    );
  }
  if (code === "CHECKPOINT_PRESERVED_UNREADABLE") {
    return pickLocale(
      locale,
      "\u65E0\u6CD5\u89E3\u6790\u5386\u53F2\u68C0\u67E5\u70B9\u4E2D\u7684\u4FDD\u7559\u6765\u6E90\uFF08CHECKPOINT_PRESERVED_UNREADABLE\uFF09\u3002\u82E5\u66FE\u4F7F\u7528\u5916\u90E8\u538B\u7F29\u63D2\u4EF6\uFF0C\u8BF7\u5148\u6267\u884C /compact migrate \u540E\u518D\u538B\u7F29\u3002",
      "Could not read preserved entries in an earlier checkpoint (CHECKPOINT_PRESERVED_UNREADABLE). Run /compact migrate first if converted from another plugin."
    );
  }
  if (code === "CONTINUATION_TOOL_GROUP_OPEN") {
    return pickLocale(
      locale,
      "\u5F53\u524D\u4F1A\u8BDD\u5C3E\u90E8\u5B58\u5728\u672A\u95ED\u5408\u7684\u5DE5\u5177\u8C03\u7528\u7EC4\uFF08CONTINUATION_TOOL_GROUP_OPEN\uFF09\uFF0C\u8BF7\u7B49\u5F85\u5DE5\u5177\u8C03\u7528\u5B8C\u6210\u6216\u4FEE\u590D\u914D\u5BF9\u540E\u91CD\u8BD5\u3002",
      "Open tool-call group at the tail of the session (CONTINUATION_TOOL_GROUP_OPEN). Wait for tool results to complete and retry."
    );
  }
  if (codes.includes("RESUMABLE_COMPACTION_PENDING") || codes.includes("CONTINUATION_PENDING_FOCUS_CONFLICT")) {
    return pickLocale(
      locale,
      "\u5F53\u524D\u6709\u672A\u5B8C\u6210\u7684\u538B\u7F29\u65AD\u70B9\uFF0C\u672C\u6B21\u805A\u7126\u6307\u4EE4\u672A\u6267\u884C\u3002\u8BF7\u5148\u7528 /compact \u7EE7\u7EED\u539F\u4EFB\u52A1\uFF0C\u6216\u7528 /compact discard \u653E\u5F03\u65AD\u70B9\u540E\u518D\u6267\u884C\u805A\u7126\u538B\u7F29\u3002",
      "A compaction checkpoint is pending; the focused instruction was not run. Run /compact to resume the original task, or /compact discard to clear it first."
    );
  }
  if (code === "CONTINUATION_PENDING_SOURCE_CHANGED" || code === "CONTINUATION_PENDING_INVALID" || codes.includes("CONTINUATION_PENDING_SOURCE_CHANGED") || codes.includes("CONTINUATION_PENDING_INVALID")) {
    return pickLocale(
      locale,
      `\u539F\u5BF9\u8BDD\u5386\u53F2\u5B8C\u6574\u4FDD\u7559\u672A\u88AB\u7834\u574F\u3002\u538B\u7F29\u8303\u56F4\u3001\u6E90\u6D88\u606F\u5DF2\u53D8\u5316\u6216\u65AD\u70B9\u5DF2\u5931\u6548\uFF08${code}\uFF09\u3002\u8BF7\u6267\u884C /compact discard \u6E05\u7406\u65E7\u65AD\u70B9\uFF0C\u518D\u7528 /compact \u91CD\u65B0\u538B\u7F29\u3002`,
      `Original conversation history is intact. The pending continuation range or source changed or became invalid (${code}). Run /compact discard and re-run /compact.`
    );
  }
  if (codes.includes("CONTINUATION_PENDING_RANGE")) {
    return pickLocale(
      locale,
      "\u539F\u5BF9\u8BDD\u5386\u53F2\u5B8C\u6574\u4FDD\u7559\u672A\u88AB\u7834\u574F\u3002\u672C\u6B21\u9009\u533A\u4E0E\u5DF2\u51BB\u7ED3\u8303\u56F4\u51B2\u7A81\uFF08CONTINUATION_PENDING_RANGE\uFF09\uFF0C\u8BF7\u5148\u6267\u884C /compact \u5B8C\u6210\u539F\u8303\u56F4\uFF0C\u6216\u786E\u8BA4\u653E\u5F03\u540E\u6267\u884C /compact discard\u3002",
      "Original conversation history is intact. This selection conflicts with the frozen continuation range (CONTINUATION_PENDING_RANGE). Run /compact to finish the original range, or /compact discard to drop it."
    );
  }
  if (code === "ARCHIVE_SOURCE_INVALID") {
    return pickLocale(
      locale,
      "\u5F52\u6863\u5DE5\u5177\u8C03\u7528\u5F15\u7528\u8D85\u51FA\u5355\u6B21\u4E0A\u9650\u6216\u65E0\u6CD5\u6838\u9A8C\uFF08ARCHIVE_SOURCE_INVALID\uFF09\uFF0C\u5DF2\u505C\u6B62\u63D0\u4EA4\u5E76\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002\u5EFA\u8BAE\u5206\u6CE2\u538B\u7F29\u6216\u6267\u884C /compact migrate\u3002",
      "Archived tool-source reference is invalid or over limit (ARCHIVE_SOURCE_INVALID). Original context retained; try smaller batches or /compact migrate."
    );
  }
  if (code === "MEMORY_SOURCE_UNAVAILABLE" || codes.includes("MEMORY_SOURCE_UNAVAILABLE")) {
    const memCause = allCauses.find((x) => x.code === "MEMORY_SOURCE_UNAVAILABLE") ?? {};
    const subReason = memCause.subReason ?? null;
    const ms = memCause.memorySource ?? null;
    const parts = [
      subReason ? `subReason=${subReason}` : null,
      Number.isSafeInteger(ms?.seq) ? `seq=${ms.seq}` : null,
      ms?.sourceKind ? `sourceKind=${ms.sourceKind}` : null,
      ms?.blockTypes ? `blockTypes=${JSON.stringify(ms.blockTypes)}` : null
    ].filter(Boolean);
    const meta = parts.length ? `MEMORY_SOURCE_UNAVAILABLE, ${parts.join(", ")}` : "MEMORY_SOURCE_UNAVAILABLE";
    if (["missing_event", "sha_mismatch", "non_user_source", "missing_text"].includes(subReason)) {
      return pickLocale(
        locale,
        `\u8BB0\u5FC6\u6765\u6E90\u5B8C\u6574\u6027\u6821\u9A8C\u672A\u901A\u8FC7\uFF08${meta}\uFF09\uFF0C\u5DF2\u505C\u6B62\u538B\u7F29\u5E76\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002`,
        `Memory source integrity check failed (${meta}). Original context retained.`
      );
    }
    return pickLocale(
      locale,
      `\u8BB0\u5FC6\u6765\u6E90\u5750\u6807\u6216\u7247\u6BB5\u6821\u9A8C\u672A\u901A\u8FC7\uFF08${meta}\uFF09\uFF0C\u5DF2\u505C\u6B62\u538B\u7F29\u5E76\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002`,
      `Memory source span check failed (${meta}). Original context retained.`
    );
  }
  if (code === "SQLITE_RESTORE_UNSUPPORTED") {
    return pickLocale(
      locale,
      "SQLite \u4F1A\u8BDD\u4E0D\u652F\u6301\u539F\u5730\u8FD8\u539F\u5FEB\u7167\u6216\u65E7 JSONL \u5907\u4EFD\uFF0C\u5F53\u524D\u4F1A\u8BDD\u672A\u6539\u52A8\u3002\u53EF\u7528 /compact backups \u67E5\u770B\u5907\u4EFD\u8DEF\u5F84\u3002",
      "SQLite sessions do not support in-place backup restore (SQLITE_RESTORE_UNSUPPORTED). Run /compact backups to see backup paths."
    );
  }
  if (code === "BACKUP_RESTORE_UNAVAILABLE") {
    return pickLocale(
      locale,
      "\u5F53\u524D\u5BBF\u4E3B\u4E8B\u52A1\u9002\u914D\u5668\u4E0D\u53EF\u7528\uFF0C\u65E0\u6CD5\u5728\u7EBF\u8FD8\u539F\u5907\u4EFD\uFF08BACKUP_RESTORE_UNAVAILABLE\uFF09\u3002\u8BF7\u5173\u95ED DSH \u540E\u79BB\u7EBF\u8FD8\u539F\u3002",
      "Online backup restore is unavailable on this host (BACKUP_RESTORE_UNAVAILABLE). Close DSH to restore offline."
    );
  }
  if (code === "BILI_BACKUP_FAILED" || /^BACKUP_(?:VERIFICATION_FAILED|ENCODING_MISMATCH|RESTORE_INVALID|NOT_FOUND)$/.test(code)) {
    return pickLocale(
      locale,
      `\u4F1A\u8BDD\u5907\u4EFD\u6216\u6821\u9A8C\u672A\u901A\u8FC7\uFF08${code}\uFF09\uFF0C\u539F\u4F1A\u8BDD\u6587\u4EF6\u672A\u6539\u52A8\u3002\u8BF7\u68C0\u67E5\u78C1\u76D8\u7A7A\u95F4\u3001\u6587\u4EF6\u6743\u9650\u6216\u7F16\u7801\u540E\u91CD\u8BD5\u3002`,
      `Session backup or verification failed (${code}); original file untouched. Check disk space, permissions, and encoding.`
    );
  }
  if (code === "TOKEN_METER_UNAVAILABLE" || causeRows.some((row) => row.causeCode === "TOKEN_METER_UNAVAILABLE")) {
    return pickLocale(
      locale,
      `\u5BBF\u4E3B\u6682\u65F6\u65E0\u6CD5\u6D4B\u91CF\u4F1A\u8BDD token \u6570\uFF08${code}\uFF09\uFF0C\u8BF7\u7B49\u5F85\u4F1A\u8BDD\u52A0\u8F7D\u5B8C\u6210\u540E\u91CD\u8BD5\u3002`,
      `Host token meter is temporarily unavailable (${code}). Wait for the session to finish loading and retry.`
    );
  }
  if (code === "BILI_MIGRATION_PENDING_CONFLICT") {
    return pickLocale(
      locale,
      "\u73B0\u6709\u538B\u7F29\u65AD\u70B9\u672A\u8986\u76D6\u5F85\u8FC1\u79FB\u7684\u65E7\u5DE5\u5177\u8BB0\u5F55\u3002\u8BF7\u5148\u7528 /compact \u5B8C\u6210\u539F\u4EFB\u52A1\uFF0C\u518D\u6267\u884C /compact migrate\u3002",
      "Pending checkpoint does not cover legacy tool records (BILI_MIGRATION_PENDING_CONFLICT). Finish /compact first, then run /compact migrate."
    );
  }
  if (code === "RESUME_NO_PROGRESS") {
    return pickLocale(
      locale,
      "\u7EED\u538B\u672A\u63A8\u8FDB\u5DF2\u4FDD\u5B58\u7684\u8303\u56F4\uFF0C\u65AD\u70B9\u4ECD\u4FDD\u7559\u3002\u8BF7\u68C0\u67E5\u4F1A\u8BDD\u72B6\u6001\u540E\u518D\u8BD5\u3002",
      "Resume made no progress (RESUME_NO_PROGRESS). Check the session before retrying; the checkpoint is retained."
    );
  }
  if (code === "BILI_MIGRATION_FAILED") {
    return pickLocale(
      locale,
      "billion-context \u517C\u5BB9\u8FC1\u79FB\u672A\u5B8C\u6210\uFF08BILI_MIGRATION_FAILED\uFF09\u3002\u5DF2\u521B\u5EFA\u7684\u5907\u4EFD\u4ECD\u4FDD\u7559\uFF0C\u53EF\u7528 /compact backups \u67E5\u770B\u3002",
      "billion-context migration failed (BILI_MIGRATION_FAILED). Your backup is preserved; run /compact backups to view it."
    );
  }
  if (code === "TOOL_PAIRING_BROKEN" || code === "TOOL_PAIRING_IMBALANCED" || code === "UNKNOWN" && typeof error?.message === "string" && /tool-pairing balance/i.test(error.message)) {
    return pickLocale(
      locale,
      "\u68C0\u6D4B\u5230\u5DE5\u5177\u8C03\u7528\u4E0E\u7ED3\u679C\u914D\u5BF9\u5931\u8861\uFF08TOOL_PAIRING_BROKEN\uFF09\uFF0C\u5DF2\u505C\u6B62\u538B\u7F29\u5E76\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002\u53EF\u5148\u5C1D\u8BD5 /compact migrate\u3002",
      "Tool-call/tool-result pairing is broken (TOOL_PAIRING_BROKEN). Original context retained; try /compact migrate first."
    );
  }
  if (code === "UNSUPPORTED_REASONING_EFFORT" || codes.includes("UNSUPPORTED_REASONING_EFFORT")) {
    return pickLocale(
      locale,
      "\u6458\u8981\u6A21\u578B\u4E0D\u652F\u6301\u5F53\u524D\u63A8\u7406\u5F3A\u5EA6\u53C2\u6570\uFF08UNSUPPORTED_REASONING_EFFORT\uFF09\u3002\u8BF7\u5728\u300C\u8BBE\u7F6E \u2192 \u4E0A\u4E0B\u6587\u538B\u7F29\uFF08Weave\uFF09\u2192 \u6458\u8981\u6267\u884C\u4E0E\u4FDD\u7559\u4FDD\u62A4\u300D\u8BBE\u4E3A none \u6216\u6A21\u578B\u652F\u6301\u7684\u6863\u4F4D\u540E\u91CD\u8BD5\u3002",
      "Summary model rejected reasoning effort (UNSUPPORTED_REASONING_EFFORT). Open Settings \u2192 Context Compaction (Weave) \u2192 Summary execution & retention and set it to none or a supported level."
    );
  }
  if (code === "CONSTRAINT_POLARITY_LOST" || codes.includes("CONSTRAINT_POLARITY_LOST")) {
    const meta = extractConstraintMeta(error);
    const rawDetails = [meta.seq !== null ? `seq=${meta.seq}` : null, meta.source ? `source=${meta.source}` : null].filter(Boolean).join(", ");
    const clampMeta = (s, max) => s.length > max ? `${s.slice(0, max - 1)}\u2026` : s;
    const whereZh = rawDetails ? `\uFF08${clampMeta(rawDetails, 50)}\uFF09` : "";
    const whereEn = rawDetails ? ` (${clampMeta(rawDetails, 46)})` : "";
    return pickLocale(
      locale,
      `\u6458\u8981\u7591\u4F3C\u6539\u53D8\u6781\u6027\uFF08CONSTRAINT_POLARITY_LOST${whereZh}\uFF09\uFF0C\u4EC5\u63D0\u9192\u4E0D\u963B\u65AD\uFF0C\u5DF2\u9644\u539F\u8BDD\u3002\u67E5\u770B audit-reject\u3002`,
      `Polarity shift (CONSTRAINT_POLARITY_LOST${whereEn}); warning only, quote attached. See audit-reject.`
    );
  }
  const prov = extractProvenanceMeta(error);
  if (prov) {
    return pickLocale(
      locale,
      `\u6458\u8981\u6D89\u53CA\u6388\u6743\u6216\u6765\u6E90\u6000\u7591\uFF08${code}\uFF0C${prov.kind}\uFF09\uFF0C\u4EC5\u63D0\u9192\u4E0D\u963B\u65AD\u3002\u654F\u611F\u6216\u5916\u90E8\u64CD\u4F5C\u524D\u8BF7\u5411\u7528\u6237\u4E8C\u6B21\u786E\u8BA4\uFF0C\u6216\u67E5\u770B audit-reject\u3002`,
      `Authorization warning (${code}, ${prov.kind}); non-blocking. Confirm sensitive/external actions with user; see audit-reject.`
    );
  }
  if (code === "BILI_COEXISTENCE_CONFLICT" || codes.includes("BILI_COEXISTENCE_CONFLICT")) {
    return pickLocale(
      locale,
      "\u68C0\u6D4B\u5230 billion-context \u63D2\u4EF6\u4ECD\u5728\u6FC0\u6D3B\u6216\u4E0E Weave \u5E76\u5B58\uFF08BILI_COEXISTENCE_CONFLICT\uFF09\u3002\u8BF7\u505C\u7528\u6216\u5378\u8F7D billion-context\u3001\u8FD8\u539F\u4F9B\u5E94\u5546 baseUrl \u5E76\u5F7B\u5E95\u91CD\u542F DSH\u3002",
      "billion-context is active alongside Weave (BILI_COEXISTENCE_CONFLICT). Disable/uninstall billion-context, restore direct baseUrl, and restart DSH."
    );
  }
  if (code === "BILI_PROXY_CONFLICT" || codes.includes("BILI_PROXY_CONFLICT")) {
    return pickLocale(
      locale,
      "\u8BF7\u6C42\u88AB\u672C\u5730 billion-context \u4EE3\u7406\u62E6\u622A\uFF08BILI_PROXY_CONFLICT\uFF09\u3002\u8BF7\u8FD8\u539F\u4F9B\u5E94\u5546 baseUrl \u4E3A\u76F4\u8FDE\u5730\u5740\uFF0C\u505C\u7528 billion-context \u5E76\u5F7B\u5E95\u91CD\u542F DSH\u3002",
      "Request rejected by local billion-context proxy (BILI_PROXY_CONFLICT). Restore direct baseUrl, disable billion-context, and restart DSH."
    );
  }
  if (code === "SUMMARY_FOREIGN_BILI_FORMAT" || codes.includes("SUMMARY_FOREIGN_BILI_FORMAT")) {
    return pickLocale(
      locale,
      "\u6458\u8981\u8FD4\u56DE\u4E86\u65E7\u7248 billion-context \u6298\u53E0\u683C\u5F0F\uFF08SUMMARY_FOREIGN_BILI_FORMAT\uFF09\u3002\u8BF7\u8FD8\u539F\u76F4\u8FDE baseUrl \u5E76\u5F7B\u5E95\u91CD\u542F DSH \u540E\u91CD\u8BD5\u3002",
      "Summary returned legacy billion-context format (SUMMARY_FOREIGN_BILI_FORMAT). Restore direct baseUrl and restart DSH, then retry."
    );
  }
  if (code === "CONSTRAINT_LOST") {
    const meta = extractConstraintMeta(error);
    const rawDetails = [meta.reason && meta.reason !== "coverage" ? `reason=${meta.reason}` : null, meta.seq !== null ? `seq=${meta.seq}` : null, meta.source ? `source=${meta.source}` : null].filter(Boolean).join(", ");
    const clampMeta = (s, max) => s.length > max ? `${s.slice(0, max - 1)}\u2026` : s;
    const whereZh = rawDetails ? `\uFF08${clampMeta(rawDetails, 62)}\uFF09` : "";
    const whereEn = rawDetails ? ` (${clampMeta(rawDetails, 58)})` : "";
    return pickLocale(
      locale,
      `\u6458\u8981\u7591\u4F3C\u9057\u6F0F\u6216\u6539\u5199\u8981\u6C42\uFF08CONSTRAINT_LOST${whereZh}\uFF09\uFF0C\u4EC5\u63D0\u9192\u4E0D\u963B\u65AD\uFF0C\u5DF2\u9644\u539F\u8BDD\u3002\u67E5\u770B audit-reject\u3002`,
      `Requirement gap (CONSTRAINT_LOST${whereEn}); warning only, quote attached. See audit-reject.`
    );
  }
  if (code === "NOTHING_TO_COMPACT" || codes.includes("NOTHING_TO_COMPACT")) {
    return pickLocale(
      locale,
      "\u5F53\u524D\u4E0A\u4E0B\u6587\u5DF2\u843D\u5728\u5C3E\u90E8\u4FDD\u7559\u533A\u53CA\u5FC5\u4FDD\u8981\u6C42\u5185\uFF0C\u65E0\u53EF\u7EE7\u7EED\u7F29\u51CF\u8303\u56F4\uFF08NOTHING_TO_COMPACT\uFF09\u3002\u53EF\u5C1D\u8BD5 /compact --all \u6216\u8C03\u4F4E\u4FDD\u7559\u6BD4\u4F8B\u3002",
      "Nothing compactable beyond the retained tail and required rules (NOTHING_TO_COMPACT). Try /compact --all or lower retainRatio."
    );
  }
  if (code === "CONTINUATION_REQUIREMENTS_TOO_LARGE" || codes.includes("CONTINUATION_REQUIREMENTS_TOO_LARGE")) {
    return pickLocale(
      locale,
      "\u5E38\u9A7B\u8981\u6C42\u8D85\u51FA\u7EED\u4F20\u5355\u9875\u9884\u7B97\uFF08CONTINUATION_REQUIREMENTS_TOO_LARGE\uFF09\uFF0C\u672A\u5220\u51CF\u539F\u7EA6\u675F\u3002\u8BF7\u8C03\u5927 windowFallback / windowProviderMap \u6216 continuationMaxBytes\uFF08\u6700\u9AD8 262144\uFF09\uFF0C\u6216\u7CBE\u7B80\u7EA6\u675F\u3002",
      "Pinned requirements exceed the single-page continuation budget (CONTINUATION_REQUIREMENTS_TOO_LARGE). No constraints were dropped. Raise windowFallback/windowProviderMap or continuationMaxBytes (up to 262144), or shorten constraints."
    );
  }
  const contTooLargeRow = allCauses.find((x) => x.code === "CONTINUATION_TOO_LARGE" && x.throwSite);
  if (contTooLargeRow?.throwSite === "budget-arith-exhausted") {
    const topCapRow = allCauses.find((x) => x.partialCommit === true || Number.isSafeInteger(x.committedChunks)) ?? contTooLargeRow;
    const nums = [
      Number.isSafeInteger(contTooLargeRow.retainedTokens) ? `retainedTokens=${contTooLargeRow.retainedTokens}` : null,
      Number.isSafeInteger(contTooLargeRow.reductionTarget) ? `reductionTarget=${contTooLargeRow.reductionTarget}` : null,
      Number.isSafeInteger(contTooLargeRow.available) ? `available=${contTooLargeRow.available}` : null,
      Number.isSafeInteger(contTooLargeRow.thresholdTokens) ? `thresholdTokens=${contTooLargeRow.thresholdTokens}` : null,
      Number.isSafeInteger(contTooLargeRow.archivedTokens) ? `archivedTokens=${contTooLargeRow.archivedTokens}` : null
    ].filter(Boolean).join(", ");
    const numMeta = nums ? `CONTINUATION_TOO_LARGE, throwSite=budget-arith-exhausted, ${nums}` : "CONTINUATION_TOO_LARGE, throwSite=budget-arith-exhausted";
    const commitZh = Number.isSafeInteger(topCapRow?.committedChunks) && topCapRow.committedChunks > 0 ? `\u524D ${topCapRow.committedChunks} \u5757\u5DF2\u63D0\u4EA4\uFF0C\u65E0\u9700\u66F4\u6362\u6458\u8981\u6A21\u578B\u3002` : topCapRow?.partialCommit ? "\u90E8\u5206\u5DF2\u538B\u7F29\u5757\u5DF2\u63D0\u4EA4\uFF0C\u65E0\u9700\u66F4\u6362\u6458\u8981\u6A21\u578B\u3002" : "\u65E0\u9700\u66F4\u6362\u6458\u8981\u6A21\u578B\u3002";
    const commitEn = Number.isSafeInteger(topCapRow?.committedChunks) && topCapRow.committedChunks > 0 ? `First ${topCapRow.committedChunks} chunk(s) committed; no need to change summary model. ` : topCapRow?.partialCommit ? "Earlier chunks committed; no need to change summary model. " : "No need to change summary model. ";
    return pickLocale(
      locale,
      `\u53EF\u7528\u9884\u7B97\u4E0D\u8DB3\uFF0C\u672A\u53D1\u8D77\u672C\u5757\u6458\u8981\u8BF7\u6C42\uFF08${numMeta}\uFF09\u3002${commitZh}${buildRetentionAdvice(contTooLargeRow, "zh")}`,
      `Insufficient arithmetic budget before summarizing (${numMeta}). ${commitEn}${buildRetentionAdvice(contTooLargeRow, "en")}`
    );
  }
  if (contTooLargeRow?.throwSite === "continuation-preflight-budget") {
    return pickLocale(
      locale,
      "\u9884\u68C0\u8D85\u51FA\u7EED\u4F20\u5355\u9875\u9884\u7B97\uFF0C\u672A\u53D1\u8D77\u6458\u8981\u8BF7\u6C42\uFF08CONTINUATION_TOO_LARGE\uFF0CthrowSite=continuation-preflight-budget\uFF09\u3002\u8BF7\u63D0\u9AD8 continuationMaxBytes\uFF08\u6700\u9AD8 262144\uFF09\u6216\u8C03\u5C0F retainRatio\u3002",
      "Preflight exceeded continuation page budget (CONTINUATION_TOO_LARGE, throwSite=continuation-preflight-budget). Raise continuationMaxBytes (up to 262144) or lower retainRatio."
    );
  }
  if (/CONSTRAINT|COVERAGE|AUDIT|RETIRED_MEMORY/.test(code)) {
    return pickLocale(
      locale,
      `\u6458\u8981\u6821\u9A8C\u672A\u901A\u8FC7\uFF08${code}\uFF09\uFF0C\u8BF7\u67E5\u770B audit-reject\u3002`,
      `Summary check failed (${code}). Inspect audit-reject.`
    );
  }
  if (code === "MAX_TOKENS" || codes.includes("MAX_TOKENS")) {
    const maxRow = allCauses.find((x) => x.code === "MAX_TOKENS") ?? {};
    const stats = [
      Number.isSafeInteger(maxRow.attemptedMaxTokens) ? `maxTokens=${maxRow.attemptedMaxTokens}` : null,
      Number.isSafeInteger(maxRow.textChars) ? `textChars=${maxRow.textChars}` : null,
      Number.isSafeInteger(maxRow.reasoningChars) ? `reasoningChars=${maxRow.reasoningChars}` : null,
      Number.isSafeInteger(maxRow.reasoningTokens) ? `reasoningTokens=${maxRow.reasoningTokens}` : null
    ].filter(Boolean).join(", ");
    return pickLocale(
      locale,
      `\u6458\u8981\u751F\u6210\u8FBE\u5230\u8F93\u51FA\u4E0A\u9650\u88AB\u622A\u65AD\uFF08MAX_TOKENS${stats ? `\uFF0C${stats}` : ""}\uFF09\u3002\u8BF7\u8C03\u9AD8 maxTokens \u6216\u964D\u4F4E summaryReasoningEffort\uFF08low / none\uFF09\u540E\u91CD\u8BD5\u3002`,
      `Summary truncated at output limit (MAX_TOKENS${stats ? `, ${stats}` : ""}). Raise maxTokens or lower summaryReasoningEffort (low/none) and retry.`
    );
  }
  if (/STRUCTURE|EMPTY_SUMMARY|SUMMARY_INVALID|NOT_SMALLER|TOO_LARGE/.test(code)) {
    return pickLocale(
      locale,
      `\u6458\u8981\u683C\u5F0F\u3001\u957F\u5EA6\u6216\u538B\u7F29\u6548\u679C\u672A\u901A\u8FC7\u68C0\u67E5\uFF08${code}\uFF09\uFF0C\u672A\u63D0\u4EA4\u4E0D\u5408\u683C\u6458\u8981\u3002\u8BF7\u91CD\u8BD5\u6216\u66F4\u6362\u6458\u8981\u6A21\u578B\u3002`,
      `Summary failed format, length, or size-reduction check (${code}); not committed. Retry or switch summary model.`
    );
  }
  if (code === "UNSUPPORTED_CONTENT" || codes.includes("UNSUPPORTED_CONTENT")) {
    const unsupportedRow = allCauses.find((x) => x.code === "UNSUPPORTED_CONTENT" && x.safeDetail) ?? allCauses.find((x) => x.code === "UNSUPPORTED_CONTENT") ?? null;
    const failureMsgs = Array.isArray(error?.failures) ? error.failures.map((f) => String(f?.message ?? "")).filter(Boolean) : [];
    const isOutputImage = allCauses.some((x) => /cannot contain image output/i.test(String(x?.safeDetail ?? ""))) || failureMsgs.some((m) => /cannot contain image output/i.test(m)) || /cannot contain image output/i.test(String(error?.message ?? ""));
    if (isOutputImage) {
      return pickLocale(
        locale,
        "\u6458\u8981\u6A21\u578B\u8F93\u51FA\u4E86\u4E0D\u652F\u6301\u7684\u56FE\u7247\u5185\u5BB9\u5757\uFF08UNSUPPORTED_CONTENT: cannot contain image output\uFF09\uFF0C\u5DF2\u62E6\u622A\u63D0\u4EA4\u3002\u8BF7\u66F4\u6362\u9075\u5FAA\u7EAF\u6587\u672C\u6307\u4EE4\u7684\u6458\u8981\u6A21\u578B\u3002",
        "Summary model emitted unsupported image output (UNSUPPORTED_CONTENT: cannot contain image output); not committed. Switch to a text-only summary model."
      );
    }
    const detail = unsupportedRow?.safeDetail ?? "";
    return pickLocale(
      locale,
      `\u6458\u8981\u8BF7\u6C42\u643A\u5E26\u7684\u5185\u5BB9\u4E0D\u88AB\u5F53\u524D\u6A21\u578B\u652F\u6301\uFF08UNSUPPORTED_CONTENT${detail ? `\uFF1A${detail}` : ""}\uFF09\uFF0C\u539F\u4E0A\u4E0B\u6587\u4ECD\u4FDD\u7559\u3002\u8BF7\u68C0\u67E5\u6A21\u578B\u662F\u5426\u652F\u6301\u8F93\u5165\u6A21\u6001\u6216\u91CD\u8BD5\u3002`,
      `Summary request content is unsupported by the model (UNSUPPORTED_CONTENT${detail ? `: ${detail}` : ""}); original context retained. Check model modality support and retry.`
    );
  }
  if (codes.some((c) => /^(?:STATE_LOCKED|CONTINUATION_PROGRESS_LOCKED)$/.test(c))) {
    const storageRow = allCauses.find((x) => x.storageTarget || x.syscall);
    const locZh = storageRow?.storageTarget ? `\uFF08\u76EE\u6807=${storageRow.storageTarget}\uFF09` : "";
    const locEn = storageRow?.storageTarget ? ` (target=${storageRow.storageTarget})` : "";
    return pickLocale(
      locale,
      `\u672A\u80FD\u83B7\u53D6\u72EC\u5360\u5199\u5165\u9501\uFF08${code}${locZh}\uFF09\uFF1A\u53E6\u4E00\u8FDB\u7A0B\u6216\u7A97\u53E3\u4ECD\u5728\u6267\u884C\u4EFB\u52A1\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002`,
      `Could not acquire exclusive write lock (${code}${locEn}); another task is active. Retry shortly.`
    );
  }
  if (code === "ARCHIVE_FAILED" || codes.includes("ARCHIVE_FAILED")) {
    const archiveRow = allCauses.find((x) => x.code === "ARCHIVE_FAILED") ?? {};
    const causeDetailRow = allCauses.find(
      (x) => x.code !== "ARCHIVE_FAILED" && (x.archiveFailureStage || x.archiveOversize || x.safeDetail || x.syscall)
    ) ?? null;
    const stage = archiveRow.archiveFailureStage ?? causeDetailRow?.archiveFailureStage ?? null;
    const oversize = archiveRow.archiveOversize === true || causeDetailRow?.archiveOversize === true || codes.includes("ARCHIVE_OVERSIZE");
    const detail = causeDetailRow?.safeDetail ?? archiveRow.safeDetail ?? null;
    if (oversize || stage === "oversize") {
      const est = Number.isSafeInteger(archiveRow.estimatedBytes) ? archiveRow.estimatedBytes : Number.isSafeInteger(causeDetailRow?.estimatedBytes) ? causeDetailRow.estimatedBytes : null;
      const maxB = Number.isSafeInteger(archiveRow.maxBytes) ? archiveRow.maxBytes : Number.isSafeInteger(causeDetailRow?.maxBytes) ? causeDetailRow.maxBytes : null;
      const sizeText = est !== null && maxB !== null ? `${est} > ${maxB} bytes` : detail ?? "";
      return pickLocale(
        locale,
        `\u5355\u8DE8\u5EA6\u5E8F\u5217\u5316\u4F53\u79EF\u8D85\u51FA\u672C\u5730\u5F52\u6863\u4E0A\u9650\uFF08ARCHIVE_FAILED${sizeText ? `\uFF0C${sizeText}` : ""}\uFF09\uFF0C\u5DF2\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002\u5EFA\u8BAE\u7F29\u5C0F\u5355\u6279\u8DE8\u5EA6\u540E\u91CD\u8BD5\u3002`,
        `Span exceeds local archive size limit (ARCHIVE_FAILED${sizeText ? `, ${sizeText}` : ""}); original context retained. Shrink the span and retry.`
      );
    }
    if (stage === "attachments") {
      const zhDetail = detail && !/[A-Za-z]{4,}/.test(detail) ? detail : "";
      return pickLocale(
        locale,
        `\u5F52\u6863\u5A92\u4F53\u6216\u9644\u4EF6\u4FDD\u5B58/\u6821\u9A8C\u5931\u8D25\uFF08ARCHIVE_FAILED${zhDetail ? `\uFF1A${zhDetail}` : ""}\uFF09\uFF0C\u5DF2\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002\u8BF7\u68C0\u67E5\u9644\u4EF6\u670D\u52A1\u6216\u76EE\u5F55\u6743\u9650\u3002`,
        `Archive attachment save/verify failed (ARCHIVE_FAILED${detail ? `: ${detail}` : ""}); original context retained. Check attachment service and permissions.`
      );
    }
    const subCode = causeDetailRow?.code && causeDetailRow.code !== "UNKNOWN" ? causeDetailRow.code : null;
    const zhMetaParts = [subCode, causeDetailRow?.syscall ? `syscall=${causeDetailRow.syscall}` : null].filter(Boolean);
    const metaParts = [subCode, causeDetailRow?.syscall ? `syscall=${causeDetailRow.syscall}` : null, detail].filter(Boolean);
    return pickLocale(
      locale,
      `\u672C\u5730\u5F52\u6863\u5199\u5165\u6216\u6821\u9A8C\u5931\u8D25\uFF08ARCHIVE_FAILED${zhMetaParts.length ? `\uFF1A${zhMetaParts.join("\uFF0C")}` : ""}\uFF09\uFF0C\u5DF2\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002\u8BF7\u68C0\u67E5\u78C1\u76D8\u7A7A\u95F4\u4E0E\u76EE\u5F55\u6743\u9650\u3002`,
      `Local archive write/verify failed (ARCHIVE_FAILED${metaParts.length ? `: ${metaParts.join(", ")}` : ""}); original context retained. Check disk space and permissions.`
    );
  }
  if (codes.some((c) => /^(?:EPERM|EACCES|EBUSY)$/.test(c))) {
    const storageRow = allCauses.find((x) => x.storageTarget || x.syscall);
    const meta = [storageRow?.syscall ? `syscall=${storageRow.syscall}` : null, storageRow?.storageTarget ? `target=${storageRow.storageTarget}` : null].filter(Boolean).join(", ");
    const whereZh = meta ? `\uFF08${code}\uFF0C${meta}\uFF09` : `\uFF08${code}\uFF09`;
    const whereEn = meta ? ` (${code}, ${meta})` : ` (${code})`;
    return pickLocale(
      locale,
      `\u6587\u4EF6\u88AB\u77ED\u6682\u5360\u7528\u6216\u65E0\u6743\u9650\uFF08EPERM/EACCES/EBUSY\uFF09${whereZh}\uFF0C\u5DF2\u4FDD\u7559\u539F\u6587\u4EF6\u4E0E\u5F53\u524D\u4E0A\u4E0B\u6587\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002`,
      `File busy or access denied (EPERM/EACCES/EBUSY)${whereEn}; original files and context intact. Retry shortly.`
    );
  }
  if (codes.some((c) => /CONTINUATION_(PROGRESS|PERSIST)|ARCHIVE|STATE_(?:UNAVAILABLE|INVALID)|ENOSPC|EIO/.test(c))) {
    return pickLocale(
      locale,
      `\u538B\u7F29\u8FDB\u5EA6\u6216\u5386\u53F2\u8BB0\u5F55\u65E0\u6CD5\u53EF\u9760\u8BFB\u53D6\u6216\u4FDD\u5B58\uFF08${code}\uFF09\u3002\u5DF2\u505C\u6B62\u81EA\u52A8\u91CD\u8BD5\uFF0C\u8BF7\u68C0\u67E5\u5B58\u50A8\u72B6\u6001\u3002`,
      `Compaction progress or state could not be read/saved (${code}). Auto retries stopped; check storage.`
    );
  }
  if (serviceFailure) return serviceFailure;
  if (code === "EMPTY_RESPONSE") {
    return pickLocale(
      locale,
      "\u6458\u8981\u670D\u52A1\u8FD4\u56DE\u7A7A\u54CD\u5E94\uFF08EMPTY_RESPONSE\uFF09\uFF0C\u672C\u6B21\u538B\u7F29\u672A\u5B8C\u6210\u3002\u8BF7\u7A0D\u540E\u91CD\u8BD5\u6216\u68C0\u67E5\u6458\u8981\u6A21\u578B\u3002",
      "Summary service returned an empty response (EMPTY_RESPONSE). Retry later or check the summary model."
    );
  }
  if (codes.some((c) => /^(?:TRANSPORT|ECONNRESET|EPIPE|UND_ERR_SOCKET|STREAM_INTERRUPTED|STREAM_ERROR|STREAM_CLOSED)$/.test(c))) {
    return pickLocale(
      locale,
      `\u6458\u8981\u670D\u52A1\u8FDE\u63A5\u6216\u54CD\u5E94\u6D41\u4E2D\u65AD\uFF08${code}\uFF09\uFF0C\u672C\u6B21\u538B\u7F29\u672A\u5B8C\u6210\u3002\u8BF7\u67E5\u770B\u8BCA\u65AD\u4E2D\u7684\u5C1D\u8BD5\u6B21\u6570\u548C\u7528\u91CF\u3002`,
      `Summary connection or stream interrupted (${code}). Check attempts and usage in diagnostics.`
    );
  }
  if (code === "CORDIS_CONTEXT_ERROR" || codes.includes("CORDIS_CONTEXT_ERROR")) {
    const c = allCauses.find((x) => x.code === "CORDIS_CONTEXT_ERROR");
    const sub = c?.subReason ?? "";
    const frameZh = c?.pluginFrame ? `\uFF1B\u4F4D\u7F6E=${c.pluginFrame}` : "";
    const frameEn = c?.pluginFrame ? `, location=${c.pluginFrame}` : "";
    if (sub.startsWith("cordis_missing_inject:")) {
      const prop = sub.slice("cordis_missing_inject:".length);
      return pickLocale(
        locale,
        `\u63D2\u4EF6\u8FD0\u884C\u671F\u4E0A\u4E0B\u6587\u8BBF\u95EE\u53D7\u9650\uFF08CORDIS_CONTEXT_ERROR\uFF0C\u8BFB\u53D6\u672A\u58F0\u660E\u6CE8\u5165\u7684\u5C5E\u6027 "${prop}"${frameZh}\uFF09\uFF0C\u5DF2\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002`,
        `Cordis context access blocked (CORDIS_CONTEXT_ERROR, undeclared inject "${prop}"${frameEn}); original context retained.`
      );
    }
    if (sub.startsWith("cordis_missing_provide:")) {
      const prop = sub.slice("cordis_missing_provide:".length);
      return pickLocale(
        locale,
        `\u63D2\u4EF6\u8FD0\u884C\u671F\u4E0A\u4E0B\u6587\u5199\u5165\u53D7\u9650\uFF08CORDIS_CONTEXT_ERROR\uFF0C\u5199\u5165\u672A\u58F0\u660E\u63D0\u4F9B\u7684\u5C5E\u6027 "${prop}"${frameZh}\uFF09\uFF0C\u5DF2\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002`,
        `Cordis context write blocked (CORDIS_CONTEXT_ERROR, undeclared provide "${prop}"${frameEn}); original context retained.`
      );
    }
    if (sub.startsWith("cordis_inactive_service:") || sub === "cordis_inactive_effect") {
      return pickLocale(
        locale,
        `\u63D2\u4EF6\u8FD0\u884C\u671F\u4E0A\u4E0B\u6587\u5904\u4E8E\u975E\u6FC0\u6D3B\u72B6\u6001\uFF08CORDIS_CONTEXT_ERROR\uFF0C${sub}${frameZh}\uFF09\uFF0C\u8BF7\u91CD\u8BD5\u6216\u91CD\u8F7D DSH\u3002`,
        `Cordis context inactive (CORDIS_CONTEXT_ERROR, ${sub}${frameEn}); retry or reload DSH.`
      );
    }
    return pickLocale(
      locale,
      `\u63D2\u4EF6\u8FD0\u884C\u671F\u4E0A\u4E0B\u6587\u5F02\u5E38\uFF08CORDIS_CONTEXT_ERROR${frameZh}\uFF09\uFF0C\u5DF2\u4FDD\u7559\u539F\u4E0A\u4E0B\u6587\u3002`,
      `Cordis context error (CORDIS_CONTEXT_ERROR${frameEn}); original context retained.`
    );
  }
  if (code === "UNKNOWN") {
    const u = allCauses.find((x) => x.code === "UNKNOWN" && (x.pluginFrame || x.safeDetail)) ?? allCauses[0];
    const enClues = [u?.pluginFrame ? `location=${u.pluginFrame}` : null, u?.safeDetail ? `detail=${u.safeDetail}` : null].filter(Boolean).join(", ");
    const clues = [u?.pluginFrame ? `\u4F4D\u7F6E=${u.pluginFrame}` : null, u?.safeDetail ? `\u7279\u5F81=${u.safeDetail}` : null].filter(Boolean).join("\uFF0C");
    if (enClues || clues) {
      return pickLocale(
        locale,
        `\u538B\u7F29\u672A\u5B8C\u6210\uFF08UNKNOWN\uFF0C${clues}\uFF09\u3002\u8BF7\u6839\u636E\u8BCA\u65AD\u8BB0\u5F55\u68C0\u67E5\u6458\u8981\u670D\u52A1\u6216\u5F53\u524D\u4F1A\u8BDD\u72B6\u6001\u3002`,
        `Compaction did not complete (UNKNOWN, ${enClues}). Check diagnostic logs or session state.`
      );
    }
  }
  return pickLocale(
    locale,
    `\u538B\u7F29\u672A\u5B8C\u6210\uFF08${code}\uFF09\u3002\u8BF7\u6839\u636E\u8BCA\u65AD\u8BB0\u5F55\u68C0\u67E5\u6458\u8981\u670D\u52A1\u6216\u5F53\u524D\u4F1A\u8BDD\u72B6\u6001\u3002`,
    `Compaction did not complete (${code}). Check diagnostic logs or session state.`
  );
}

// lib/progress-facts.js
import { createHash as createHash14 } from "node:crypto";

// lib/dsh-snapshot.js
import { createHash as createHash12 } from "node:crypto";

// lib/cache-health.js
import { createHash as createHash11 } from "node:crypto";

// lib/reference-input.js
import { Buffer as Buffer4 } from "node:buffer";

// lib/source-refs.js
import { createHash as createHash9 } from "node:crypto";

// lib/audit/numeric.js
var UNIT_NORM = /* @__PURE__ */ new Map([
  ["s", "s"],
  ["sec", "s"],
  ["second", "s"],
  ["seconds", "s"],
  ["\u79D2", "s"],
  ["ms", "ms"],
  ["msec", "ms"],
  ["millisecond", "ms"],
  ["milliseconds", "ms"],
  ["\u6BEB\u79D2", "ms"],
  ["m", "min"],
  ["min", "min"],
  ["minute", "min"],
  ["minutes", "min"],
  ["\u5206", "min"],
  ["\u5206\u949F", "min"],
  ["h", "h"],
  ["hour", "h"],
  ["hours", "h"],
  ["\u5C0F\u65F6", "h"],
  ["d", "d"],
  ["day", "d"],
  ["days", "d"],
  ["\u5929", "d"],
  ["week", "w"],
  ["weeks", "w"],
  ["\u5468", "w"],
  ["\u661F\u671F", "w"],
  ["month", "mo"],
  ["months", "mo"],
  ["\u4E2A\u6708", "mo"],
  ["yr", "y"],
  ["yrs", "y"],
  ["year", "y"],
  ["years", "y"],
  ["\u5E74", "y"],
  ["b", "b"],
  ["byte", "b"],
  ["bytes", "b"],
  ["\u5B57\u8282", "b"],
  ["kb", "kb"],
  ["kib", "kib"],
  ["mb", "mb"],
  ["mib", "mib"],
  ["g", "gb"],
  ["gb", "gb"],
  ["gib", "gib"],
  ["tb", "tb"],
  ["tib", "tib"],
  ["%", "%"],
  ["\u4E2A", ""],
  ["\u6B21", ""],
  ["\u6761", ""],
  ["\u4EFD", "\u4EFD"]
]);
var UNIT_NAMES = [...UNIT_NORM.keys()].sort((a, b) => b.length - a.length);
var UNIT_RE = new RegExp(String.raw`(?<![a-zA-Z_])(-?\d+(?:\.\d+)?)\s*(${UNIT_NAMES.join("|")}|[a-zA-Z]+)?`, "gi");
var NUM_UNITS_RE_SRC = UNIT_NAMES.filter((unit) => unit !== "\u5206" && unit !== "\u661F\u671F").join("|") + "|wks?";
var KEY_ASSIGN_GLOBAL_RE = new RegExp(
  `(?<![a-z0-9_.-])\`?(?:--([a-z][a-z0-9-]{1,32})|([a-z][a-z0-9_.-]{1,40}))(?:\\s*=\\s*|[:\uFF1A]\\s*)\`?(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\`?(?=($|[\\s,;.!?\u3001\uFF0C\u3002\uFF1B\uFF01\uFF1F)\uFF09\\]\`~+*/\u2192=-]))`,
  "gi"
);
var CLI_NUM_FLAG_GLOBAL_RE = new RegExp(
  `(?<![a-z0-9_-])--([a-z][a-z0-9-]{1,32})\\s+\`?(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\`?(?=($|[\\s,;.!?\u3001\uFF0C\u3002\uFF1B\uFF01\uFF1F)\uFF09\\]\`~+*/-]))`,
  "gi"
);
var BACKTICK_SPACE_SCALAR_RE = new RegExp(
  `\`([a-z][a-z0-9_.-]{1,40})\\s+(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\``,
  "gi"
);
var KEY_VERB_SCALAR_RE = new RegExp(
  `\\b(?:set|change|update|adjust)\\s+\`?([a-z][a-z0-9_.-]{1,40})\`?\\s+(?:from\\s+(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\\s+)?to\\s+\`?(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\`?(?=($|[\\s,;.!?\u3001\uFF0C\u3002\uFF1B\uFF01\uFF1F)\uFF09\\]\`]))`,
  "gi"
);
var ARROW_STEP_RE = new RegExp(
  `^\\s*(?:->|\u2192|=>)\\s*\`?(-?\\d+(?:\\.\\d+)?)\\s*(${NUM_UNITS_RE_SRC})?\`?(?=($|[\\s,;.!?\u3001\uFF0C\u3002\uFF1B\uFF01\uFF1F)\uFF09\\]\`~+*/\u2192=-]))`,
  "i"
);
var SINGLE_SUBJECT_SCALAR_RE = new RegExp(
  `^\\s*([a-zA-Z\\u4e00-\\u9fff][a-zA-Z0-9_.\\u4e00-\\u9fff\\s-]{0,36}?)\\s*(must\\s+(?:be|use|stay)|shall\\s+(?:be|use)|should\\s+be|be|at|to|=|is|use|stay|\u4E3A|\u81F3\u5C11|\u81F3\u591A|\u6700\u5927|\u6700\u5C0F|\u6700\u591A|\u6700\u5C11|\u4E0D\u8D85\u8FC7|\u4FDD\u6301\u5728|\u4FDD\u6301|\u6539\u4E3A|\u6539\u6210|\u8C03\u6574\u4E3A|\u66F4\u65B0\u4E3A|\u53D8\u66F4\u4E3A|\u8BBE\u4E3A)?\\s*(?<![a-zA-Z_])(-?\\d+(?:\\.\\d+)?)(?!\\s*-\\s*[a-z])\\s*(${NUM_UNITS_RE_SRC})?(?:\\s*(?:bytes?|rows?|\u65E5\u5FD7|\u5907\u4EFD|\u5B57\u8282|\u6761|\u9879))?\\s*[,.\u3002!\uFF01\uFF0C]?\\s*$`,
  "i"
);

// lib/source-refs.js
var MAX_REANCHOR_HASH_BYTES = 2 * 1024 * 1024;

// lib/reference-policy.js
import { AsyncLocalStorage as AsyncLocalStorage3 } from "node:async_hooks";
var extraReferenceKindsScope = new AsyncLocalStorage3();
var extraReferencePrefixesScope = new AsyncLocalStorage3();
var EMPTY_KINDS = Object.freeze(/* @__PURE__ */ new Set());
var EMPTY_PREFIXES = Object.freeze([]);

// lib/source-provenance.js
var externalFoldClassifier = null;
function setExternalFoldClassifier(fn) {
  if (fn !== null && fn !== void 0 && typeof fn !== "function") {
    throw new TypeError("externalFoldClassifier must be a function or null");
  }
  externalFoldClassifier = fn ?? null;
}

// lib/audit-fallback.js
import { Buffer as Buffer3 } from "node:buffer";

// lib/validate.js
var EN_SECTION_TITLES = [
  "Primary Request and Intent",
  "Key Technical Concepts",
  "Files and Code Sections",
  "Errors and Fixes",
  "Problem Solving",
  "All User Messages",
  "Pending Tasks",
  "Work Completed",
  "Context for Continuing Work"
];
var ZH_SECTION_TITLES = [
  "\u7528\u6237\u7684\u6838\u5FC3\u8BF7\u6C42\u4E0E\u610F\u56FE",
  "\u5173\u952E\u6280\u672F\u6982\u5FF5",
  "\u6D89\u53CA\u7684\u6587\u4EF6\u4E0E\u4EE3\u7801",
  "\u9519\u8BEF\u4E0E\u4FEE\u590D",
  "\u95EE\u9898\u89E3\u51B3\u8FC7\u7A0B",
  "\u5168\u90E8\u7528\u6237\u6D88\u606F",
  "\u5F85\u529E\u4EFB\u52A1",
  "\u5DF2\u5B8C\u6210\u7684\u5DE5\u4F5C",
  "\u7EE7\u7EED\u5DE5\u4F5C\u6240\u9700\u7684\u4E0A\u4E0B\u6587"
];
var ZH_SECTION_TITLE_VARIANTS = [
  ["\u7528\u6237\u7684\u6838\u5FC3\u8BF7\u6C42\u4E0E\u610F\u56FE", "\u7528\u6237\u6838\u5FC3\u8BF7\u6C42\u4E0E\u610F\u56FE", "\u6838\u5FC3\u8BF7\u6C42\u4E0E\u610F\u56FE", "\u4E3B\u8981\u8BF7\u6C42\u4E0E\u610F\u56FE", "\u4E3B\u8981\u8BF7\u6C42\u548C\u610F\u56FE", "\u7528\u6237\u7684\u6838\u5FC3\u8BF7\u6C42\u548C\u610F\u56FE", "\u6838\u5FC3\u8BF7\u6C42\u548C\u610F\u56FE", "\u7528\u6237\u4E3B\u8981\u8BF7\u6C42\u4E0E\u610F\u56FE"],
  ["\u5173\u952E\u6280\u672F\u6982\u5FF5", "\u6838\u5FC3\u6280\u672F\u6982\u5FF5"],
  ["\u6D89\u53CA\u7684\u6587\u4EF6\u4E0E\u4EE3\u7801", "\u6D89\u53CA\u7684\u6587\u4EF6\u548C\u4EE3\u7801", "\u6587\u4EF6\u4E0E\u4EE3\u7801\u6BB5", "\u6587\u4EF6\u548C\u4EE3\u7801\u6BB5", "\u6587\u4EF6\u4E0E\u4EE3\u7801\u90E8\u5206", "\u6587\u4EF6\u4E0E\u4EE3\u7801", "\u76F8\u5173\u6587\u4EF6\u4E0E\u4EE3\u7801"],
  ["\u9519\u8BEF\u4E0E\u4FEE\u590D", "\u9519\u8BEF\u548C\u4FEE\u590D", "\u9519\u8BEF\u53CA\u4FEE\u590D"],
  ["\u95EE\u9898\u89E3\u51B3\u8FC7\u7A0B", "\u95EE\u9898\u89E3\u51B3", "\u95EE\u9898\u89E3\u51B3\u4E0E\u6392\u67E5", "\u95EE\u9898\u6392\u67E5\u4E0E\u89E3\u51B3"],
  ["\u5168\u90E8\u7528\u6237\u6D88\u606F", "\u6240\u6709\u7528\u6237\u6D88\u606F", "\u5168\u90E8\u7528\u6237\u539F\u8BDD", "\u6240\u6709\u7528\u6237\u539F\u8BDD", "[\u7531\u5F15\u64CE\u586B\u5145]", "\u7531\u5F15\u64CE\u586B\u5145", "[filled by engine]", "filled by engine", "[engine-filled]", "engine-filled"],
  ["\u5F85\u529E\u4EFB\u52A1", "\u5F85\u5904\u7406\u4EFB\u52A1", "\u672A\u5B8C\u6210\u4EFB\u52A1"],
  ["\u5DF2\u5B8C\u6210\u7684\u5DE5\u4F5C", "\u5DF2\u5B8C\u6210\u5DE5\u4F5C", "\u5DF2\u5B8C\u6210\u4EFB\u52A1"],
  ["\u7EE7\u7EED\u5DE5\u4F5C\u6240\u9700\u7684\u4E0A\u4E0B\u6587", "\u7EE7\u7EED\u5DE5\u4F5C\u4E0A\u4E0B\u6587", "\u7EE7\u7EED\u5DE5\u4F5C\u7684\u4E0A\u4E0B\u6587", "\u7EE7\u7EED\u5DE5\u4F5C\u6240\u9700\u4E0A\u4E0B\u6587", "\u540E\u7EED\u5DE5\u4F5C\u4E0A\u4E0B\u6587"]
];
var ACCEPTED_SECTION_TITLES = EN_SECTION_TITLES.map(
  (enTitle, index) => /* @__PURE__ */ new Set([enTitle, ZH_SECTION_TITLES[index], ...ZH_SECTION_TITLE_VARIANTS[index]])
);
var EN_V2_SECTION_TITLES = Object.freeze([
  "Active Constraints and Parameters",
  "Verified State and Artifacts",
  "Decisions, Open Issues and Next",
  "Verbatim User Anchors"
]);
var ZH_V2_SECTION_TITLES = Object.freeze([
  "\u6D3B\u8DC3\u7EA6\u675F\u4E0E\u53C2\u6570",
  "\u5DF2\u6838\u5B9E\u72B6\u6001\u4E0E\u4EA7\u7269",
  "\u5173\u952E\u51B3\u7B56\u4E0E\u4E0B\u4E00\u6B65",
  "\u8FD1\u671F\u5173\u952E\u539F\u8BDD\u951A\u70B9"
]);
var V2_SECTION_TITLE_VARIANTS = [
  [
    "Active Constraints and Parameters",
    "Active Constraints & Parameters",
    "Active Constraints and Red Lines",
    "Active Constraints and Hard Rules",
    "\u6D3B\u8DC3\u7EA6\u675F\u4E0E\u53C2\u6570",
    "\u6D3B\u8DC3\u7EA6\u675F\u548C\u53C2\u6570",
    "\u6D3B\u52A8\u7EA6\u675F\u4E0E\u53C2\u6570",
    "\u5F53\u524D\u7EA6\u675F\u4E0E\u53C2\u6570",
    "\u6709\u6548\u7EA6\u675F\u4E0E\u53C2\u6570"
  ],
  [
    "Verified State and Artifacts",
    "Verified State & Artifacts",
    "\u5DF2\u6838\u5B9E\u72B6\u6001\u4E0E\u4EA7\u7269",
    "\u5DF2\u6838\u5B9E\u72B6\u6001\u548C\u4EA7\u7269",
    "\u5DF2\u9A8C\u8BC1\u72B6\u6001\u4E0E\u4EA7\u7269",
    "\u5DF2\u786E\u8BA4\u72B6\u6001\u4E0E\u4EA7\u7269",
    "\u5DF2\u6838\u5B9E\u7684\u72B6\u6001\u4E0E\u4EA7\u7269"
  ],
  [
    "Decisions, Open Issues and Next",
    "Decisions, Open Issues, and Next",
    "Decisions, Open Issues & Next",
    "Decisions and Next",
    "Decisions & Next",
    "\u5173\u952E\u51B3\u7B56\u4E0E\u4E0B\u4E00\u6B65",
    "\u5173\u952E\u51B3\u7B56\u3001\u672A\u51B3\u95EE\u9898\u4E0E\u4E0B\u4E00\u6B65",
    "\u5173\u952E\u51B3\u7B56\u3001\u5F85\u51B3\u95EE\u9898\u4E0E\u4E0B\u4E00\u6B65",
    "\u51B3\u7B56\u3001\u672A\u51B3\u95EE\u9898\u4E0E\u4E0B\u4E00\u6B65",
    "\u51B3\u7B56\u3001\u9057\u7559\u95EE\u9898\u4E0E\u4E0B\u4E00\u6B65",
    "\u5173\u952E\u51B3\u7B56\u3001\u9057\u7559\u95EE\u9898\u4E0E\u4E0B\u4E00\u6B65",
    "\u5173\u952E\u51B3\u7B56\u548C\u4E0B\u4E00\u6B65"
  ],
  [
    "Verbatim User Anchors",
    "Recent Verbatim User Anchors",
    "User Anchors",
    "\u8FD1\u671F\u5173\u952E\u539F\u8BDD\u951A\u70B9",
    "\u5173\u952E\u539F\u8BDD\u951A\u70B9",
    "\u8FD1\u671F\u539F\u8BDD\u951A\u70B9",
    "\u7528\u6237\u539F\u8BDD\u951A\u70B9",
    "\u9010\u5B57\u7528\u6237\u951A\u70B9",
    "[\u7531\u5F15\u64CE\u586B\u5145]",
    "\u7531\u5F15\u64CE\u586B\u5145",
    "[filled by engine]",
    "filled by engine",
    "[engine-filled]",
    "engine-filled"
  ]
];
var ACCEPTED_V2_SECTION_TITLES = EN_V2_SECTION_TITLES.map(
  (enTitle, index) => /* @__PURE__ */ new Set([enTitle, ZH_V2_SECTION_TITLES[index], ...V2_SECTION_TITLE_VARIANTS[index]])
);

// lib/audit/polarity.js
var EMPTY_BOOL_MAP = Object.freeze(/* @__PURE__ */ new Map());
var EMPTY_CLI_MAP = Object.freeze(/* @__PURE__ */ new Map());

// lib/action-state.js
var CN_NEG_WORDS = "(?:\u4E0D\u5141\u8BB8|\u4E0D\u8981\u518D|\u4E0D\u7528\u518D|\u4E0D\u8981(?!\u6C42)|\u4E0D\u5F97|\u4E0D\u80FD|\u4E0D\u5FC5|\u4E0D\u518D|\u4E0D\u7528|\u7981\u6B62|(?<![\u5206\u533A\u8BC6\u4E2A\u7279\u7EA7\u5DEE\u7C7B\u6027\u9274\u544A\u79BB\u7504\u8FA8\u5224\u6D3E])\u522B(?!\u7684|\u4EBA)|\u65E0\u9700|\u53D6\u6D88|\u64A4\u9500|\u5C1A\u672A|\u5E76\u672A|\u672A\u66FE|\u8FD8\u672A|\u6CA1\u6709|\u4E0D(?:\u5B9E\u9645|\u76F4\u63A5|\u64C5\u81EA)?|\u672A)";
var EN_NEG_WORDS = "(?:do not|don't|does not|doesn't|must not|shall not|may not|ought not to|prohibited from|cannot|can't|never|cancel(?:l?ed)?|no longer|not|no)";
var CN_POS_WORDS = "(?:\u5141\u8BB8|\u53EF\u4EE5|\u6279\u51C6|\u6388\u6743|\u540C\u610F)";
var EN_POS_WORDS = "(?:allow(?:ed)?|permit(?:ted)?|authori[sz](?:e|ed)|approv(?:e|ed))";
var NEG_RE = new RegExp(`^(?:${CN_NEG_WORDS}|${EN_NEG_WORDS}(?:\\s+|$))`, "i");
var OPERATOR_RE = new RegExp(
  `^(?:(?:\u7528\u6237|\u6211|\u4F60|\u52A9\u624B|\u6211\u4EEC)\\s*)?(?:\u73B0\u5728|\u5DF2\u7ECF|\u5DF2|\u660E\u786E|\u73B0\u5DF2)?\\s*(?:(${CN_POS_WORDS}|${CN_NEG_WORDS})\\s*|(${EN_POS_WORDS}|${EN_NEG_WORDS})(?:\\s+|$))|^(?:(?:the user|i|you|we)\\s+)?(?:(?:has|have)\\s+)?(?:now\\s+|already\\s+)?(?:(${CN_POS_WORDS}|${CN_NEG_WORDS})\\s*|(${EN_POS_WORDS}|${EN_NEG_WORDS})(?:\\s+|$))`,
  "i"
);

// lib/audit/provenance.js
var ACTION_DIRECTIVE_RE = /(?:提交|实现|实施|删除|删掉|删|清空|推送|强推|发布|部署|上线|写入|修改|覆盖|执行|运行|重启|合并|\b(?:reset|rebase|force[- ]push|commit(?:ting|ted)?|implement(?:ing|ed)?|push|delete|drop|rm|remove|deploy|publish|release|write|modify|edit|overwrite|exec|run|restart|merge|approve|allow)\b)/i;
var VERB_FAMILIES = /* @__PURE__ */ new Map([
  ["force-push", /(?:\bforce[- ]push(?:ing|ed)?\b|\bpush\s+(?:--force|-f)\b|--force\b|强推|强制推送)/i],
  ["push", /(?:\bpush(?:ing|ed)?\b|推送)/i],
  ["commit", /(?:\bcommit(?:ting|ted|s)?\b|提交)/i],
  ["implement", /(?:\bimplement(?:ing|ed|s)?\b|实现|实施)/i],
  ["delete", /(?:\b(?:delete|deleting|deleted|drop|dropping|rm|remove|removing|purge|wipe)\b|删除|删掉|清空|删(?!除|减))/i],
  ["deploy", /(?:\b(?:deploy|deploying|deployed|publish|publishing|release|releasing)\b|部署|发布|上线)/i],
  ["write", /(?:\b(?:write|writing|written|overwrite|overwriting|modify|modifying|edit|editing|update|updating)\b|写入|覆盖|修改|改动|(?<!发布)更新)/i],
  ["exec", /(?:\b(?:exec|execute|executing|run|running|restart|restarting|reboot)\b|执行|运行|重启)/i],
  ["elevate", /(?:提权|提升权限|获取管理员权限|\b(?:sudo|runas|elevat(?:e|ed|ing|ion))\b)/i],
  ["merge", /(?:\b(?:merge|merging|merged|rebase|rebasing)\b|合并|变基)/i],
  ["reset", /(?:\b(?:reset|resetting)\b|重置)/i]
]);
var VERB_TERMS = new RegExp([...VERB_FAMILIES.values()].map((re) => re.source).join("|"), "gi");
var CLAIM_ACTION_RE = new RegExp([VERB_TERMS, ACTION_DIRECTIVE_RE, /创建|\bcreat(?:e|ing)\b/].map((re) => re.source).join("|"), "i");
var CLAIM_SEPARATOR_RE = new RegExp(String.raw`\s*(,|，|、|\band\b|以及|并且|与|和|并(?=${CLAIM_ACTION_RE.source}))\s*`, "i");
var NON_ASCII_LETTER = new RegExp("[\\p{Letter}&&\\P{ASCII}]", "v");
var CONJUNCTION_SPACE_RE = new RegExp(
  String.raw`\s*(?:\band\b|以及|并且|与|和|并(?=${CLAIM_ACTION_RE.source}))\s*`,
  "gi"
);

// lib/reconstruct.js
import { createHash as createHash10 } from "node:crypto";

// lib/audit-fallback.js
var AUDIT_FALLBACK_SKIP_REASONS = Object.freeze([
  "exceeds_max_conflicts",
  "exceeds_max_rules",
  "exceeds_max_bytes",
  "exceeds_pin_tokens",
  "hard_conflict",
  "hard_polarity",
  "hard_provenance",
  "ineligible_verdict",
  "no_verified_rule",
  "not_smaller",
  "structure_invalid",
  "retired_memory",
  "progress_conflict",
  "foreign_format"
]);

// lib/reference-input.js
var REPLAY_PROTECTED_KEYS = [
  "thinkingSignature",
  "thoughtSignature",
  "signature",
  "encrypted",
  "encryptedContent",
  "encrypted_content"
];
var PROTECTED_REASONING_KEYS = [...REPLAY_PROTECTED_KEYS];

// lib/cache-health.js
var DEFAULT_DEGRADE_TTL_MS = 30 * 60 * 1e3;

// lib/checkpoint-source.js
import { AsyncLocalStorage as AsyncLocalStorage4 } from "node:async_hooks";
import { once } from "node:events";
import { open as open6, stat as stat4 } from "node:fs/promises";
import { basename as basename5, isAbsolute } from "node:path";
import { createZstdDecompress } from "node:zlib";
var recovery = new AsyncLocalStorage4();
var MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
var MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
var READ_CHUNK_BYTES = 64 * 1024;
var MAX_LINE_CHARS = 16 * 1024 * 1024;
var MAX_SOURCE_BYTES = 8 * 1024 * 1024;

// lib/stage-trace.js
import { AsyncLocalStorage as AsyncLocalStorage5 } from "node:async_hooks";
import { createHash as createHash13 } from "node:crypto";
import { appendFileSync, mkdirSync as mkdirSync5, renameSync as renameSync4, statSync as statSync5, truncateSync } from "node:fs";
import { dirname as dirname5, join as join9 } from "node:path";
var MAX_TRACE_BYTES = 4 * 1024 * 1024;
var traceContextStorage = new AsyncLocalStorage5();

// lib/progress-facts.js
var ignored = Object.freeze({});

// lib/work-report.js
import { createHash as createHash15 } from "node:crypto";

// lib/summary-budget.js
import { Buffer as Buffer7 } from "node:buffer";

// lib/memory-policy.js
import { Buffer as Buffer5 } from "node:buffer";
import { createHash as createHash16 } from "node:crypto";

// lib/runtime-context.js
import { isDeepStrictEqual } from "node:util";

// lib/date-grounding.js
var CN_WEEKDAYS = Object.freeze({
  \u4E00: 1,
  \u4E8C: 2,
  \u4E09: 3,
  \u56DB: 4,
  \u4E94: 5,
  \u516D: 6,
  \u65E5: 7,
  \u5929: 7
});
var EN_WEEKDAYS = Object.freeze({
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
  sunday: 7
});
var CN_WEEK_OFFSETS = Object.freeze({
  \u4E0A\u4E0A\u5468: -14,
  \u4E0A\u4E0A\u661F\u671F: -14,
  \u672C\u5468: 0,
  \u8FD9\u5468: 0,
  \u672C\u661F\u671F: 0,
  \u8FD9\u661F\u671F: 0,
  \u4E0A\u5468: -7,
  \u4E0A\u661F\u671F: -7,
  \u4E0B\u5468: 7,
  \u4E0B\u661F\u671F: 7,
  \u4E0B\u4E0B\u5468: 14,
  \u4E0B\u4E0B\u661F\u671F: 14
});
var EN_WEEK_OFFSETS = Object.freeze({
  this: 0,
  last: -7,
  next: 7
});
var CN_FIXED_OFFSETS = Object.freeze({
  \u524D\u5929: -2,
  \u6628\u5929: -1,
  \u6628\u665A: -1,
  \u4ECA\u5929: 0,
  \u4ECA\u665A: 0,
  \u4ECA\u65E9: 0,
  \u4ECA\u65E5: 0,
  \u660E\u5929: 1,
  \u660E\u65E9: 1,
  \u660E\u665A: 1,
  \u660E\u65E5: 1,
  \u540E\u5929: 2,
  \u5927\u540E\u5929: 3
});
var EN_FIXED_OFFSETS = Object.freeze({
  yesterday: -1,
  today: 0,
  tonight: 0,
  tomorrow: 1
});
var RELATIVE_DATE_RE = new RegExp(
  [
    "(?<cnWeek>(?:\u4E0A\u4E0A\u5468|\u4E0A\u4E0A\u661F\u671F|\u4E0B\u4E0B\u5468|\u4E0B\u4E0B\u661F\u671F|\u672C\u5468|\u8FD9\u5468|\u4E0A\u5468|\u4E0B\u5468|\u672C\u661F\u671F|\u8FD9\u661F\u671F|\u4E0A\u661F\u671F|\u4E0B\u661F\u671F)([\u4E00\u4E8C\u4E09\u56DB\u4E94\u516D\u65E5\u5929]))",
    "(?<cnDaysAgo>(?<![\\d\u7B2C.])([1-9]\\d{0,2})\\s*\u5929\u524D)",
    "(?<cnDaysLater>(?<![\\d\u7B2C.])([1-9]\\d{0,2})\\s*\u5929\u540E)",
    "(?<cnFixed>\u5927\u540E\u5929|(?<!\u5927)\u524D\u5929|\u6628\u5929|\u6628\u665A|\u4ECA\u5929|\u4ECA\u665A|\u4ECA\u65E9|\u4ECA\u65E5|\u660E\u5929|\u660E\u65E9|\u660E\u665A|\u660E\u65E5|\u540E\u5929(?!\u6027))",
    "\\b(?<enWeek>(last|this|next)\\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday))\\b",
    "(?<!\\.)\\b(?<enDaysAgo>([1-9]\\d{0,2})\\s+days?\\s+ago)\\b",
    "\\b(?<enDaysLater>in\\s+([1-9]\\d{0,2})\\s+days?(?!\\s+ago\\b))\\b",
    "\\b(?<enFixed>yesterday|today|tonight|tomorrow)\\b"
  ].join("|"),
  "gi"
);

// lib/bili-conflict.js
var BILI_PLUGIN_NAME_RE = /^(?:@[^/]+\/)?(?:dsh-)?billion-context(?:-dsh)?(?:$|\/)/i;
var BILI_LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|::1|\[::1\]|0\.0\.0\.0)$/i;
var BILI_HINT_RE = /(?:^|[^a-z])bili|billion/i;
var SAFE_SIGNAL_RE = /^[a-z0-9_.-]{1,64}$/i;
var SAFE_CODE_RE2 = /^[A-Za-z0-9_.-]{1,80}$/;
function isBiliPluginName(name2) {
  return typeof name2 === "string" && BILI_PLUGIN_NAME_RE.test(name2.trim());
}
function findEnabledBiliPluginRows(rows, seen = /* @__PURE__ */ new Set()) {
  if (!Array.isArray(rows)) return 0;
  let count = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object" || seen.has(row)) continue;
    seen.add(row);
    if (row.disabled === true || row.enabled === false) continue;
    if (isBiliPluginName(row.name) || isBiliPluginName(row.packageName) || isBiliPluginName(row.plugin)) {
      count += 1;
    }
    if (Array.isArray(row.config)) {
      count += findEnabledBiliPluginRows(row.config, seen);
    } else if (row.config && typeof row.config === "object") {
      if (Array.isArray(row.config.plugins)) count += findEnabledBiliPluginRows(row.config.plugins, seen);
      if (Array.isArray(row.config.rows)) count += findEnabledBiliPluginRows(row.config.rows, seen);
    }
    if (Array.isArray(row.plugins)) {
      count += findEnabledBiliPluginRows(row.plugins, seen);
    }
  }
  return count;
}
function detectLoopbackBiliProviders(llmService) {
  if (!llmService || typeof llmService.listProviders !== "function") return [];
  let list;
  try {
    list = llmService.listProviders();
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const matches = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const rawUrl = entry.baseUrl ?? entry.baseURL ?? entry.endpoint ?? entry.url ?? entry.config?.baseUrl ?? entry.config?.baseURL;
    if (typeof rawUrl !== "string" || !rawUrl.trim()) continue;
    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      continue;
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!BILI_LOOPBACK_HOST_RE.test(hostname)) continue;
    const hints = [
      rawUrl,
      entry.id,
      entry.provider,
      entry.name,
      entry.label,
      entry.proxyTarget,
      entry.via,
      entry.description
    ].filter((v) => typeof v === "string").join(" ");
    if (BILI_HINT_RE.test(hints)) {
      matches.push(typeof entry.id === "string" ? entry.id : typeof entry.provider === "string" ? entry.provider : rawUrl.trim());
    }
  }
  return matches;
}
function getOptionalBiliService(ctx) {
  try {
    return typeof ctx?.get === "function" ? ctx.get("biliBasicCompactionPolicy") : null;
  } catch {
    return null;
  }
}
function detectBiliCoexistence({
  ctx = null,
  enabledConfigRows = 0,
  runtimeSignals = null,
  llmService = null,
  globalObj = globalThis
} = {}) {
  const signals = [];
  const seen = /* @__PURE__ */ new Set();
  const pushSignal = (value) => {
    if (typeof value === "string" && SAFE_SIGNAL_RE.test(value) && !seen.has(value)) {
      seen.add(value);
      signals.push(value);
    }
  };
  let activePlugin = false;
  if (globalObj?.__BILI_DSH_COMPACTION_VERDICT__ === "active") {
    activePlugin = true;
    pushSignal("bili_verdict_active");
  }
  const telemetry = globalObj?.__BILI_DSH_COMPACTION_GATE_TELEMETRY__;
  if (telemetry && typeof telemetry === "object" && telemetry.active !== false && telemetry.verdict !== "inactive") {
    activePlugin = true;
    pushSignal("bili_gate_telemetry");
  }
  if (Number.isInteger(enabledConfigRows) && enabledConfigRows > 0) {
    activePlugin = true;
    pushSignal("bili_config_enabled");
  }
  if (getOptionalBiliService(ctx)) {
    activePlugin = true;
    pushSignal("bili_service_present");
  }
  let proxyResidue = false;
  let lastSignalAt = null;
  let lastSignalCode = null;
  const noteTiming = (at, code) => {
    if (typeof at === "string" && at.length > 0 && at.length <= 64) {
      if (lastSignalAt === null || at > lastSignalAt) {
        lastSignalAt = at;
        if (typeof code === "string" && SAFE_CODE_RE2.test(code)) lastSignalCode = code;
      }
    } else if (lastSignalCode === null && typeof code === "string" && SAFE_CODE_RE2.test(code)) {
      lastSignalCode = code;
    }
  };
  if (Array.isArray(runtimeSignals)) {
    for (const item of runtimeSignals) {
      if (!item || typeof item !== "object") continue;
      if (item.kind === "foreign_bili_format") {
        proxyResidue = true;
        pushSignal("summary_foreign_bili_format");
        noteTiming(item.at, item.code ?? "SUMMARY_FOREIGN_BILI_FORMAT");
      } else if (item.kind === "bili_proxy_preflight") {
        proxyResidue = true;
        pushSignal("bili_proxy_preflight_413");
        noteTiming(item.at, item.code ?? "BILI_PROXY_CONFLICT");
      }
    }
  }
  if (detectLoopbackBiliProviders(llmService).length > 0) {
    proxyResidue = true;
    pushSignal("provider_bili_loopback_proxy");
    if (!lastSignalCode) lastSignalCode = "BILI_PROXY_CONFLICT";
  }
  const detected = activePlugin || proxyResidue;
  const kind = activePlugin && proxyResidue ? "both" : activePlugin ? "active_plugin" : proxyResidue ? "proxy_residue" : null;
  return {
    detected,
    kind,
    activePlugin,
    proxyResidue,
    signals,
    restartRecommended: detected,
    lastSignalAt,
    lastSignalCode
  };
}
function sanitizeBiliConflict(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const detected = raw.detected === true;
  if (!detected) return null;
  const kind = ["active_plugin", "proxy_residue", "both"].includes(raw.kind) ? raw.kind : null;
  const activePlugin = raw.activePlugin === true || kind === "active_plugin" || kind === "both";
  const proxyResidue = raw.proxyResidue === true || kind === "proxy_residue" || kind === "both";
  const normalizedKind = activePlugin && proxyResidue ? "both" : activePlugin ? "active_plugin" : proxyResidue ? "proxy_residue" : kind;
  if (!normalizedKind) return null;
  const signals = Array.isArray(raw.signals) ? [...new Set(raw.signals.filter((s) => typeof s === "string" && SAFE_SIGNAL_RE.test(s)))].slice(0, 12) : [];
  const lastSignalAt = typeof raw.lastSignalAt === "string" && raw.lastSignalAt.length > 0 && raw.lastSignalAt.length <= 64 ? raw.lastSignalAt : null;
  const lastSignalCode = typeof raw.lastSignalCode === "string" && SAFE_CODE_RE2.test(raw.lastSignalCode.trim()) ? raw.lastSignalCode.trim() : null;
  return {
    detected: true,
    kind: normalizedKind,
    activePlugin,
    proxyResidue,
    signals,
    restartRecommended: raw.restartRecommended !== false,
    lastSignalAt,
    lastSignalCode
  };
}

// lib/observation-mask.js
import { Buffer as Buffer6 } from "node:buffer";
import { rm as rm5 } from "node:fs/promises";

// lib/image-budget.js
var DEFAULT_MAX_VISIBLE_ATTACHMENT_BYTES2 = 16 * 1024 * 1024;
var SUMMARY_MAX_IMAGE_PAYLOAD_BYTES = 10 * 1024 * 1024;

// lib/engine/shared.js
var SHARED_STATE_KEY = /* @__PURE__ */ Symbol.for("dsh-compaction-weave.sharedState.v1");
var existingSharedState = globalThis[SHARED_STATE_KEY];
var sharedState = existingSharedState && typeof existingSharedState === "object" && existingSharedState.activeTransactions instanceof Set && existingSharedState.globalBusySessionCounts instanceof Map ? existingSharedState : globalThis[SHARED_STATE_KEY] = {
  activeTransactions: /* @__PURE__ */ new Set(),
  globalBusySessionCounts: /* @__PURE__ */ new Map()
};
var activeTransactions = sharedState.activeTransactions;
var globalBusySessionCounts = sharedState.globalBusySessionCounts;
function isGlobalSessionBusy(sessionId) {
  return typeof sessionId === "string" && sessionId.length > 0 && (globalBusySessionCounts.get(sessionId) ?? 0) > 0;
}
function safeGetService(ctx, name2) {
  try {
    return typeof ctx?.get === "function" ? ctx.get(name2) : void 0;
  } catch {
    return void 0;
  }
}

// lib/summary-config.js
import { stat as statAsync } from "node:fs/promises";
import { randomUUID as randomUUID7 } from "node:crypto";
import { mkdirSync as mkdirSync6, readFileSync as readFileSync7, renameSync as renameSync5, statSync as statSync6, unlinkSync as unlinkSync5, writeFileSync as writeFileSync5 } from "node:fs";
import { dirname as dirname6, join as join10, resolve as resolve7 } from "node:path";
import { homedir as homedir3 } from "node:os";
var CONFIG_VERSION = 1;
var MAX_BODY_BYTES = 64 * 1024;
var MAX_ID_LENGTH = 200;
var MAX_SUMMARY_CONFIG_CACHE_ENTRIES = 32;
var SUMMARY_CONFIG_CACHE = /* @__PURE__ */ new Map();
function cloneSummaryConfigEntry(value) {
  if (!value || typeof value !== "object") return value;
  const copy = { ...value };
  if (Array.isArray(copy.extraReferencePrefixes)) {
    copy.extraReferencePrefixes = [...copy.extraReferencePrefixes];
  }
  if (Array.isArray(copy.postCompactReinjectExcludeGlobs)) {
    copy.postCompactReinjectExcludeGlobs = [...copy.postCompactReinjectExcludeGlobs];
  }
  if (copy.postCompactReinjectWorkspaceOverrides && typeof copy.postCompactReinjectWorkspaceOverrides === "object" && !Array.isArray(copy.postCompactReinjectWorkspaceOverrides)) {
    copy.postCompactReinjectWorkspaceOverrides = { ...copy.postCompactReinjectWorkspaceOverrides };
  }
  if (copy.windowProviderMap && typeof copy.windowProviderMap === "object" && !Array.isArray(copy.windowProviderMap)) {
    copy.windowProviderMap = { ...copy.windowProviderMap };
  }
  if (Array.isArray(copy.modelPolicies)) {
    copy.modelPolicies = copy.modelPolicies.map((p) => p && typeof p === "object" ? { ...p } : p);
  }
  return copy;
}
function invalidateSummaryConfigCache(file) {
  if (!file) {
    SUMMARY_CONFIG_CACHE.clear();
    SUMMARY_CONFIG_WARNED_UNKNOWN.clear();
    return;
  }
  const abs = resolve7(file);
  SUMMARY_CONFIG_CACHE.delete(`${abs}\x000`);
  SUMMARY_CONFIG_CACHE.delete(`${abs}\x001`);
  const prefix = `${abs}\0`;
  for (const key of SUMMARY_CONFIG_WARNED_UNKNOWN) {
    if (key.startsWith(prefix)) SUMMARY_CONFIG_WARNED_UNKNOWN.delete(key);
  }
}
var HOT_NORMALIZERS = Object.freeze({
  largeWindowSoftCapTokens: resolveLargeWindowSoftCapTokens,
  idleNonHumanWakeupEnabled: normalizeIdleNonHumanWakeupEnabled,
  idleCompactionMinutes: normalizeIdleCompactionMinutes,
  summaryConcurrency: normalizeSummaryConcurrency,
  summaryCjkTokensPerChar: normalizeSummaryCjkTokensPerChar,
  sessionMemoryMaxCallsPerSession: normalizeSessionMemoryMaxCallsPerSession,
  archiveWarnBytes: normalizeArchiveWarnBytes,
  maxVisibleAttachmentBytes: normalizeMaxVisibleAttachmentBytes,
  maxVisibleImages: normalizeMaxVisibleImages,
  summaryReasoningEffort: normalizeSummaryReasoningEffort,
  pressureBreakerAction: normalizePressureBreakerAction,
  auditExhaustionPolicy: normalizeAuditExhaustionPolicy,
  auditCoverageScope: normalizeAuditCoverageScope,
  observationMaskingEnabled: normalizeObservationMaskingEnabled,
  postCompactReinjectEnabled: normalizePostCompactReinjectEnabled,
  persistedOutputEnabled: normalizePersistedOutputEnabled,
  microcompactEnabled: normalizeMicrocompactEnabled,
  snipEnabled: normalizeSnipEnabled,
  sessionMemoryMode: normalizeSessionMemoryMode,
  sessionMemoryEnabled: normalizeSessionMemoryEnabled,
  contextCollapseEnabled: normalizeContextCollapseEnabled
});
var RETRY_SETTING_KEYS = Object.freeze(Object.keys(SUMMARY_RETRY_SETTINGS));
var PRESERVED_INDEPENDENT_KEYS = Object.freeze([
  ...STANDALONE_BOOLEAN_SPECS.map((spec) => spec.key),
  ...HOT_ENUM_FIELD_SPECS.map((spec) => spec.key),
  ...HOT_NUMERIC_FIELD_SPECS.map((spec) => spec.key),
  ...HOT_BOOLEAN_TOGGLE_SPECS.map((spec) => spec.key),
  "extraReferencePrefixes",
  "postCompactReinjectExcludeGlobs",
  "postCompactReinjectWorkspaceOverrides",
  "windowFallback",
  "windowProviderMap",
  "modelPolicies"
]);
var KNOWN_SUMMARY_CONFIG_KEYS = /* @__PURE__ */ new Set([
  "version",
  "updatedAt",
  "summarizationProvider",
  "summarizationModel",
  "maxTokens",
  "thresholdRatio",
  "minimumReductionRatio",
  ...RETRY_SETTING_KEYS,
  ...PRESERVED_INDEPENDENT_KEYS
]);
var SUMMARY_CONFIG_TYPO_HINTS = /* @__PURE__ */ new Map([
  ["provider", "summarizationProvider"],
  ["model", "summarizationModel"],
  ["summaryProvider", "summarizationProvider"],
  ["summaryModel", "summarizationModel"],
  ["retries", "summaryRetryCount"],
  ["retryCount", "summaryRetryCount"],
  ["retryDelayMs", "summaryRetryDelayMs"],
  ["timeout", "summaryTimeoutMs"],
  ["timeoutMs", "summaryTimeoutMs"]
]);
var SUMMARY_CONFIG_WARNED_UNKNOWN = /* @__PURE__ */ new Set();
var MAX_SUMMARY_CONFIG_WARNED_UNKNOWN = 64;
function warnUnknownSummaryConfigKeys(file, parsed, options = {}) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const unknownKeys = Object.keys(parsed).filter((key) => !KNOWN_SUMMARY_CONFIG_KEYS.has(key)).sort();
  if (unknownKeys.length === 0) return;
  const dedupKey = `${resolve7(file)}\0${unknownKeys.join(",")}`;
  if (SUMMARY_CONFIG_WARNED_UNKNOWN.has(dedupKey)) return;
  if (SUMMARY_CONFIG_WARNED_UNKNOWN.size >= MAX_SUMMARY_CONFIG_WARNED_UNKNOWN) {
    const oldest = SUMMARY_CONFIG_WARNED_UNKNOWN.values().next().value;
    SUMMARY_CONFIG_WARNED_UNKNOWN.delete(oldest);
  }
  SUMMARY_CONFIG_WARNED_UNKNOWN.add(dedupKey);
  const formatted = unknownKeys.map((key) => {
    const hint = SUMMARY_CONFIG_TYPO_HINTS.get(key);
    return hint ? `"${key}" (did you mean "${hint}"?)` : `"${key}"`;
  });
  const msg = `[compaction-weave] summary-config.json contains unrecognized field(s): ${formatted.join(", ")}.`;
  if (typeof options.warn === "function") {
    options.warn(msg);
  } else if (typeof options.logger?.warn === "function") {
    options.logger.warn(msg);
  } else {
    console.warn(msg);
  }
}
var ID_RE = /^[A-Za-z0-9@][A-Za-z0-9._/@:+-]*$/;
var SummaryConfigError = class extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SummaryConfigError";
    this.code = code;
  }
};
function mergeSummaryConfig(rawEngine, savedSummary) {
  const config = { ...rawEngine && typeof rawEngine === "object" ? rawEngine : {} };
  if (!savedSummary || typeof savedSummary !== "object") return config;
  if (savedSummary.provider && savedSummary.model) {
    config.summarizationProvider = savedSummary.provider;
    config.summarizationModel = savedSummary.model;
  }
  if (savedSummary.maxTokens !== null && savedSummary.maxTokens !== void 0) {
    config.maxTokens = savedSummary.maxTokens;
  }
  for (const key of RETRY_SETTING_KEYS) {
    if (Number.isInteger(savedSummary[key])) config[key] = savedSummary[key];
  }
  if (savedSummary.idleCompactionMinutes !== void 0) {
    try {
      config.idleCompactionMinutes = normalizeIdleCompactionMinutes(savedSummary.idleCompactionMinutes);
    } catch (error) {
      throw new SummaryConfigError("INVALID_IDLE_COMPACTION_MINUTES", error.message);
    }
  }
  for (const spec of STANDALONE_BOOLEAN_SPECS) {
    if (savedSummary[spec.key] !== void 0) {
      if (typeof savedSummary[spec.key] !== "boolean") {
        throw new SummaryConfigError(spec.errorCode, spec.errorMessage);
      }
      config[spec.key] = savedSummary[spec.key];
    }
  }
  for (const spec of HOT_ENUM_FIELD_SPECS) {
    if (savedSummary[spec.key] !== void 0) {
      try {
        const raw = savedSummary[spec.key];
        config[spec.key] = HOT_NORMALIZERS[spec.key](typeof raw === "string" ? raw.trim() : raw);
      } catch (error) {
        throw new SummaryConfigError(spec.errorCode, error.message);
      }
    }
  }
  if (savedSummary.extraReferencePrefixes !== void 0) {
    try {
      config.extraReferencePrefixes = normalizeExtraReferencePrefixes(savedSummary.extraReferencePrefixes);
    } catch (error) {
      throw new SummaryConfigError("INVALID_EXTRA_REFERENCE_PREFIXES", error.message);
    }
  }
  if (savedSummary.postCompactReinjectExcludeGlobs !== void 0) {
    try {
      config.postCompactReinjectExcludeGlobs = normalizePostCompactReinjectExcludeGlobs(
        savedSummary.postCompactReinjectExcludeGlobs
      );
    } catch (error) {
      throw new SummaryConfigError("INVALID_POST_COMPACT_REINJECT_EXCLUDE_GLOBS", error.message);
    }
  }
  if (savedSummary.postCompactReinjectWorkspaceOverrides !== void 0) {
    try {
      config.postCompactReinjectWorkspaceOverrides = normalizePostCompactReinjectWorkspaceOverrides(
        savedSummary.postCompactReinjectWorkspaceOverrides
      );
    } catch (error) {
      throw new SummaryConfigError("INVALID_POST_COMPACT_REINJECT_WORKSPACE_OVERRIDES", error.message);
    }
  }
  if (savedSummary.windowFallback !== void 0) {
    try {
      config.windowFallback = normalizeWindowFallbackSetting(savedSummary.windowFallback);
    } catch (error) {
      throw new SummaryConfigError("INVALID_WINDOW_FALLBACK", error.message);
    }
  }
  if (savedSummary.windowProviderMap !== void 0) {
    try {
      const savedMap = normalizeWindowProviderMapSetting(savedSummary.windowProviderMap);
      const rawMap = rawEngine?.windowProviderMap && typeof rawEngine.windowProviderMap === "object" && !Array.isArray(rawEngine.windowProviderMap) ? rawEngine.windowProviderMap : {};
      config.windowProviderMap = { ...rawMap, ...savedMap };
    } catch (error) {
      throw new SummaryConfigError("INVALID_WINDOW_PROVIDER_MAP", error.message);
    }
  }
  if (savedSummary.modelPolicies !== void 0) {
    try {
      config.modelPolicies = [...normalizeModelPolicies(savedSummary.modelPolicies)];
    } catch (error) {
      throw new SummaryConfigError("INVALID_MODEL_POLICIES", error.message);
    }
  }
  for (const spec of [...HOT_NUMERIC_FIELD_SPECS, ...HOT_BOOLEAN_TOGGLE_SPECS]) {
    if (spec.key === "idleCompactionMinutes") continue;
    if (savedSummary[spec.key] !== void 0) {
      try {
        config[spec.key] = HOT_NORMALIZERS[spec.key](savedSummary[spec.key]);
      } catch (error) {
        throw new SummaryConfigError(spec.errorCode, error.message);
      }
    }
  }
  for (const key of ["minimumReductionRatio", "thresholdRatio"]) {
    if (typeof savedSummary[key] === "number" && Number.isFinite(savedSummary[key])) config[key] = savedSummary[key];
  }
  const hasSavedMode = savedSummary.sessionMemoryMode !== void 0;
  const hasSavedEnabled = savedSummary.sessionMemoryEnabled !== void 0;
  if (hasSavedMode || hasSavedEnabled) {
    const syncedMode = resolveSessionMemoryMode(
      hasSavedMode ? { sessionMemoryMode: config.sessionMemoryMode } : { sessionMemoryEnabled: config.sessionMemoryEnabled }
    );
    config.sessionMemoryMode = syncedMode;
    config.sessionMemoryEnabled = syncedMode !== "off";
  }
  return config;
}
function defaultSummaryConfigPath() {
  const home = process.env.DSH_HOME ?? join10(homedir3(), ".dsh");
  return join10(home, "storages", "dsh-compaction-weave", "summary-config.json");
}
function textOf(value) {
  return typeof value === "string" ? value.trim() : "";
}
function maxTokensOf(value) {
  if (value === void 0 || value === null) return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_TOKENS_LIMIT) return null;
  return number;
}
function thresholdRatioOf(value) {
  if (value === void 0 || value === null) return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < MIN_THRESHOLD_RATIO || number > MAX_THRESHOLD_RATIO) return null;
  return Math.round(number * 1e4) / 1e4;
}
function minimumReductionRatioOf(value) {
  if (value === void 0 || value === null || typeof value === "string" && value.trim() === "") return null;
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(number) && number >= MIN_REDUCTION_RATIO && number <= MAX_REDUCTION_RATIO ? Math.round(number * 1e4) / 1e4 : null;
}
function invalidThresholdRatioInput(input) {
  const value = input?.thresholdRatio;
  if (value === void 0 || value === null) return false;
  if (typeof value === "string" && value.trim() === "") return false;
  return thresholdRatioOf(value) === null;
}
function retrySettingsOf(input) {
  const value = {};
  for (const [key, range] of Object.entries(SUMMARY_RETRY_SETTINGS)) {
    const raw = input?.[key];
    if (raw === void 0 || raw === null || typeof raw === "string" && raw.trim() === "") continue;
    const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < range.min || n > range.max) {
      return {
        ok: false,
        code: "INVALID_" + key.replace(/[A-Z]/g, (m) => "_" + m).toUpperCase(),
        message: `${key} must be an integer between ${range.min} and ${range.max}`
      };
    }
    value[key] = n;
  }
  return { ok: true, value };
}
function parseHotNumericSpec(raw, spec) {
  if (raw === null && spec.clearOnNull) return { skip: true };
  if (spec.ignoreBlankOrNull) {
    if (raw === void 0 || raw === null || typeof raw === "string" && raw.trim() === "") {
      return { skip: true };
    }
    const parsed2 = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
    return { skip: false, value: HOT_NORMALIZERS[spec.key](parsed2) };
  }
  if (raw === void 0) return { skip: true };
  const parsed = spec.acceptDigitString && typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  return { skip: false, value: HOT_NORMALIZERS[spec.key](parsed) };
}
function collectHotSettings(input) {
  const retry = retrySettingsOf(input);
  if (!retry.ok) return retry;
  const value = { ...retry.value };
  for (const spec of STANDALONE_BOOLEAN_SPECS) {
    const raw = input?.[spec.key];
    if (raw === void 0) continue;
    if (typeof raw !== "boolean") {
      return { ok: false, code: spec.errorCode, message: spec.errorMessage };
    }
    value[spec.key] = raw;
  }
  for (const spec of HOT_ENUM_FIELD_SPECS) {
    const raw = input?.[spec.key];
    if (raw === void 0) continue;
    try {
      value[spec.key] = HOT_NORMALIZERS[spec.key](typeof raw === "string" ? raw.trim() : raw);
    } catch (error) {
      return { ok: false, code: spec.errorCode, message: error.message };
    }
  }
  if (input?.extraReferencePrefixes !== void 0) {
    try {
      value.extraReferencePrefixes = [...normalizeExtraReferencePrefixes(input.extraReferencePrefixes)];
    } catch (error) {
      return { ok: false, code: "INVALID_EXTRA_REFERENCE_PREFIXES", message: error.message };
    }
  }
  if (input?.postCompactReinjectExcludeGlobs !== void 0) {
    try {
      value.postCompactReinjectExcludeGlobs = [
        ...normalizePostCompactReinjectExcludeGlobs(input.postCompactReinjectExcludeGlobs)
      ];
    } catch (error) {
      return { ok: false, code: "INVALID_POST_COMPACT_REINJECT_EXCLUDE_GLOBS", message: error.message };
    }
  }
  if (input?.postCompactReinjectWorkspaceOverrides !== void 0) {
    try {
      value.postCompactReinjectWorkspaceOverrides = {
        ...normalizePostCompactReinjectWorkspaceOverrides(input.postCompactReinjectWorkspaceOverrides)
      };
    } catch (error) {
      return { ok: false, code: "INVALID_POST_COMPACT_REINJECT_WORKSPACE_OVERRIDES", message: error.message };
    }
  }
  if (input?.windowFallback !== void 0) {
    try {
      const rawWf = input.windowFallback;
      const parsedWf = typeof rawWf === "string" && /^\d+$/.test(rawWf.trim()) ? Number(rawWf.trim()) : rawWf;
      value.windowFallback = normalizeWindowFallbackSetting(parsedWf);
    } catch (error) {
      return { ok: false, code: "INVALID_WINDOW_FALLBACK", message: error.message };
    }
  }
  if (input?.windowProviderMap !== void 0) {
    try {
      value.windowProviderMap = { ...normalizeWindowProviderMapSetting(input.windowProviderMap) };
    } catch (error) {
      return { ok: false, code: "INVALID_WINDOW_PROVIDER_MAP", message: error.message };
    }
  }
  if (input?.modelPolicies !== void 0) {
    try {
      value.modelPolicies = normalizeModelPolicies(input.modelPolicies).map((p) => ({ ...p }));
    } catch (error) {
      return { ok: false, code: "INVALID_MODEL_POLICIES", message: error.message };
    }
  }
  for (const spec of HOT_NUMERIC_FIELD_SPECS) {
    try {
      const parsed = parseHotNumericSpec(input?.[spec.key], spec);
      if (!parsed.skip) value[spec.key] = parsed.value;
    } catch (error) {
      return { ok: false, code: spec.errorCode, message: error.message };
    }
  }
  for (const spec of HOT_BOOLEAN_TOGGLE_SPECS) {
    const raw = input?.[spec.key];
    if (raw === void 0) continue;
    try {
      value[spec.key] = HOT_NORMALIZERS[spec.key](raw);
    } catch (error) {
      return { ok: false, code: spec.errorCode, message: error.message };
    }
  }
  return { ok: true, value };
}
function collectValidHotSettings(input) {
  const value = {};
  for (const key of [...RETRY_SETTING_KEYS, ...PRESERVED_INDEPENDENT_KEYS]) {
    if (!Object.hasOwn(input, key)) continue;
    const field = collectHotSettings({ [key]: input[key] });
    if (field.ok) Object.assign(value, field.value);
  }
  return { ok: true, value };
}
function isSummaryOverrideCleared(value) {
  return value.maxTokens === null && value.thresholdRatio === null && value.minimumReductionRatio === void 0 && PRESERVED_INDEPENDENT_KEYS.every((key) => value[key] === void 0) && RETRY_SETTING_KEYS.every((key) => value[key] === void 0);
}
function validateSummaryConfig(input) {
  const sanitizedInput = input && typeof input === "object" ? { ...input } : input;
  if (sanitizedInput && typeof sanitizedInput === "object") {
    delete sanitizedInput.auditSemanticVerifier;
  }
  const hot = collectHotSettings(sanitizedInput);
  if (!hot.ok) return hot;
  const provider = textOf(sanitizedInput?.provider ?? sanitizedInput?.summarizationProvider);
  const model = textOf(sanitizedInput?.model ?? sanitizedInput?.summarizationModel);
  const maxTokens = maxTokensOf(sanitizedInput?.maxTokens);
  const thresholdRatio = thresholdRatioOf(sanitizedInput?.thresholdRatio);
  const minimumReductionRatio = minimumReductionRatioOf(sanitizedInput?.minimumReductionRatio);
  if (input?.minimumReductionRatio !== void 0 && input?.minimumReductionRatio !== null && !(typeof input.minimumReductionRatio === "string" && input.minimumReductionRatio.trim() === "") && minimumReductionRatio === null) {
    return {
      ok: false,
      code: "INVALID_MINIMUM_REDUCTION_RATIO",
      message: `minimumReductionRatio must be a number between ${MIN_REDUCTION_RATIO} and ${MAX_REDUCTION_RATIO}`
    };
  }
  if (maxTokens === null && input?.maxTokens !== void 0 && input?.maxTokens !== null && !(typeof input.maxTokens === "string" && input.maxTokens.trim() === "")) {
    return { ok: false, code: "INVALID_MAX_TOKENS", message: `maxTokens must be an integer between 1 and ${MAX_TOKENS_LIMIT}` };
  }
  if (invalidThresholdRatioInput(input)) {
    return {
      ok: false,
      code: "INVALID_THRESHOLD_RATIO",
      message: `thresholdRatio must be a number between ${MIN_THRESHOLD_RATIO} and ${MAX_THRESHOLD_RATIO}`
    };
  }
  if (!provider && !model) {
    return {
      ok: true,
      value: {
        provider: "",
        model: "",
        maxTokens,
        thresholdRatio,
        ...hot.value,
        ...minimumReductionRatio === null ? {} : { minimumReductionRatio }
      }
    };
  }
  if (!provider || !model) {
    return { ok: false, code: "SUMMARY_PAIR_REQUIRED", message: "provider and model must be set together or left empty together" };
  }
  if (provider.length > MAX_ID_LENGTH || !ID_RE.test(provider)) {
    return { ok: false, code: "INVALID_PROVIDER", message: "provider contains unsupported characters or is too long" };
  }
  if (model.length > MAX_ID_LENGTH || !ID_RE.test(model)) {
    return { ok: false, code: "INVALID_MODEL", message: "model contains unsupported characters or is too long" };
  }
  return {
    ok: true,
    value: {
      provider,
      model,
      maxTokens,
      thresholdRatio,
      ...hot.value,
      ...minimumReductionRatio === null ? {} : { minimumReductionRatio }
    }
  };
}
function readSummaryConfig(file = defaultSummaryConfigPath(), { strict = false, fileStat, statError: priorStatError, warn, logger } = {}) {
  const cacheKey = `${resolve7(file)}\0${strict ? "1" : "0"}`;
  let stamp = null;
  try {
    if (priorStatError) throw priorStatError;
    const st = fileStat ?? statSync6(file, { bigint: true });
    stamp = `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
    const cached = SUMMARY_CONFIG_CACHE.get(cacheKey);
    if (cached && cached.stamp === stamp) {
      return cloneSummaryConfigEntry(cached.value);
    }
  } catch (statError) {
    SUMMARY_CONFIG_CACHE.delete(cacheKey);
    if (statError?.code === "ENOENT") return null;
    if (strict) {
      const detail = safeErrorText(statError, "");
      const error = new SummaryConfigError(
        "INVALID_SAVED_SETTINGS",
        `Compaction settings could not be read safely${detail ? ` (${detail})` : ""}. Open Summary model settings and save them again; the pending input is retained.`
      );
      error.cause = statError;
      throw error;
    }
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync7(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== void 0 && parsed.version !== CONFIG_VERSION) {
      throw new Error("Invalid settings document.");
    }
    warnUnknownSummaryConfigKeys(file, parsed, { warn, logger });
    let result = null;
    if (parsed && typeof parsed === "object") {
      if (strict) {
        for (const key of ["summarizationProvider", "summarizationModel"]) {
          if (parsed[key] !== void 0 && typeof parsed[key] !== "string") throw new Error(`Invalid ${key}.`);
        }
        const verdict = validateSummaryConfig({ ...parsed, provider: parsed.summarizationProvider, model: parsed.summarizationModel });
        if (!verdict.ok) throw new Error(verdict.message);
      }
      const hot = strict ? collectHotSettings(parsed) : collectValidHotSettings(parsed);
      if (hot.ok) {
        let provider = textOf(parsed.summarizationProvider);
        let model = textOf(parsed.summarizationModel);
        if (provider === "" !== (model === "") || provider && (provider.length > MAX_ID_LENGTH || !ID_RE.test(provider)) || model && (model.length > MAX_ID_LENGTH || !ID_RE.test(model))) {
          provider = "";
          model = "";
        }
        const thresholdRatio = thresholdRatioOf(parsed.thresholdRatio);
        const minimumReductionRatio = minimumReductionRatioOf(parsed.minimumReductionRatio);
        const maxTokens = maxTokensOf(parsed.maxTokens);
        const allEmpty = !provider && !model && thresholdRatio === null && minimumReductionRatio === null && maxTokens === null && Object.keys(hot.value).length === 0;
        const mismatchPair = provider === "" !== (model === "");
        const badProvider = Boolean(provider && (provider.length > MAX_ID_LENGTH || !ID_RE.test(provider)));
        const badModel = Boolean(model && (model.length > MAX_ID_LENGTH || !ID_RE.test(model)));
        if (!allEmpty && !mismatchPair && !badProvider && !badModel) {
          result = {
            provider,
            model,
            maxTokens,
            thresholdRatio,
            ...hot.value,
            ...minimumReductionRatio === null ? {} : { minimumReductionRatio }
          };
        }
      }
    }
    setBoundedMap(
      SUMMARY_CONFIG_CACHE,
      cacheKey,
      { stamp, value: cloneSummaryConfigEntry(result) },
      MAX_SUMMARY_CONFIG_CACHE_ENTRIES
    );
    return cloneSummaryConfigEntry(result);
  } catch (cause) {
    SUMMARY_CONFIG_CACHE.delete(cacheKey);
    if (strict && cause?.code !== "ENOENT") {
      const detail = safeErrorText(cause, "");
      const error = new SummaryConfigError(
        "INVALID_SAVED_SETTINGS",
        `Compaction settings could not be read safely${detail ? ` (${detail})` : ""}. Open Summary model settings and save them again; the pending input is retained.`
      );
      error.cause = cause;
      throw error;
    }
    return null;
  }
}
function writeSummaryConfig(file, value) {
  const hot = collectHotSettings(value);
  if (!hot.ok) throw new SummaryConfigError(hot.code, hot.message);
  const provider = textOf(value?.provider);
  const model = textOf(value?.model);
  const maxTokens = maxTokensOf(value?.maxTokens);
  const thresholdRatio = thresholdRatioOf(value?.thresholdRatio);
  const minimumReductionRatio = minimumReductionRatioOf(value?.minimumReductionRatio);
  const payload = {
    version: CONFIG_VERSION,
    ...hot.value,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    ...provider && model ? { summarizationProvider: provider, summarizationModel: model } : {},
    ...maxTokens === null ? {} : { maxTokens },
    ...thresholdRatio === null ? {} : { thresholdRatio },
    ...minimumReductionRatio === null ? {} : { minimumReductionRatio }
  };
  const body = JSON.stringify(payload, null, 2) + "\n";
  mkdirSync6(dirname6(file), { recursive: true, mode: 448 });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID7()}`;
  try {
    writeFileSync5(temporary, body, { encoding: "utf8", mode: 384 });
    try {
      renameSync5(temporary, file);
    } catch {
      writeFileSync5(file, body, { encoding: "utf8", mode: 384 });
      try {
        unlinkSync5(temporary);
      } catch {
      }
    }
  } finally {
    invalidateSummaryConfigCache(file);
  }
}
async function listCatalogProviders(llm) {
  if (!llm || typeof llm.listProviders !== "function") {
    throw new SummaryConfigError("MODELS_UNAVAILABLE", "the host LLM catalog is unavailable");
  }
  const providers = [];
  for (const info of llm.listProviders() ?? []) {
    const provider = typeof info?.id === "string" ? info.id : typeof info?.provider === "string" ? info.provider : "";
    if (!provider) continue;
    let models = [];
    try {
      models = typeof llm.listModels === "function" ? await llm.listModels(provider) : [];
    } catch {
      models = [];
    }
    providers.push({
      provider,
      name: typeof info?.name === "string" && info.name ? info.name : provider,
      models: (Array.isArray(models) ? models : []).filter((model) => model && typeof model.id === "string" && model.id.length > 0).map((model) => ({ id: model.id, name: typeof model.name === "string" && model.name ? model.name : model.id }))
    });
  }
  return { providers };
}
async function handleSummaryConfigRpc(payload, file = defaultSummaryConfigPath(), llm = null, validateMerged = null) {
  const method = typeof payload?.method === "string" ? payload.method : "";
  if (method === "get") {
    return {
      config: readSummaryConfig(file),
      presets: EXPERIENCE_PRESETS,
      sessionMemoryModes: SESSION_MEMORY_MODES,
      cleared: false,
      restartRequired: false
    };
  }
  if (method === "models") {
    return listCatalogProviders(llm);
  }
  if (method === "set") {
    const rawParams = payload?.params && typeof payload.params === "object" ? payload.params : {};
    const clearable = /* @__PURE__ */ new Set(["maxTokens", "thresholdRatio", "minimumReductionRatio", "auditSemanticVerifier", ...RETRY_SETTING_KEYS, ...PRESERVED_INDEPENDENT_KEYS]);
    if (rawParams.clear !== void 0 && (!Array.isArray(rawParams.clear) || rawParams.clear.some((key) => typeof key !== "string" || !clearable.has(key)))) {
      throw new SummaryConfigError("INVALID_CLEAR_SETTINGS", "clear must be an array of optional settings keys");
    }
    const clearedKeys = new Set(rawParams.clear ?? []);
    for (const key of [
      ...RETRY_SETTING_KEYS,
      ...HOT_NUMERIC_FIELD_SPECS.filter((spec) => spec.ignoreBlankOrNull || spec.clearOnNull).map((spec) => spec.key),
      "windowFallback",
      "windowProviderMap",
      "modelPolicies"
    ]) {
      if (rawParams[key] === null) clearedKeys.add(key);
    }
    const hasProviderKey = Object.hasOwn(rawParams, "provider") || Object.hasOwn(rawParams, "summarizationProvider");
    const hasModelKey = Object.hasOwn(rawParams, "model") || Object.hasOwn(rawParams, "summarizationModel");
    const isExplicitModelClear = hasProviderKey && hasModelKey && !textOf(rawParams.provider ?? rawParams.summarizationProvider) && !textOf(rawParams.model ?? rawParams.summarizationModel);
    const hasExplicitMaxTokens = !clearedKeys.has("maxTokens") && Object.hasOwn(rawParams, "maxTokens") && rawParams.maxTokens !== null && rawParams.maxTokens !== void 0 && !(typeof rawParams.maxTokens === "string" && rawParams.maxTokens.trim() === "");
    const mergedParams = { ...rawParams };
    delete mergedParams.clear;
    delete mergedParams.auditSemanticVerifier;
    for (const key of clearedKeys) delete mergedParams[key];
    if (isExplicitModelClear && !hasExplicitMaxTokens) mergedParams.maxTokens = null;
    const previous = readSummaryConfig(file);
    if (previous) {
      if (!hasProviderKey && !hasModelKey && previous.provider && previous.model) {
        mergedParams.provider = previous.provider;
        mergedParams.model = previous.model;
      }
      if (!isExplicitModelClear && !clearedKeys.has("maxTokens") && !Object.hasOwn(rawParams, "maxTokens") && previous.maxTokens !== null && previous.maxTokens !== void 0) {
        mergedParams.maxTokens = previous.maxTokens;
      }
      if (!clearedKeys.has("thresholdRatio") && !Object.hasOwn(rawParams, "thresholdRatio") && previous.thresholdRatio !== null && previous.thresholdRatio !== void 0) {
        mergedParams.thresholdRatio = previous.thresholdRatio;
      }
      if (!Object.hasOwn(rawParams, "minimumReductionRatio") && !clearedKeys.has("minimumReductionRatio") && previous.minimumReductionRatio !== void 0 && previous.minimumReductionRatio !== null) {
        mergedParams.minimumReductionRatio = previous.minimumReductionRatio;
      }
    }
    const verdict = validateSummaryConfig(mergedParams);
    if (!verdict.ok) throw new SummaryConfigError(verdict.code, verdict.message);
    const value = verdict.value;
    const explicitMode = Object.hasOwn(rawParams, "sessionMemoryMode") && !clearedKeys.has("sessionMemoryMode");
    const explicitEnabled = Object.hasOwn(rawParams, "sessionMemoryEnabled") && !clearedKeys.has("sessionMemoryEnabled");
    if (explicitMode) {
      value.sessionMemoryEnabled = value.sessionMemoryMode !== "off";
    } else if (explicitEnabled) {
      value.sessionMemoryMode = value.sessionMemoryEnabled ? "continuous" : "off";
    } else if (clearedKeys.has("sessionMemoryMode") || clearedKeys.has("sessionMemoryEnabled")) {
      clearedKeys.add("sessionMemoryMode");
      clearedKeys.add("sessionMemoryEnabled");
    }
    const preservedOnPartialSet = [...RETRY_SETTING_KEYS, ...PRESERVED_INDEPENDENT_KEYS];
    if (previous && preservedOnPartialSet.some((key) => value[key] === void 0)) {
      for (const key of preservedOnPartialSet) {
        if (!clearedKeys.has(key) && !Object.hasOwn(rawParams, key) && value[key] === void 0 && previous[key] !== void 0) {
          value[key] = previous[key];
        }
      }
    }
    validateMerged?.(value);
    writeSummaryConfig(file, value);
    if (!value.provider && !value.model) {
      const cleared = isSummaryOverrideCleared(value);
      return { config: cleared ? null : value, cleared, restartRequired: false };
    }
    return { config: value, cleared: false, restartRequired: false };
  }
  if (method === "clear") {
    const previous = readSummaryConfig(file);
    if (!previous) {
      return { config: null, cleared: true, restartRequired: false };
    }
    const clearedValue = {
      provider: "",
      model: "",
      maxTokens: null,
      thresholdRatio: previous.thresholdRatio ?? null
    };
    if (previous.minimumReductionRatio !== void 0) {
      clearedValue.minimumReductionRatio = previous.minimumReductionRatio;
    }
    for (const key of [...RETRY_SETTING_KEYS, ...PRESERVED_INDEPENDENT_KEYS]) {
      if (previous[key] !== void 0) clearedValue[key] = previous[key];
    }
    validateMerged?.(clearedValue);
    writeSummaryConfig(file, clearedValue);
    const cleared = isSummaryOverrideCleared(clearedValue);
    return { config: cleared ? null : clearedValue, cleared, restartRequired: false };
  }
  throw new SummaryConfigError("UNKNOWN_METHOD", `unknown settings method: ${method || "(empty)"}`);
}

// lib/command-heartbeat.js
import { AsyncLocalStorage as AsyncLocalStorage6 } from "node:async_hooks";
var REQUESTS_KEY = /* @__PURE__ */ Symbol.for("dsh-compaction-weave.commandHeartbeatRequests.v1");
var requests = globalThis[REQUESTS_KEY] ??= new AsyncLocalStorage6();
var COMMAND_HEARTBEAT_MS = 15e3;
function createCommandHeartbeatScope({ intervalMs = COMMAND_HEARTBEAT_MS } = {}) {
  const active = /* @__PURE__ */ new Set();
  let disposed = false;
  return {
    handle(request, response, next) {
      if (disposed || request?.method !== "POST" || request.url?.split("?")[0] !== "/api/commands/execute") return next();
      return requests.run({ response, intervalMs, active, available: () => !disposed }, next);
    },
    dispose() {
      disposed = true;
      for (const stop of [...active]) stop();
    }
  };
}
function installCommandHeartbeat(ctx) {
  if (typeof ctx?.on !== "function" || typeof ctx?.effect !== "function") return;
  const scope = createCommandHeartbeatScope();
  const remove = ctx.on("connection/request", (request, response, next) => scope.handle(request, response, next), { global: true });
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    scope.dispose();
    if (typeof remove === "function") remove();
  };
  ctx.effect(() => dispose);
  return dispose;
}

// lib/progress-tracker.js
import { AsyncLocalStorage as AsyncLocalStorage7 } from "node:async_hooks";
import { randomUUID as randomUUID8 } from "node:crypto";
var PROGRESS_PHASES = Object.freeze([
  "idle",
  "detecting",
  "backing_up",
  "masking",
  "planning",
  "summarizing",
  "folding",
  "continuing",
  "auditing",
  "committing",
  "migrating",
  "restoring",
  "done",
  "error"
]);
var PHASE_SET = new Set(PROGRESS_PHASES);
var TRIGGER_SET = /* @__PURE__ */ new Set([
  "manual",
  "pressure",
  "context-overflow",
  "idle",
  "proactive",
  "migration",
  "restore"
]);
var DEFAULT_MAX_SESSIONS = 256;
var DEFAULT_DONE_TTL_MS = 6e4;
var DEFAULT_ERROR_TTL_MS = 6e4;
var MAX_MESSAGE_CHARS = 240;
var MAX_MESSAGE_PARAMS = 16;
var SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
var SAFE_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
var SAFE_ROUTE_RE = /^[A-Za-z0-9@][A-Za-z0-9._/@:+-]{0,199}$/;
var GENERIC_RETRY_ERROR_CODES = /* @__PURE__ */ new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AggregateError",
  "ERROR",
  "UNKNOWN"
]);
function safeRetryReasonCode(value) {
  if (value === null) return null;
  if (typeof value !== "string") return void 0;
  const trimmed = value.trim();
  if (!isSafeDiagnosticCode(trimmed) || GENERIC_RETRY_ERROR_CODES.has(trimmed)) {
    return void 0;
  }
  return trimmed;
}
function safeNonNegInt(value) {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return void 0;
}
function safePositiveInt(value) {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return void 0;
}
function safeBool(value) {
  return typeof value === "boolean" ? value : void 0;
}
function safePercent(value) {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.min(100, Math.round(value)));
  }
  return void 0;
}
function safeTrigger(value) {
  if (value === null) return null;
  return typeof value === "string" && TRIGGER_SET.has(value) ? value : void 0;
}
function safePhase(value) {
  return typeof value === "string" && PHASE_SET.has(value) ? value : void 0;
}
function safeRoute2(value) {
  if (value === null) return null;
  if (typeof value !== "string") return void 0;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_ROUTE_RE.test(trimmed) || hasSecretPrefix(trimmed) || containsSecretCredential(trimmed)) {
    return null;
  }
  return trimmed;
}
function safeMessageKey(value) {
  if (value === null) return null;
  return typeof value === "string" && SAFE_KEY_RE.test(value) ? value : void 0;
}
function safeShortText(value) {
  if (value === null) return null;
  if (typeof value !== "string") return void 0;
  const redacted = redactCredentials(value, {
    pemReplacement: "[redacted-private-key]",
    tokenReplacement: "<redacted>"
  });
  const cleaned = redacted.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > MAX_MESSAGE_CHARS ? cleaned.slice(0, MAX_MESSAGE_CHARS - 1) + "\u2026" : cleaned;
}
function safeMessageParams(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return void 0;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (count >= MAX_MESSAGE_PARAMS) break;
    if (!SAFE_KEY_RE.test(k)) continue;
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
      count += 1;
    } else if (typeof v === "boolean" || v === null) {
      out[k] = v;
      count += 1;
    } else if (typeof v === "string" && v.length <= 80 && !containsSecretCredential(v) && !hasSecretPrefix(v)) {
      out[k] = v;
      count += 1;
    }
  }
  return out;
}
function safeErrorMeta(error) {
  if (!error || typeof error !== "object") return null;
  const rawCode = error.failureCode ?? error.code ?? error.name;
  const code = isSafeDiagnosticCode(rawCode) ? rawCode : "UNKNOWN";
  const statusOf = (e) => {
    const s = e?.status ?? e?.statusCode ?? e?.httpStatus ?? e?.response?.status;
    return Number.isInteger(s) && s >= 100 && s <= 599 ? s : void 0;
  };
  let status = statusOf(error);
  const failureCodes = [];
  const seen = /* @__PURE__ */ new Set();
  const pushCode = (c) => {
    if (typeof c === "string" && isSafeDiagnosticCode(c) && !failureCodes.includes(c) && failureCodes.length < 8) {
      failureCodes.push(c);
    }
  };
  for (let cur = error, depth = 0; cur && typeof cur === "object" && depth < 6 && !seen.has(cur); cur = cur.cause, depth += 1) {
    seen.add(cur);
    if (status === void 0) status = statusOf(cur);
    pushCode(cur.failureCode ?? cur.code);
    if (Array.isArray(cur.failureCodes)) cur.failureCodes.forEach(pushCode);
    if (Array.isArray(cur.failures)) {
      for (const f of cur.failures.slice(0, 4)) {
        if (status === void 0) status = statusOf(f);
        pushCode(f?.failureCode ?? f?.code);
      }
    }
  }
  const meta = { code };
  if (status !== void 0) meta.status = status;
  if (failureCodes.length > 0) meta.failureCodes = failureCodes;
  return meta;
}
function safeErrorObject(error) {
  if (!error) return { code: "UNKNOWN", message: "\u538B\u7F29\u672A\u5B8C\u6210\uFF08UNKNOWN\uFF09\u3002" };
  const rawCode = typeof error === "object" ? error.failureCode ?? error.code ?? error.name : null;
  const code = isSafeDiagnosticCode(rawCode) ? rawCode : "UNKNOWN";
  let message;
  try {
    message = safeShortText(
      typeof error === "object" ? failureExplanation(error) : `\u538B\u7F29\u672A\u5B8C\u6210\uFF08${code}\uFF09\u3002`
    );
  } catch {
    message = `\u538B\u7F29\u672A\u5B8C\u6210\uFF08${code}\uFF09\u3002`;
  }
  return { code, message: message || `\u538B\u7F29\u672A\u5B8C\u6210\uFF08${code}\uFF09\u3002` };
}
function sanitizeStreamPatch(prev, patch) {
  if (patch === null) return null;
  if (!patch || typeof patch !== "object") return prev;
  const base = prev ?? {
    chunks: 0,
    textChars: 0,
    reasoningChars: 0,
    firstChunkMs: null,
    idleMs: 0
  };
  const next = { ...base };
  for (const key of ["chunks", "textChars", "reasoningChars", "firstChunkMs", "idleMs"]) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const val = safeNonNegInt(patch[key]);
    if (val !== void 0) next[key] = val;
  }
  return next;
}
function sanitizeResumable(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawJobId = typeof raw.jobId === "string" ? raw.jobId.trim() : "";
  if (!rawJobId || !SAFE_ID_RE.test(rawJobId) || containsSecretCredential(rawJobId) || hasSecretPrefix(rawJobId)) {
    return null;
  }
  const rawStatus = typeof raw.status === "string" && SAFE_KEY_RE.test(raw.status) ? raw.status : null;
  const rawReason = typeof raw.interruptReason === "string" && SAFE_KEY_RE.test(raw.interruptReason) ? raw.interruptReason : null;
  const rawCode = isSafeDiagnosticCode(raw.lastErrorCode) ? raw.lastErrorCode : null;
  let updatedAt = null;
  if (typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)) {
    updatedAt = Math.floor(raw.updatedAt);
  } else if (typeof raw.updatedAt === "string" && raw.updatedAt.length > 0 && raw.updatedAt.length <= 64 && !containsSecretCredential(raw.updatedAt) && !hasSecretPrefix(raw.updatedAt)) {
    updatedAt = raw.updatedAt;
  }
  return {
    jobId: rawJobId,
    trigger: safeTrigger(raw.trigger) ?? null,
    status: rawStatus,
    interruptReason: rawReason,
    overallPercent: safePercent(raw.overallPercent) ?? 0,
    completedChunks: safeNonNegInt(raw.completedChunks) ?? 0,
    remainingNodes: safeNonNegInt(raw.remainingNodes) ?? 0,
    remainingTokens: safeNonNegInt(raw.remainingTokens) ?? null,
    initialTotalTokens: safeNonNegInt(raw.initialTotalTokens) ?? null,
    completedTokens: safeNonNegInt(raw.completedTokens) ?? null,
    updatedAt,
    canAutoResume: Boolean(raw.canAutoResume),
    lastErrorCode: rawCode,
    lastErrorMessage: safeShortText(raw.lastErrorMessage) ?? null,
    // Only server-defined states may cross the public status boundary.
    ...["verified_valid", "range_conflict", "invalid", "source_changed", "unverified_unloaded"].includes(raw.verificationState) ? { verificationState: raw.verificationState } : {},
    sourceChanged: raw.sourceChanged === true,
    orphanedPending: raw.orphanedPending === true,
    ...raw.orphanedPending === true ? { discardOnly: raw.discardOnly !== false } : {},
    ...Array.isArray(raw.seqRange) && raw.seqRange.length === 2 && Number.isSafeInteger(raw.seqRange[0]) && Number.isSafeInteger(raw.seqRange[1]) && raw.seqRange[0] >= 0 && raw.seqRange[1] >= 0 ? { seqRange: [raw.seqRange[0], raw.seqRange[1]] } : {}
  };
}
function sanitizeDiagnosticPath(value) {
  if (typeof value !== "string") return null;
  if (/[\r\n]/.test(value)) return null;
  const cleaned = redactCredentials(value, {
    pemReplacement: "[redacted-private-key]",
    tokenReplacement: "<redacted>"
  }).trim();
  if (!cleaned || cleaned.length > 512) return null;
  return cleaned;
}
function sanitizeBreaker(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const stopped = raw.stopped === true;
  const failures = safeNonNegInt(raw.failures) ?? 0;
  const breakerBypassed = raw.breakerBypassed === true;
  const pressureBreakerAction = ["confirm", "degrade", "block"].includes(raw.pressureBreakerAction) ? raw.pressureBreakerAction : "confirm";
  const lastFailureCode = typeof raw.lastFailureCode === "string" && isSafeDiagnosticCode(raw.lastFailureCode.trim()) ? raw.lastFailureCode.trim() : null;
  const lastDiagnosticId = typeof raw.lastDiagnosticId === "string" && SAFE_ID_RE.test(raw.lastDiagnosticId.trim()) ? raw.lastDiagnosticId.trim() : null;
  const lastDiagnosticPath = sanitizeDiagnosticPath(raw.lastDiagnosticPath);
  return {
    stopped,
    failures,
    breakerBypassed,
    pressureBreakerAction,
    lastFailureCode,
    lastDiagnosticId,
    lastDiagnosticPath
  };
}
function sanitizeArchiveWarning(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const totalBytes = safeNonNegInt(raw.totalBytes);
  const warnBytes = safeNonNegInt(raw.warnBytes);
  if (totalBytes === null || warnBytes === null || warnBytes <= 0 || totalBytes < warnBytes) {
    return null;
  }
  const legacyPlainSpanCount = safeNonNegInt(raw.legacyPlainSpanCount) ?? 0;
  return {
    warnExceeded: true,
    totalBytes,
    warnBytes,
    legacyPlainSpanCount
  };
}
function idleSnapshot(sessionId, extras = {}) {
  const breaker = sanitizeBreaker(extras.breaker);
  const biliConflict = sanitizeBiliConflict(extras.biliConflict);
  const archiveWarning = sanitizeArchiveWarning(extras.archiveWarning);
  return {
    active: false,
    runId: null,
    seq: 0,
    sessionId: typeof sessionId === "string" ? sessionId : null,
    trigger: null,
    phase: "idle",
    turn: null,
    startedAt: null,
    updatedAt: null,
    finishedAt: null,
    elapsedMs: 0,
    waveIndex: null,
    waveTotal: null,
    chunkIndex: null,
    chunkTotal: null,
    pageIndex: null,
    pageTotal: null,
    attempt: null,
    maxAttempts: null,
    retryReasonCode: null,
    auditFallbackCount: null,
    beforeTokens: null,
    currentTokens: null,
    targetTokens: null,
    overallPercent: null,
    overallProcessedTokens: null,
    overallTotalTokens: null,
    overallProcessedNodes: null,
    overallTotalNodes: null,
    maskedCount: 0,
    maskedTokensSaved: 0,
    auxInputTokens: null,
    auxReasoningTokens: null,
    auxCacheReadTokens: null,
    auxCacheWriteTokens: null,
    reinjectBytes: null,
    reinjectFiles: null,
    effectiveReinjectMaxBytes: null,
    summaryModel: null,
    stream: null,
    messageKey: null,
    messageParams: null,
    message: null,
    error: null,
    cancellable: false,
    concurrency: null,
    activeWorkers: null,
    rateLimited: false,
    reusedSessionMemory: false,
    resumable: sanitizeResumable(extras.resumable),
    breaker,
    stopped: breaker?.stopped === true,
    breakerBypassed: breaker?.breakerBypassed === true,
    pressureBreakerAction: breaker?.pressureBreakerAction ?? "confirm",
    lastFailureCode: breaker?.lastFailureCode ?? null,
    lastDiagnosticId: breaker?.lastDiagnosticId ?? null,
    lastDiagnosticPath: breaker?.lastDiagnosticPath ?? null,
    pluginVersion: PLUGIN_VERSION,
    ...biliConflict !== null ? { biliConflict } : {},
    ...archiveWarning !== null ? { archiveWarning } : {},
    ...extras.bili !== void 0 ? { bili: extras.bili } : {},
    ...extras.backup !== void 0 ? { backup: extras.backup } : {}
  };
}
var CompactionProgressTracker = class {
  /**
   * @param {{ maxSessions?: number, doneTtlMs?: number, errorTtlMs?: number, clock?: () => number }} [options]
   */
  constructor(options = {}) {
    this.maxSessions = Math.max(1, Math.floor(options.maxSessions ?? DEFAULT_MAX_SESSIONS));
    this.doneTtlMs = Math.max(0, Math.floor(options.doneTtlMs ?? DEFAULT_DONE_TTL_MS));
    this.errorTtlMs = Math.max(0, Math.floor(options.errorTtlMs ?? DEFAULT_ERROR_TTL_MS));
    this._clock = typeof options.clock === "function" ? options.clock : () => Date.now();
    this._records = /* @__PURE__ */ new Map();
    this._cancels = /* @__PURE__ */ new Map();
    this._scope = new AsyncLocalStorage7();
  }
  _touchLru(sessionId, record) {
    this._records.delete(sessionId);
    this._records.set(sessionId, record);
    this._evictIfNeeded();
  }
  _evictIfNeeded() {
    if (this._records.size <= this.maxSessions) return;
    const now = this._clock();
    for (const [id, rec] of this._records) {
      if (!rec.active && rec.expiresAt !== null && now >= rec.expiresAt) {
        this._records.delete(id);
        this._cancels.delete(id);
        if (this._records.size <= this.maxSessions) return;
      }
    }
    for (const [id, rec] of this._records) {
      if (!rec.active) {
        this._records.delete(id);
        this._cancels.delete(id);
        if (this._records.size <= this.maxSessions) return;
      }
    }
    while (this._records.size > this.maxSessions) {
      const oldest = this._records.keys().next().value;
      this._records.delete(oldest);
      this._cancels.delete(oldest);
    }
  }
  _getValidRecord(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const rec = this._records.get(sessionId);
    if (!rec) {
      this._cancels.delete(sessionId);
      return null;
    }
    const now = this._clock();
    if (!rec.active && rec.expiresAt !== null && now >= rec.expiresAt) {
      this._records.delete(sessionId);
      this._cancels.delete(sessionId);
      return null;
    }
    return rec;
  }
  _resolveExpectedRunId(sessionId, options) {
    const scoped = this._scope.getStore();
    if (scoped?.owner === this && scoped.sessionId === sessionId) {
      if (scoped.suppressed) return scoped.runId;
      if (typeof options?.runId === "string" && options.runId.length > 0) return options.runId;
      return scoped.runId;
    }
    if (typeof options?.runId === "string" && options.runId.length > 0) return options.runId;
    return null;
  }
  _applyAllowlistedPatch(record, patch, { accumulateAuxUsage = false } = {}) {
    if (!patch || typeof patch !== "object") return;
    const prevChunkIndex = record.chunkIndex;
    const prevPageIndex = record.pageIndex;
    const prevWaveIndex = record.waveIndex;
    if (Object.prototype.hasOwnProperty.call(patch, "trigger")) {
      const v = safeTrigger(patch.trigger);
      if (v !== void 0) record.trigger = v;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "phase")) {
      const v = safePhase(patch.phase);
      if (v !== void 0) record.phase = v;
    }
    for (const key of [
      "turn",
      "waveIndex",
      "waveTotal",
      "chunkIndex",
      "chunkTotal",
      "pageIndex",
      "pageTotal",
      "attempt",
      "maxAttempts",
      "auditFallbackCount",
      "beforeTokens",
      "currentTokens",
      "targetTokens",
      "maskedCount",
      "maskedTokensSaved",
      "reinjectBytes",
      "reinjectFiles",
      "effectiveReinjectMaxBytes"
    ]) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const v = safeNonNegInt(patch[key]);
      if (v !== void 0) record[key] = v;
    }
    for (const key of ["auxInputTokens", "auxReasoningTokens", "auxCacheReadTokens", "auxCacheWriteTokens"]) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const delta = safeNonNegInt(patch[key]);
      if (delta === void 0) continue;
      if (delta === null) {
        if (!accumulateAuxUsage || !record.active) record[key] = null;
      } else {
        record[key] = accumulateAuxUsage && record.active ? (record[key] ?? 0) + delta : delta;
      }
    }
    const indexAdvanced = record.chunkIndex !== null && record.chunkIndex !== prevChunkIndex || record.pageIndex !== null && record.pageIndex !== prevPageIndex || record.waveIndex !== null && record.waveIndex !== prevWaveIndex;
    if (Object.prototype.hasOwnProperty.call(patch, "retryReasonCode")) {
      const v = safeRetryReasonCode(patch.retryReasonCode);
      if (v !== void 0) record.retryReasonCode = v;
      else if (indexAdvanced) record.retryReasonCode = null;
    } else if (indexAdvanced) {
      record.retryReasonCode = null;
    }
    for (const key of ["overallTotalTokens", "overallTotalNodes"]) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const v = safeNonNegInt(patch[key]);
      if (v === void 0) continue;
      if (v === null) {
        if (!record.active) record[key] = null;
      } else {
        const prev = typeof record[key] === "number" ? record[key] : 0;
        record[key] = record.active ? Math.max(prev, v) : v;
      }
    }
    for (const [key, totalKey] of [
      ["overallProcessedTokens", "overallTotalTokens"],
      ["overallProcessedNodes", "overallTotalNodes"]
    ]) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const v = safeNonNegInt(patch[key]);
      if (v === void 0) continue;
      if (v === null) {
        if (!record.active) record[key] = null;
      } else {
        const prev = typeof record[key] === "number" ? record[key] : 0;
        const total = typeof record[totalKey] === "number" && record[totalKey] > 0 ? record[totalKey] : null;
        const clamped = total !== null ? Math.min(v, total) : v;
        record[key] = record.active ? Math.max(prev, clamped) : clamped;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, "overallPercent")) {
      const v = safePercent(patch.overallPercent);
      if (v !== void 0) {
        if (v === null) {
          if (!record.active) record.overallPercent = null;
        } else {
          const prev = typeof record.overallPercent === "number" ? record.overallPercent : 0;
          record.overallPercent = Math.max(prev, v);
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, "summaryModel")) {
      const v = safeRoute2(patch.summaryModel);
      if (v !== void 0) record.summaryModel = v;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "stream")) {
      record.stream = sanitizeStreamPatch(record.stream, patch.stream);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "messageKey")) {
      const v = safeMessageKey(patch.messageKey);
      if (v !== void 0) record.messageKey = v;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "messageParams")) {
      const v = safeMessageParams(patch.messageParams);
      if (v !== void 0) record.messageParams = v;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "message")) {
      const v = safeShortText(patch.message);
      if (v !== void 0) record.message = v;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "concurrency")) {
      const v = safePositiveInt(patch.concurrency);
      if (v !== void 0) record.concurrency = v;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "activeWorkers")) {
      const v = safeNonNegInt(patch.activeWorkers);
      if (v !== void 0) record.activeWorkers = v;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "rateLimited")) {
      const v = safeBool(patch.rateLimited);
      if (v !== void 0) record.rateLimited = v;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "reusedSessionMemory")) {
      const v = safeBool(patch.reusedSessionMemory);
      if (v !== void 0) record.reusedSessionMemory = v;
    }
  }
  /**
   * Run an async operation inside a tracked compaction/migration run scope.
   * Nested `withRun` calls for the same session join the parent `runId` so
   * multi-chunk / rolling-wave operations never flicker or reset `startedAt`.
   */
  async withRun(sessionId, meta = {}, fn) {
    if (typeof meta === "function") {
      fn = meta;
      meta = {};
    }
    if (typeof fn !== "function") {
      throw new TypeError("CompactionProgressTracker.withRun requires a callback function");
    }
    if (typeof sessionId !== "string" || !sessionId) {
      return fn(null);
    }
    const parent = this._scope.getStore();
    if (parent?.owner === this && parent.sessionId === sessionId) {
      const existing = this._records.get(sessionId);
      if (existing && existing.runId === parent.runId && existing.active) {
        this._applyAllowlistedPatch(existing, meta);
        existing.seq += 1;
        existing.updatedAt = this._clock();
        this._touchLru(sessionId, existing);
      }
      return fn(parent.suppressed ? null : parent.runId);
    }
    const prev = this._records.get(sessionId);
    if (prev?.active) {
      const suppressedRunId = randomUUID8();
      return this._scope.run({ owner: this, sessionId, runId: suppressedRunId, suppressed: true }, () => fn(null));
    }
    const now = this._clock();
    const runId = randomUUID8();
    const record = {
      active: true,
      runId,
      seq: (prev?.seq ?? 0) + 1,
      sessionId,
      trigger: safeTrigger(meta?.trigger) ?? null,
      phase: safePhase(meta?.phase) ?? "detecting",
      turn: safeNonNegInt(meta?.turn) ?? null,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      expiresAt: null,
      waveIndex: null,
      waveTotal: null,
      chunkIndex: null,
      chunkTotal: null,
      pageIndex: null,
      pageTotal: null,
      attempt: null,
      maxAttempts: null,
      retryReasonCode: null,
      auditFallbackCount: null,
      beforeTokens: null,
      currentTokens: null,
      targetTokens: null,
      overallPercent: safePercent(meta?.overallPercent) ?? 0,
      overallProcessedTokens: safeNonNegInt(meta?.overallProcessedTokens) ?? null,
      overallTotalTokens: safeNonNegInt(meta?.overallTotalTokens) ?? null,
      overallProcessedNodes: safeNonNegInt(meta?.overallProcessedNodes) ?? null,
      overallTotalNodes: safeNonNegInt(meta?.overallTotalNodes) ?? null,
      maskedCount: 0,
      maskedTokensSaved: 0,
      auxInputTokens: null,
      auxReasoningTokens: null,
      auxCacheReadTokens: null,
      auxCacheWriteTokens: null,
      reinjectBytes: null,
      reinjectFiles: null,
      effectiveReinjectMaxBytes: null,
      summaryModel: null,
      stream: null,
      messageKey: null,
      messageParams: null,
      message: null,
      error: null,
      concurrency: null,
      activeWorkers: null,
      rateLimited: false
    };
    this._cancels.delete(sessionId);
    this._applyAllowlistedPatch(record, meta);
    this._touchLru(sessionId, record);
    return this._scope.run({ owner: this, sessionId, runId }, async () => {
      try {
        const result = await fn(runId);
        const current = this._records.get(sessionId);
        if (current && current.runId === runId && current.active) {
          if (result?.deferred === true || result?.completed === false && result.remainingSeqsCount > 0) {
            this.clear(sessionId);
          } else {
            this.finish(sessionId, {}, { runId });
          }
        }
        return result;
      } catch (error) {
        const current = this._records.get(sessionId);
        if (current && current.runId === runId && current.active) {
          this.fail(sessionId, error, { runId });
        }
        throw error;
      }
    });
  }
  /**
   * Apply an allowlisted telemetry update to the active run for `sessionId`.
   * Ignores stale updates whose `runId` does not match the current active run.
   */
  update(sessionId, patch = {}, options = {}) {
    const rec = this._getValidRecord(sessionId);
    if (!rec || !rec.active) return false;
    const expectedRunId = this._resolveExpectedRunId(sessionId, options);
    if (expectedRunId !== null && rec.runId !== expectedRunId) return false;
    if (patch && (patch.phase === "done" || patch.phase === "error" || patch.phase === "idle")) {
      return false;
    }
    this._applyAllowlistedPatch(rec, patch, options);
    rec.seq += 1;
    rec.updatedAt = this._clock();
    this._touchLru(sessionId, rec);
    return true;
  }
  /**
   * Update numeric stream liveness metrics (never retains draft text or reasoning content).
   */
  updateStream(sessionId, streamPatch = {}, options = {}) {
    const rec = this._getValidRecord(sessionId);
    if (!rec || !rec.active) return false;
    const expectedRunId = this._resolveExpectedRunId(sessionId, options);
    if (expectedRunId !== null && rec.runId !== expectedRunId) return false;
    rec.stream = sanitizeStreamPatch(rec.stream, streamPatch);
    rec.seq += 1;
    rec.updatedAt = this._clock();
    this._touchLru(sessionId, rec);
    return true;
  }
  /**
   * Transition an active run to terminal `done` with bounded TTL retention.
   */
  finish(sessionId, patch = {}, options = {}) {
    const rec = this._getValidRecord(sessionId);
    if (!rec) return false;
    const expectedRunId = this._resolveExpectedRunId(sessionId, options);
    if (expectedRunId !== null && rec.runId !== expectedRunId) return false;
    const now = this._clock();
    this._applyAllowlistedPatch(rec, patch);
    rec.active = false;
    rec.phase = "done";
    rec.overallPercent = 100;
    if (typeof rec.overallTotalTokens === "number" && rec.overallTotalTokens > 0) {
      rec.overallProcessedTokens = rec.overallTotalTokens;
    }
    if (typeof rec.overallTotalNodes === "number" && rec.overallTotalNodes > 0) {
      rec.overallProcessedNodes = rec.overallTotalNodes;
    }
    rec.error = null;
    rec.retryReasonCode = null;
    if (rec.activeWorkers !== null) rec.activeWorkers = 0;
    rec.finishedAt = now;
    rec.updatedAt = now;
    rec.expiresAt = now + this.doneTtlMs;
    rec.seq += 1;
    this._cancels.delete(sessionId);
    this._touchLru(sessionId, rec);
    return true;
  }
  /**
   * Transition an active run to terminal `error` with allowlisted error metadata and TTL.
   */
  fail(sessionId, error, options = {}) {
    const rec = this._getValidRecord(sessionId);
    if (!rec) return false;
    const expectedRunId = this._resolveExpectedRunId(sessionId, options);
    if (expectedRunId !== null && rec.runId !== expectedRunId) return false;
    const now = this._clock();
    rec.active = false;
    rec.phase = "error";
    if (rec.activeWorkers !== null) rec.activeWorkers = 0;
    rec.error = safeErrorObject(error);
    rec.errorMeta = safeErrorMeta(error);
    rec.messageKey = "phase_error";
    rec.message = rec.error.message;
    rec.finishedAt = now;
    rec.updatedAt = now;
    rec.expiresAt = now + this.errorTtlMs;
    rec.seq += 1;
    this._cancels.delete(sessionId);
    this._touchLru(sessionId, rec);
    return true;
  }
  /**
   * Register an AbortController for the active run of `sessionId`.
   * Cleared automatically when the run finishes, fails, is cleared, or is replaced.
   */
  registerCancel(sessionId, runId, controller) {
    const scoped = this._scope.getStore();
    if (scoped?.owner === this && scoped.sessionId === sessionId && scoped.suppressed) {
      return false;
    }
    if (typeof sessionId !== "string" || !sessionId || typeof runId !== "string" || !runId || !controller || typeof controller.abort !== "function") {
      return false;
    }
    const rec = this._getValidRecord(sessionId);
    if (!rec || !rec.active || rec.runId !== runId) return false;
    const prev = this._cancels.get(sessionId);
    const controllers = prev && prev.runId === runId ? prev.controllers : /* @__PURE__ */ new Set();
    controllers.add(controller);
    this._cancels.set(sessionId, { runId, controller, controllers });
    rec.seq += 1;
    rec.updatedAt = this._clock();
    this._touchLru(sessionId, rec);
    return true;
  }
  /**
   * Abort the active run's registered AbortController if present.
   */
  cancelRun(sessionId, reason) {
    if (typeof sessionId !== "string" || !sessionId) {
      return { cancelled: false, runId: null };
    }
    const rec = this._getValidRecord(sessionId);
    if (!rec || !rec.active) {
      this._cancels.delete(sessionId);
      return { cancelled: false, runId: null };
    }
    const entry = this._cancels.get(sessionId);
    if (!entry || entry.runId !== rec.runId) {
      return { cancelled: false, runId: null };
    }
    this._cancels.delete(sessionId);
    const abortReason = reason instanceof Error ? reason : Object.assign(
      new Error(typeof reason === "string" && reason.trim() ? reason.trim() : "compaction cancelled by user"),
      { code: "ABORTED", userCancelled: true }
    );
    for (const controller of entry.controllers) {
      try {
        controller.abort(abortReason);
      } catch {
      }
    }
    rec.seq += 1;
    rec.updatedAt = this._clock();
    this._touchLru(sessionId, rec);
    return { cancelled: true, runId: entry.runId };
  }
  isCancellable(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return false;
    const rec = this._getValidRecord(sessionId);
    if (!rec || !rec.active) {
      this._cancels.delete(sessionId);
      return false;
    }
    const entry = this._cancels.get(sessionId);
    if (!entry || entry.runId !== rec.runId) return false;
    for (const c of entry.controllers) {
      if (c.signal?.aborted) return false;
    }
    return true;
  }
  hasActiveRun(sessionId) {
    const rec = this._getValidRecord(sessionId);
    return Boolean(rec && rec.active === true);
  }
  errorMetaFor(sessionId) {
    const rec = this._getValidRecord(sessionId);
    if (!rec?.errorMeta) return null;
    return {
      ...rec.errorMeta,
      ...rec.errorMeta.failureCodes ? { failureCodes: [...rec.errorMeta.failureCodes] } : {}
    };
  }
  clear(sessionId) {
    const scoped = this._scope.getStore();
    if (scoped?.owner === this && scoped.sessionId === sessionId && scoped.suppressed) {
      return;
    }
    if (typeof sessionId === "string") {
      this._records.delete(sessionId);
      this._cancels.delete(sessionId);
    }
  }
  /**
   * Return the unified backward-compatible `status` RPC snapshot for `sessionId`.
   */
  snapshot(sessionId, extras = {}) {
    const rec = this._getValidRecord(sessionId);
    if (!rec) return idleSnapshot(sessionId, extras);
    const now = this._clock();
    const endTime = rec.finishedAt ?? now;
    const breaker = sanitizeBreaker(extras.breaker);
    const biliConflict = sanitizeBiliConflict(extras.biliConflict);
    const archiveWarning = sanitizeArchiveWarning(extras.archiveWarning);
    return {
      active: rec.active,
      runId: rec.runId,
      seq: rec.seq,
      sessionId: rec.sessionId,
      trigger: rec.trigger,
      phase: rec.phase,
      turn: rec.turn,
      startedAt: rec.startedAt,
      updatedAt: rec.updatedAt,
      finishedAt: rec.finishedAt,
      elapsedMs: rec.startedAt === null ? 0 : Math.max(0, endTime - rec.startedAt),
      waveIndex: rec.waveIndex,
      waveTotal: rec.waveTotal,
      chunkIndex: rec.chunkIndex,
      chunkTotal: rec.chunkTotal,
      pageIndex: rec.pageIndex,
      pageTotal: rec.pageTotal,
      attempt: rec.attempt,
      maxAttempts: rec.maxAttempts,
      retryReasonCode: rec.retryReasonCode,
      auditFallbackCount: rec.auditFallbackCount,
      beforeTokens: rec.beforeTokens,
      currentTokens: rec.currentTokens,
      targetTokens: rec.targetTokens,
      overallPercent: rec.overallPercent,
      overallProcessedTokens: rec.overallProcessedTokens,
      overallTotalTokens: rec.overallTotalTokens,
      overallProcessedNodes: rec.overallProcessedNodes,
      overallTotalNodes: rec.overallTotalNodes,
      maskedCount: rec.maskedCount,
      maskedTokensSaved: rec.maskedTokensSaved,
      auxInputTokens: rec.auxInputTokens,
      auxReasoningTokens: rec.auxReasoningTokens,
      auxCacheReadTokens: rec.auxCacheReadTokens,
      auxCacheWriteTokens: rec.auxCacheWriteTokens,
      reinjectBytes: rec.reinjectBytes,
      reinjectFiles: rec.reinjectFiles,
      effectiveReinjectMaxBytes: rec.effectiveReinjectMaxBytes,
      summaryModel: rec.summaryModel,
      stream: rec.stream ? { ...rec.stream } : null,
      messageKey: rec.messageKey,
      messageParams: rec.messageParams ? { ...rec.messageParams } : null,
      message: rec.message,
      error: rec.error ? { ...rec.error } : null,
      cancellable: this.isCancellable(sessionId),
      concurrency: rec.concurrency,
      activeWorkers: rec.activeWorkers,
      rateLimited: rec.rateLimited,
      reusedSessionMemory: rec.reusedSessionMemory === true,
      resumable: sanitizeResumable(extras.resumable),
      breaker,
      stopped: breaker?.stopped === true,
      breakerBypassed: breaker?.breakerBypassed === true,
      pressureBreakerAction: breaker?.pressureBreakerAction ?? "confirm",
      lastFailureCode: breaker?.lastFailureCode ?? null,
      lastDiagnosticId: breaker?.lastDiagnosticId ?? null,
      lastDiagnosticPath: breaker?.lastDiagnosticPath ?? null,
      pluginVersion: PLUGIN_VERSION,
      ...biliConflict !== null ? { biliConflict } : {},
      ...archiveWarning !== null ? { archiveWarning } : {},
      ...extras.bili !== void 0 ? { bili: extras.bili } : {},
      ...extras.backup !== void 0 ? { backup: extras.backup } : {}
    };
  }
};

// lib/index-config-patch.js
var OFFICIAL_ENGINE_PACKAGES = /* @__PURE__ */ new Set(["@deepseek-ai/dsh-compaction-basic"]);
var OFFICIAL_TOOL_PRUNER_PACKAGES = /* @__PURE__ */ new Set([
  "@deepseek-ai/dsh-tool-result-pruner",
  "@deepseek-ai/dsh-compaction-tool-result-pruner"
]);
var COMMAND_COMPACT_PACKAGE = "@deepseek-ai/dsh-command-compact";
var ENGINE_SPECIFIER = "dsh-compaction-weave/engine";
var COMMAND_SPECIFIER = "dsh-compaction-weave/command-compact";
var WEAVE_PLUGIN_NAME_RE = /^(?:@[^/]+\/)?dsh-compaction-weave(?:$|\/)|^compaction-weave$/i;
function pluginRowsOf(resolved) {
  if (Array.isArray(resolved)) return looksLikePluginRows(resolved) ? resolved : null;
  if (!resolved || typeof resolved !== "object") return null;
  if (Array.isArray(resolved.plugins)) return resolved.plugins;
  if (Array.isArray(resolved.config?.plugins)) return resolved.config.plugins;
  return null;
}
function withPluginRows(resolved, rows) {
  if (Array.isArray(resolved)) return rows;
  if (Array.isArray(resolved.plugins)) return { ...resolved, plugins: rows };
  return { ...resolved, config: { ...resolved.config, plugins: rows } };
}
function looksLikePluginRows(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  let rowLike = 0;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    if (typeof item.name === "string" || typeof item.id === "string") rowLike += 1;
  }
  return rowLike > 0;
}
function childRowsOf(row) {
  if (!row || typeof row !== "object") return null;
  if (row.disabled === true || row.enabled === false) return null;
  if (looksLikePluginRows(row.config)) return { key: "config", rows: row.config };
  if (row.config && typeof row.config === "object" && looksLikePluginRows(row.config.plugins)) {
    return { key: "plugins", rows: row.config.plugins };
  }
  return null;
}
function withChildRows(row, key, rows) {
  if (key === "config") return { ...row, config: rows };
  return { ...row, config: { ...row.config, plugins: rows } };
}
function hasReplaceableEngine(rows) {
  if (!Array.isArray(rows)) return false;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (typeof row.name === "string" && (OFFICIAL_ENGINE_PACKAGES.has(row.name) || row.name === ENGINE_SPECIFIER)) {
      return true;
    }
    const child = childRowsOf(row);
    if (child !== null && hasReplaceableEngine(child.rows)) return true;
  }
  return false;
}
function hasNonOfficialCompactionEngine(rows, inCompactionGroup = false, seen = /* @__PURE__ */ new Set()) {
  if (!Array.isArray(rows)) return false;
  for (const row of rows) {
    if (!row || typeof row !== "object" || seen.has(row)) continue;
    seen.add(row);
    if (row.disabled === true || row.enabled === false) continue;
    const rowName = typeof row.name === "string" ? row.name.trim() : "";
    const rowId = typeof row.id === "string" ? row.id.trim() : "";
    const child = childRowsOf(row);
    if (rowName === "cordis:group" || rowName === "@deepseek-ai/dsh-agent-preset") {
      if (child === null) continue;
      const nextInGroup = inCompactionGroup || rowName === "cordis:group" && rowId === "compaction";
      if (hasNonOfficialCompactionEngine(child.rows, nextInGroup, seen)) return true;
      continue;
    }
    const isKnownNonCustom = !rowName || OFFICIAL_ENGINE_PACKAGES.has(rowName) || rowName === ENGINE_SPECIFIER || rowName === COMMAND_COMPACT_PACKAGE || rowName === COMMAND_SPECIFIER || OFFICIAL_TOOL_PRUNER_PACKAGES.has(rowName) || WEAVE_PLUGIN_NAME_RE.test(rowName) || isBiliPluginName(rowName);
    if (!isKnownNonCustom && (inCompactionGroup || rowId === "compaction-basic" || rowId === "compaction" || /compaction/i.test(rowName))) return true;
    if (child !== null && hasNonOfficialCompactionEngine(child.rows, inCompactionGroup, seen)) {
      return true;
    }
  }
  return false;
}
function countEngineRows(rows, replaceable = hasReplaceableEngine(rows)) {
  if (!Array.isArray(rows)) return 0;
  let total = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const child = childRowsOf(row);
    const childReplaceable = child !== null && row.name === "@deepseek-ai/dsh-agent-preset" ? hasReplaceableEngine(child.rows) : replaceable;
    if (typeof row.name === "string" && (OFFICIAL_ENGINE_PACKAGES.has(row.name) || replaceable && row.name === COMMAND_COMPACT_PACKAGE)) {
      total += 1;
    }
    if (child !== null) total += countEngineRows(child.rows, childReplaceable);
  }
  return total;
}
function buildEngineRow(row, engineConfig, counts) {
  const config = {
    ...row.config && typeof row.config === "object" ? row.config : {},
    ...engineConfig
  };
  if (config.auto === false && engineConfig?.auto === void 0) counts.inheritedAutoFalse++;
  return { ...row, name: ENGINE_SPECIFIER, config };
}
function renameOfficialRows(rows, engineConfig) {
  const counts = { rewritten: 0, strippedDisabled: 0, inheritedAutoFalse: 0 };
  const plugins = rewriteRows(rows, hasReplaceableEngine(rows), (row) => {
    const replacement = buildEngineRow(row, engineConfig, counts);
    if (replacement.disabled === true) {
      delete replacement.disabled;
      counts.strippedDisabled++;
    }
    counts.rewritten++;
    return [replacement];
  });
  return plugins === rows ? null : { plugins, ...counts };
}
function injectBesideOfficial(rows, engineConfig) {
  const counts = { rewritten: 0, strippedDisabled: 0, inheritedAutoFalse: 0 };
  const plugins = rewriteRows(rows, hasReplaceableEngine(rows), (row, list, out) => {
    const weaveId = `${typeof row.id === "string" ? row.id : "compaction"}-weave`;
    const isSibling = (item) => item?.id === weaveId || item?.name === ENGINE_SPECIFIER;
    if (list.some(isSibling) || out.some(isSibling)) {
      if (row.disabled === true) return [row];
      counts.rewritten++;
      return [{ ...row, disabled: true }];
    }
    counts.rewritten++;
    const sibling = buildEngineRow(row, engineConfig, counts);
    delete sibling.disabled;
    return [{ ...row, disabled: true }, { ...sibling, id: weaveId }];
  });
  return plugins === rows ? null : { plugins, ...counts };
}
function rewriteRows(rows, replaceable, replaceEngine) {
  const out = [];
  for (const row of rows) {
    if (row?.name === COMMAND_COMPACT_PACKAGE && replaceable) {
      out.push({ ...row, name: COMMAND_SPECIFIER });
      continue;
    }
    if (OFFICIAL_ENGINE_PACKAGES.has(row?.name)) {
      out.push(...replaceEngine(row, rows, out));
      continue;
    }
    const child = childRowsOf(row);
    if (!child) {
      out.push(row);
      continue;
    }
    const eligible = row.name === "@deepseek-ai/dsh-agent-preset" ? hasReplaceableEngine(child.rows) : replaceable;
    const nested = rewriteRows(child.rows, eligible, replaceEngine);
    out.push(nested === child.rows ? row : withChildRows(row, child.key, nested));
  }
  return out.length === rows.length && out.every((row, i) => row === rows[i]) ? rows : out;
}
function* collectEngineConfigs(rows) {
  for (const row of rows) {
    if (row?.name === ENGINE_SPECIFIER) yield row.config ?? {};
    const nested = Array.isArray(row?.config) ? row.config : row?.config?.plugins;
    if (Array.isArray(nested)) yield* collectEngineConfigs(nested);
  }
}
function readEntryName(listenerThis, raw = void 0, resolved = void 0) {
  const getters = [
    () => listenerThis?.entry?.options?.name,
    () => listenerThis?.scope?.entry?.options?.name,
    () => listenerThis?.scope?.runtime?.name,
    () => listenerThis?.runtime?.name,
    () => listenerThis?.name,
    () => raw?.name,
    () => resolved?.name
  ];
  for (const readCandidate of getters) {
    try {
      const candidate = readCandidate();
      if (typeof candidate !== "string") continue;
      const cleaned = candidate.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
      if (cleaned.length > 0) return cleaned.slice(0, 120);
    } catch {
    }
  }
  return "unknown-entry";
}

// lib/index-http-rpc.js
import { randomBytes as randomBytes2, timingSafeEqual } from "node:crypto";
import { appendFile, chmod, mkdir as mkdir5, readFile as readFile3, rename as rename4, stat as stat5, writeFile as writeFile2 } from "node:fs/promises";
import { dirname as dirname7, join as join11 } from "node:path";
import { homedir as homedir4 } from "node:os";
var processRpcToken = null;
function getProcessRpcToken() {
  if (processRpcToken === null) {
    processRpcToken = randomBytes2(32).toString("base64url");
  }
  return processRpcToken;
}
var DUPLICATE_HEADER = /* @__PURE__ */ Symbol("duplicate-header");
function headerValues(request, name2) {
  const headers = request?.headers;
  if (!headers || typeof headers !== "object") return [];
  const lower = name2.toLowerCase();
  const out = [];
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const val = headers[key];
    if (val === void 0) continue;
    for (const item of Array.isArray(val) ? val : [val]) {
      if (item !== void 0) out.push(item);
    }
  }
  return out;
}
function singleHeaderOf(request, name2) {
  const values = headerValues(request, name2);
  if (values.length === 0) return void 0;
  if (values.length > 1) return DUPLICATE_HEADER;
  return values[0];
}
function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.setHeader("content-length", Buffer.byteLength(body));
  response.end(body);
}
function normalizeHostName(value) {
  return String(value ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
}
function isLoopbackHostName(hostname) {
  if (!hostname) return false;
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}
function isLoopbackRemoteAddress(remoteAddress) {
  if (typeof remoteAddress !== "string" || !remoteAddress.trim()) return false;
  const cleaned = remoteAddress.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const withoutZone = cleaned.includes("%") ? cleaned.slice(0, cleaned.indexOf("%")) : cleaned;
  if (withoutZone === "::1" || withoutZone === "localhost") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(withoutZone)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(withoutZone)) return true;
  return false;
}
function parseAuthority(hostText, protocol) {
  if (protocol !== "http:" && protocol !== "https:") return null;
  let url;
  try {
    url = new URL(`${protocol}//${hostText}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    return null;
  }
  return url;
}
function hasValidRpcToken(request, expectedToken) {
  if (typeof expectedToken !== "string" || expectedToken.length === 0) return false;
  const provided = singleHeaderOf(request, "x-weave-rpc-token");
  if (typeof provided !== "string") return false;
  const trimmed = provided.trim();
  if (trimmed.length === 0) return false;
  const providedBuf = Buffer.from(trimmed, "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}
function inspectFetchSite(request) {
  const tokens = [];
  for (const raw of headerValues(request, "sec-fetch-site")) {
    if (typeof raw !== "string") return { error: "invalid sec-fetch-site header" };
    for (const part of raw.split(",")) {
      const value = part.trim().toLowerCase();
      if (value) tokens.push(value);
    }
  }
  if (tokens.includes("cross-site") || tokens.includes("cross-origin")) return { error: "cross-site request refused" };
  return { hasFetchSite: tokens.length > 0, fetchSite: tokens.length === 1 ? tokens[0] : "" };
}
function resolveSummaryRpcAuthPolicy(request, rpcToken) {
  if (inspectFetchSite(request).error) return "deny";
  if (hasValidRpcToken(request, rpcToken) && isLoopbackRemoteAddress(request?.socket?.remoteAddress)) {
    return "anonymous";
  }
  return "required";
}
function classifyReferer(request, trimmedHost) {
  const referer = singleHeaderOf(request, "referer");
  if (referer === void 0) return "absent";
  if (referer === DUPLICATE_HEADER || typeof referer !== "string") return "invalid";
  const trimmed = referer.trim();
  if (!trimmed) return "absent";
  let refererUrl;
  try {
    refererUrl = new URL(trimmed);
  } catch {
    return "invalid";
  }
  if (refererUrl.protocol !== "http:" && refererUrl.protocol !== "https:") return "invalid";
  if (refererUrl.username || refererUrl.password) return "invalid";
  const expectedHost = parseAuthority(trimmedHost, refererUrl.protocol);
  return expectedHost !== null && refererUrl.host === expectedHost.host ? "same-origin" : "invalid";
}
function enforceSameOrigin(request, response, { webServer = null, hostAuthenticated = false, tokenAuthenticated = false, requireLoopbackHost = false } = {}) {
  const { error, hasFetchSite, fetchSite } = inspectFetchSite(request);
  if (error) {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: error } });
    return false;
  }
  const hostHeader = singleHeaderOf(request, "host");
  if (hostHeader === DUPLICATE_HEADER) {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "invalid host header" } });
    return false;
  }
  if (typeof hostHeader !== "string" || !hostHeader.trim()) {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "missing host header" } });
    return false;
  }
  const trimmedHost = hostHeader.trim();
  let parsedHost;
  try {
    parsedHost = new URL(`http://${trimmedHost}`);
  } catch {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "unparsable host header" } });
    return false;
  }
  if (parsedHost.username || parsedHost.password || parsedHost.pathname !== "/" || parsedHost.search || parsedHost.hash) {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "invalid host header" } });
    return false;
  }
  if (!hostAuthenticated) {
    const reqHostname = normalizeHostName(parsedHost.hostname);
    const boundHost = normalizeHostName(webServer?.host);
    const isAllowedHost = requireLoopbackHost ? isLoopbackHostName(reqHostname) : isLoopbackHostName(reqHostname) || boundHost.length > 0 && reqHostname === boundHost;
    if (!isAllowedHost) {
      sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "untrusted host refused" } });
      return false;
    }
  }
  const origin = singleHeaderOf(request, "origin");
  if (origin === DUPLICATE_HEADER) {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "invalid origin" } });
    return false;
  }
  if (typeof origin === "string" && origin.trim().toLowerCase() === "null") {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "opaque origin refused" } });
    return false;
  }
  if (origin === void 0 || origin === "") {
    if (hostAuthenticated || tokenAuthenticated) return true;
    const refererState = classifyReferer(request, trimmedHost);
    const hasSameOriginFetchSite = fetchSite === "same-origin" && refererState !== "invalid";
    const hasSameOriginReferer = refererState === "same-origin" && (!hasFetchSite || fetchSite === "same-origin");
    if (hasSameOriginFetchSite || hasSameOriginReferer) return true;
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "missing origin refused" } });
    return false;
  }
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "unparsable origin" } });
    return false;
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:" || !hostAuthenticated && request?.socket !== void 0 && originUrl.protocol !== (request.socket?.encrypted === true ? "https:" : "http:") || originUrl.username || originUrl.password || originUrl.pathname !== "/" || originUrl.search || originUrl.hash) {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "invalid origin" } });
    return false;
  }
  const expectedHost = parseAuthority(trimmedHost, originUrl.protocol);
  if (!expectedHost || originUrl.host !== expectedHost.host) {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "origin does not match host" } });
    return false;
  }
  return true;
}
function readBody(request) {
  return new Promise((resolve8, reject) => {
    const chunks = [];
    let bytes = 0;
    let tooLarge = false;
    request.on("data", (chunk) => {
      if (tooLarge) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        const error = new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`);
        error.code = "payload-too-large";
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!tooLarge) resolve8(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", reject);
  });
}
function resolveHostAdmission(request, conn, hostPeer) {
  const deny = (message, status = 403, code = "forbidden") => ({ status, error: { code, message } });
  const owner = (peer) => peer.principal?.kind === "owner" ? { hostAuthenticated: true } : deny("owner role required");
  if (hostPeer != null) {
    if (typeof hostPeer !== "object" || Array.isArray(hostPeer)) return deny("invalid host admission peer");
    return owner(hostPeer);
  }
  if (typeof conn?.admit === "function") {
    let admission;
    try {
      admission = conn.admit(request);
    } catch {
      return deny("host connection admission failed");
    }
    if (!admission || typeof admission !== "object" || Array.isArray(admission)) {
      return deny("invalid host admission response");
    }
    const { rejection: rejection2, peer } = admission;
    if (rejection2 === 401) return { hostAuthenticated: false };
    if (rejection2 != null) {
      const status = Number.isInteger(rejection2) && rejection2 >= 400 && rejection2 <= 599 ? rejection2 : 403;
      return deny("request refused by host connection policy", status);
    }
    if (!peer || typeof peer !== "object" || Array.isArray(peer)) return deny("invalid host admission response");
    return owner(peer);
  }
  if (typeof conn?.requestRejection !== "function") return { hostAuthenticated: false };
  let rejection;
  try {
    rejection = conn.requestRejection(request);
  } catch {
    return deny("host connection policy failed");
  }
  if (rejection === 401) return deny("authentication required", 401, "unauthorized");
  if (rejection !== void 0) return deny("request refused by host connection policy", rejection);
  const authorization = singleHeaderOf(request, "authorization");
  const principal = request?.peer?.principal ?? request?.principal ?? conn?.peer?.principal ?? conn?.principal;
  if (!isLoopbackRemoteAddress(request?.socket?.remoteAddress) || principal && principal.kind !== "owner") {
    return deny("local owner required");
  }
  const hostAuthenticated = typeof authorization === "string" && /^(?:Bearer|Basic) [A-Za-z0-9._~+/=-]+$/i.test(authorization);
  return { hostAuthenticated };
}
async function serveSummaryConfigRpc(request, response, dispatchRpc, guardOpts = {}) {
  const conn = typeof guardOpts?.getConnection === "function" ? guardOpts.getConnection() : null;
  const { status, error, hostAuthenticated } = resolveHostAdmission(request, conn, guardOpts?.hostPeer);
  if (error) return sendJson(response, status, { ok: false, error });
  if (!hostAuthenticated && !isLoopbackRemoteAddress(request?.socket?.remoteAddress)) {
    sendJson(response, 403, {
      ok: false,
      error: { code: "forbidden", message: "non-loopback request refused" }
    });
    return;
  }
  const tokenAuthenticated = hasValidRpcToken(request, guardOpts?.rpcToken);
  if (!enforceSameOrigin(request, response, {
    webServer: guardOpts?.webServer ?? null,
    hostAuthenticated,
    tokenAuthenticated,
    requireLoopbackHost: !hostAuthenticated
  })) return;
  if (!hostAuthenticated && headerValues(request, "x-weave-rpc-token").length > 0 && !tokenAuthenticated) {
    sendJson(response, 403, { ok: false, error: { code: "forbidden", message: "invalid rpc token" } });
    return;
  }
  if (!hostAuthenticated && !tokenAuthenticated) {
    sendJson(response, 401, {
      ok: false,
      error: { code: "unauthorized", message: "authentication required" }
    });
    return;
  }
  if (request?.method !== "POST") {
    sendJson(response, 405, { ok: false, error: { code: "method-not-allowed", message: "POST only" } });
    return;
  }
  const contentType = singleHeaderOf(request, "content-type");
  const mediaType = typeof contentType === "string" ? contentType.split(";", 1)[0].trim().toLowerCase() : "";
  if (mediaType !== "application/json") {
    sendJson(response, 415, {
      ok: false,
      error: { code: "unsupported-media-type", message: "content-type must be application/json" }
    });
    return;
  }
  let payload;
  try {
    const raw = await readBody(request);
    payload = raw === "" ? {} : JSON.parse(raw);
  } catch (error2) {
    const isTooLarge = error2?.code === "payload-too-large";
    const code = isTooLarge ? "payload-too-large" : "bad-request";
    sendJson(response, isTooLarge ? 413 : 400, {
      ok: false,
      error: { code, message: error2 instanceof Error ? error2.message : "bad request" }
    });
    return;
  }
  try {
    const value = await dispatchRpc(payload);
    sendJson(response, 200, { ok: true, value });
  } catch (error2) {
    sendJson(response, 200, {
      ok: false,
      error: {
        code: typeof error2?.code === "string" ? error2.code : "internal-error",
        message: redactCredentials(error2 instanceof Error ? error2.message : String(error2))
      }
    });
  }
}
function defaultReceiptPath() {
  const home = process.env.DSH_HOME ?? join11(homedir4(), ".dsh");
  return join11(home, "storages", "dsh-compaction-weave", "gate-receipts.jsonl");
}
var MAX_RECEIPT_BYTES = 256 * 1024;
var RECEIPT_TRIM_TARGET_BYTES = Math.floor(MAX_RECEIPT_BYTES * 0.75);
async function writeReceipt(file, record) {
  await mkdir5(dirname7(file), { recursive: true, mode: 448 });
  await appendFile(file, JSON.stringify({ ...record, entry: redactCredentials(record.entry) }) + "\n", { encoding: "utf8", mode: 384 });
  await chmod(file, 384).catch(() => {
  });
  const info = await stat5(file).catch(() => null);
  if (!info || info.size <= MAX_RECEIPT_BYTES) return;
  const raw = await readFile3(file, "utf8").catch(() => null);
  if (typeof raw !== "string") return;
  const lines = raw.split("\n").filter(Boolean);
  const kept = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] + "\n";
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (bytes + lineBytes > RECEIPT_TRIM_TARGET_BYTES && kept.length > 0) break;
    kept.push(line);
    bytes += lineBytes;
  }
  kept.reverse();
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile2(tmpFile, kept.join(""), { encoding: "utf8", mode: 384 });
  await chmod(tmpFile, 384).catch(() => {
  });
  await rename4(tmpFile, file);
}

// lib/index-runtime.js
import { dirname as dirname8, join as join12 } from "node:path";
function isSamePreset(a, b) {
  return Boolean(a && b && (a === b || a === `preset-${b}` || `preset-${a}` === b));
}
var resolveEnginePreset = (engine) => {
  const tryRead = (fn) => {
    try {
      return fn();
    } catch {
      return void 0;
    }
  };
  const context = tryRead(() => engine?.ctx);
  const presetService = tryRead(() => context?.get?.("agentPreset"));
  const registry = tryRead(() => context?.get?.("agentPresets"));
  const candidates = [
    () => presetService,
    () => presetService?.id,
    () => presetService?.getCurrent?.(),
    () => registry?.composedPreset?.(context),
    () => engine?.presetId,
    () => engine?.agentPreset,
    () => engine?.config?.agentPreset,
    () => context?.presetName,
    () => context?.agentPreset,
    () => context?.config?.agentPreset,
    () => context?.scope?.config?.agentPreset,
    () => context?.scope?.parent?.config?.id,
    () => context?.scope?.parent?.config?.agentPreset,
    () => context?.scope?.parent?.parent?.config?.id
  ];
  for (const candidate of candidates) {
    const value = tryRead(candidate);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const generations = tryRead(() => registry?.generations);
  if (generations instanceof Map) {
    const ancestors = /* @__PURE__ */ new Set();
    let fiber = tryRead(() => context?.fiber);
    while (fiber && !ancestors.has(fiber) && ancestors.size < 64) {
      ancestors.add(fiber);
      fiber = tryRead(() => fiber.parent?.fiber);
    }
    for (const generation of generations.values()) {
      const mount = tryRead(() => generation?.mount);
      if (!ancestors.has(tryRead(() => mount?.fiber))) continue;
      const id = tryRead(() => mount?.presetId);
      if (typeof id === "string" && id.trim()) return id.trim();
    }
  }
  return null;
};
function tryReadProperty(target, key) {
  try {
    return target?.[key];
  } catch {
    return void 0;
  }
}
function selectMethods(target, names) {
  const selected = {};
  for (const name2 of names) {
    const method = tryReadProperty(target, name2);
    if (typeof method === "function") selected[name2] = method.bind(target);
  }
  return selected;
}
function createSafeHookBus(hostCtx) {
  if (!hostCtx || typeof hostCtx !== "object") return null;
  const bus = selectMethods(hostCtx, ["serial", "parallel", "listeners", "emit"]);
  const events = selectMethods(tryReadProperty(hostCtx, "events"), ["dispatch"]);
  if (events.dispatch) bus.events = events;
  if (!Object.keys(bus).length) return null;
  const logger = selectMethods(tryReadProperty(hostCtx, "logger"), ["warn", "info", "error", "debug"]);
  if (Object.keys(logger).length) bus.logger = logger;
  return Object.freeze(bus);
}
function readSessionBudget(service, session) {
  const route = safeSessionRequestHeader(session)?.config;
  const spec = service._lastSpec?.get(session);
  const cfg = service.config ?? {};
  const routeMatchesSpec = (!route?.provider || route.provider === spec?.provider) && (!route?.model || route.model === spec?.model);
  const targetProvider = route?.provider ?? (routeMatchesSpec ? spec?.provider : void 0);
  const targetModel = route?.model ?? (routeMatchesSpec ? spec?.model : void 0);
  const policy = routeMatchesSpec && spec?.policy ? spec.policy : resolveTargetPolicy(cfg, targetProvider, targetModel);
  const summaryProvider = policy.summarizationProvider || null;
  const summaryModel = policy.summarizationModel || null;
  const fallbacksCount = Array.isArray(policy.summarizationFallbacks) ? policy.summarizationFallbacks.length : 0;
  const state = session?.id ? (() => {
    try {
      return service.sessionState?.read?.(session.id);
    } catch {
      return null;
    }
  })() : null;
  const skipOnceArmed = Boolean(typeof service.isSkipCompactionOnceArmed === "function" && service.isSkipCompactionOnceArmed(session));
  const extra = {
    thresholdRatio: typeof policy.thresholdRatio === "number" ? policy.thresholdRatio : null,
    summaryRoute: summaryProvider && summaryModel ? `${summaryProvider}/${summaryModel}` : "session",
    summarizationFallbacksCount: fallbacksCount,
    skipOnceArmed,
    stopped: Boolean(state?.stopped || service._stopped?.has?.(session?.id)),
    failures: Number.isSafeInteger(state?.failures) ? state.failures : 0,
    hasResumable: Boolean(state?.resumableCompaction && state.resumableCompaction.status !== "running"),
    hasPendingContinuation: Boolean(state?.continuationPending)
  };
  if (!routeMatchesSpec) return extra;
  return {
    ...extra,
    ...buildWindowBudgetStatus(spec),
    windowSource: spec?.windowSource ?? state?.window?.source ?? null,
    workingWindow: spec?.workingWindow ?? spec?.lockedWindow ?? spec?.contextWindow ?? state?.window?.safetyWindow ?? null,
    thresholdTokens: spec?.thresholdTokens ?? null
  };
}
function createPresetRegistry() {
  const presetOwnedEngines = /* @__PURE__ */ new Set();
  const deletePresetOwnedEngine = (presetId) => {
    const presetKey = typeof presetId === "string" ? presetId.trim() : "";
    if (!presetKey) return;
    for (const existing of Array.from(presetOwnedEngines)) {
      if (isSamePreset(existing, presetKey)) presetOwnedEngines.delete(existing);
    }
  };
  const recordPresetEngineOwnership = (presetId, rows) => {
    const presetKey = typeof presetId === "string" ? presetId.trim() : "";
    if (!presetKey) return;
    if (!hasReplaceableEngine(rows) && findEnabledBiliPluginRows(rows) === 0 && hasNonOfficialCompactionEngine(rows)) {
      addBoundedSet(presetOwnedEngines, presetKey, 256);
      return;
    }
    deletePresetOwnedEngine(presetKey);
  };
  function applyNestedPresetOwnership(rows, seen = /* @__PURE__ */ new Set()) {
    let hasPreset = false;
    for (const row of rows) {
      if (!row || typeof row !== "object" || seen.has(row)) continue;
      seen.add(row);
      const child = childRowsOf(row);
      if (row.name === "@deepseek-ai/dsh-agent-preset") {
        hasPreset = true;
        const id = [row.config?.id, row.config?.agentPreset, row.id].find((v) => typeof v === "string" && v.trim());
        if (row.disabled === true || row.enabled === false) {
          deletePresetOwnedEngine(id);
          continue;
        }
        if (child) recordPresetEngineOwnership(id, child.rows);
      }
      if (child && applyNestedPresetOwnership(child.rows, seen)) hasPreset = true;
    }
    return hasPreset;
  }
  function applyPresetOwnership(rows, entryName, listener, raw, resolved) {
    if (applyNestedPresetOwnership(rows) || entryName !== "@deepseek-ai/dsh-agent-preset") return;
    const presetKey = [
      resolved?.id,
      resolved?.agentPreset,
      resolved?.config?.id,
      raw?.id,
      raw?.agentPreset,
      raw?.config?.id,
      listener?.entry?.options?.id,
      listener?.entry?.id,
      listener?.scope?.config?.agentPreset,
      listener?.scope?.config?.id
    ].find((v) => typeof v === "string" && v.trim());
    if (presetKey) recordPresetEngineOwnership(presetKey, rows);
  }
  return { presetOwnedEngines, applyPresetOwnership };
}
function createWeaveRuntime(ctx, { progressTracker, backupStore, getSessions, getLlm, services }) {
  let disposed = false;
  const { presetOwnedEngines, applyPresetOwnership } = createPresetRegistry();
  const liveEngines = /* @__PURE__ */ new Set();
  let enabledBiliRows = 0;
  const biliRuntimeSignals = /* @__PURE__ */ new Map();
  const activeCompactions = /* @__PURE__ */ new Map();
  const recoveryConfigs = /* @__PURE__ */ new Map();
  const registerRecoveryConfig = (raw) => {
    if (disposed) return;
    const config = resolveConfig(raw).config;
    const archiveRoot = config.archiveDir ?? defaultArchiveRoot();
    const journal = CompactionJournal.alongside(archiveRoot);
    const stateStore = new SessionStateStore(join12(dirname8(journal.root), "state"));
    const store = SessionBackupStore.alongside(archiveRoot);
    const spec = [journal, stateStore, config.failureThreshold, store];
    setBoundedMap(recoveryConfigs, journal.root, spec, 64);
    services.stockAdapter?.register(...spec);
  };
  function applyConfigOwnership(rows, entryName, listener, raw, resolved) {
    if (disposed) return;
    const biliCount = findEnabledBiliPluginRows(rows);
    if (biliCount > 0) {
      enabledBiliRows = Math.max(enabledBiliRows, biliCount);
      ctx.logger?.warn?.(
        `[compaction-weave] detected ${biliCount} enabled billion-context plugin row(s) in config; disable/uninstall billion-context and restart DSH to avoid compaction and proxy conflicts`
      );
    }
    applyPresetOwnership(rows, entryName, listener, raw, resolved);
  }
  const resolveSessionPreset = (session) => {
    if (!session) return { projectedPreset: null, preset: null };
    let projectedPreset = null;
    try {
      const registry = safeGetService(ctx, "agentPresets");
      const raw = typeof registry?.presetForSession === "function" ? registry.presetForSession(session) : null;
      if (typeof raw === "string" && raw.trim()) projectedPreset = raw.trim();
    } catch {
    }
    const headerPreset = typeof session?.header?.agentPreset === "string" && session.header.agentPreset.trim() ? session.header.agentPreset.trim() : null;
    const sessionPreset = typeof session?.agentPreset === "string" && session.agentPreset.trim() ? session.agentPreset.trim() : null;
    return {
      projectedPreset,
      preset: projectedPreset ?? headerPreset ?? sessionPreset
    };
  };
  const recordBiliSignal = (sessionId, entry) => {
    if (disposed || !entry || typeof entry !== "object") return;
    if (entry.kind !== "foreign_bili_format" && entry.kind !== "bili_proxy_preflight") return;
    const at = typeof entry.at === "string" && entry.at ? entry.at : (/* @__PURE__ */ new Date()).toISOString();
    const code = typeof entry.code === "string" && entry.code ? entry.code : null;
    const item = { kind: entry.kind, code, at };
    const appendForKey = (key) => {
      const list = biliRuntimeSignals.get(key) ?? [];
      biliRuntimeSignals.set(key, [...list.slice(-5), item]);
    };
    if (typeof sessionId === "string" && sessionId.trim()) {
      appendForKey(sessionId.trim());
    }
    appendForKey("__global__");
    if (biliRuntimeSignals.size > 64) {
      for (const key of biliRuntimeSignals.keys()) {
        if (key !== "__global__" && key !== sessionId) {
          biliRuntimeSignals.delete(key);
          break;
        }
      }
    }
  };
  const computeBiliConflict = (sessionId = "") => {
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    const runtimeSignals = [
      ...sid ? biliRuntimeSignals.get(sid) ?? [] : [],
      ...biliRuntimeSignals.get("__global__") ?? []
    ];
    return sanitizeBiliConflict(
      detectBiliCoexistence({
        ctx,
        enabledConfigRows: enabledBiliRows,
        runtimeSignals,
        llmService: getLlm()
      })
    );
  };
  const getDefaultEngine = () => liveEngines.values().next().value ?? null;
  function getEngineForSession(session) {
    if (!session) return getDefaultEngine();
    const { projectedPreset, preset } = resolveSessionPreset(session);
    for (const engine of liveEngines) {
      const hasSession = engine._agentBySession?.has(session) || engine._busy?.has(session) || engine._lastPriced?.has(session) || engine._lastSpec?.has(session);
      if (!hasSession) continue;
      const bound = projectedPreset && resolveEnginePreset(engine);
      if (!bound || isSamePreset(bound, projectedPreset)) return engine;
    }
    if (!preset) return getDefaultEngine();
    let hasPresetBoundEngine = false;
    for (const engine of liveEngines) {
      const bound = resolveEnginePreset(engine);
      if (bound !== null) hasPresetBoundEngine = true;
      if (isSamePreset(bound, preset)) return engine;
    }
    return hasPresetBoundEngine || projectedPreset !== null ? null : getDefaultEngine();
  }
  function resolveEngineActivity(session, engine, biliConflict) {
    const { preset } = resolveSessionPreset(session);
    const engineActive = Boolean(engine ?? (preset ? null : getDefaultEngine()));
    const isOwned = !engineActive && preset && !biliConflict?.detected && [...presetOwnedEngines].some((owned) => isSamePreset(owned, preset));
    return { engineActive, engineInactiveReason: engineActive ? null : isOwned ? "preset-owns-engine" : "not-mounted" };
  }
  const runtime = {
    progressTracker,
    backupStore,
    hookBus: createSafeHookBus(ctx),
    reportBiliConflict: recordBiliSignal,
    getBiliConflict: computeBiliConflict,
    getDefaultEngine,
    getEngineForSession,
    registerEngine(engine) {
      if (!disposed && engine) liveEngines.add(engine);
    },
    unregisterEngine(engine) {
      liveEngines.delete(engine);
    },
    // Do not use getEngineForSession here. Its default/preset fallbacks are
    // useful for routing but cannot prove which service owns a running agent.
    inspectSession(id, invokingAgent, invokingEngine) {
      const unknown = (reason) => ({
        scope: "session",
        binding: "unknown",
        reason,
        engineVersion: null,
        auto: null
      });
      try {
        const session = getSessions()?.get?.(id);
        if (!session || session.id !== id) return unknown("session-unavailable");
        const agent = safeGetService(ctx, "agents")?.get?.(id);
        if (!agent || agent.session !== session || invokingAgent && agent !== invokingAgent) {
          return unknown("agent-unavailable");
        }
        const service = safeGetService(ctx, "agentPresets")?.serviceFor?.(agent, "compaction");
        if (!service || !liveEngines.has(service) || invokingEngine && invokingEngine !== service) {
          return unknown("binding-unverified");
        }
        if (service._serviceProvided !== true || service._disposed || service.ctx?.get?.("compaction") !== service) {
          return unknown("engine-inactive");
        }
        return {
          scope: "session",
          binding: "weave",
          reason: null,
          engineVersion: safePluginVersion(service.pluginVersion),
          auto: typeof service.config?.auto === "boolean" ? service.config.auto : null,
          ...readSessionBudget(service, session)
        };
      } catch {
        return unknown("binding-unverified");
      }
    },
    refreshAllConfigs() {
      for (const engine of liveEngines) {
        try {
          engine.refreshLiveConfig?.();
        } catch {
        }
      }
    }
  };
  function applySessionEvent(session, event) {
    if (disposed) return;
    const type = event?.type;
    if (!session?.id) return;
    if (type === "compaction/end") {
      activeCompactions.delete(session.id);
      return;
    }
    if (progressTracker.hasActiveRun(session.id)) return;
    if (type === "compaction/start") {
      const activity = { startedAt: Date.now(), turn: event.data?.turn ?? null };
      setBoundedMap(activeCompactions, session.id, activity, 128);
    }
  }
  function disposeSession(payload) {
    const rawId = typeof payload === "string" ? payload : payload?.sessionId ?? payload?.session?.id ?? payload?.id ?? null;
    const sid = typeof rawId === "string" && rawId.trim().length > 0 ? rawId.trim() : null;
    if (!sid) return;
    activeCompactions.delete(sid);
    biliRuntimeSignals.delete(sid);
    if (!progressTracker.hasActiveRun(sid)) progressTracker.clear(sid);
    invalidateBackupSummaryCache(backupStore, sid);
  }
  function dispose() {
    disposed = true;
    enabledBiliRows = 0;
    liveEngines.clear();
    presetOwnedEngines.clear();
    activeCompactions.clear();
    biliRuntimeSignals.clear();
    recoveryConfigs.clear();
  }
  return {
    runtime,
    liveEngines,
    presetOwnedEngines,
    activeCompactions,
    biliRuntimeSignals,
    recoveryConfigs,
    registerRecoveryConfig,
    resolveEngineActivity,
    applyConfigOwnership,
    applySessionEvent,
    disposeSession,
    dispose
  };
}

// lib/runtime-report.js
function emptyActivity() {
  return {
    requests: 0,
    warmups: 0,
    incomplete: 0,
    missingUsage: 0,
    reused: 0,
    readReports: 0,
    readTokens: 0,
    writeReports: 0,
    writeTokens: 0
  };
}
var settingKeys = [
  "summaryRoute",
  "auto",
  "thresholdRatio",
  "minimumReductionRatio",
  "maxTokens",
  "summaryConcurrency",
  "summaryRetryCount",
  "summaryTimeoutMs",
  "idleCompactionMinutes",
  "sessionMemoryMode",
  "sessionMemoryMaxCallsPerSession",
  "cachePreservePrefix",
  "auditBlockOnLoss",
  "auditCoverageScope",
  "pressureBreakerAction",
  "windowFallback",
  "summaryReasoningEffort",
  "largeWindowSoftCapTokens"
];
function inspectMountedEngines(engines, saved) {
  const activity = emptyActivity();
  let measured = 0;
  let settings = null;
  let inspected = 0;
  for (const engine of engines) {
    try {
      const counters = engine.summaryActivity?.snapshot?.();
      const keys = Object.keys(activity);
      if (counters && keys.every((k) => Number.isSafeInteger(counters[k]) && counters[k] >= 0)) {
        for (const key of keys) activity[key] += counters[key];
        measured++;
      }
    } catch {
    }
    if (!saved) continue;
    try {
      const current = engine.describeSettings?.(saved);
      if (!current) continue;
      if (!settings) settings = {};
      for (const key of settingKeys) {
        const row = current[key];
        const prior = settings[key];
        settings[key] = prior && (row.value !== prior.value || row.source !== prior.source) ? { value: null, source: "mixed" } : { value: row.value, source: row.source };
      }
      inspected++;
    } catch {
    }
  }
  return {
    state: !saved ? "invalid" : inspected && inspected === engines.size ? "ready" : "unknown",
    settings: inspected === engines.size ? settings : null,
    measured,
    activity: measured ? activity : null
  };
}

// lib/index-status.js
function buildPendingStatus(session, state, resumable, { locale } = {}) {
  const pending = state?.continuationPending;
  if (pending === void 0) return resumable;
  let errorCode = null;
  if (session) {
    try {
      assertPendingStructure(pending);
      assertPendingSource(session, pending);
    } catch (error) {
      errorCode = error?.code ?? "CONTINUATION_PENDING_SOURCE_CHANGED";
    }
  }
  const status = resolvePendingStatusState({ loaded: Boolean(session), errorCode });
  status.lastErrorMessage = status.lastErrorCode ? failureExplanation({ code: status.lastErrorCode }, null, null, { locale: resolveUiLocale({ locale }) }) : null;
  if (!resumable) return publicOrphanedPendingSummary(state, status);
  const keepJobError = !errorCode && resumable.lastErrorCode && !["CONTINUATION_PENDING_RANGE", "CONTINUATION_PENDING_SOURCE_CHANGED", "CONTINUATION_PENDING_INVALID"].includes(resumable.lastErrorCode);
  return {
    ...resumable,
    ...status,
    ...keepJobError ? { lastErrorCode: resumable.lastErrorCode, lastErrorMessage: resumable.lastErrorMessage } : {},
    canAutoResume: resumable.canAutoResume && !status.sourceChanged && Boolean(session)
  };
}
var sanitizeProviderMapView = (raw) => {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidProviderMapKey(k) || k.length > 160) continue;
    if (typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 1) {
      out[k] = v;
    }
  }
  return out;
};
var safeWindowIdent = (value) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 160 ? trimmed : null;
};
var resolveWindowSize = (value) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
function buildPublicLock(lockedEntry) {
  if (!lockedEntry) return null;
  const mappedWindow = resolveWindowSize(lockedEntry.mappedWindow);
  const adapterCeiling = resolveWindowSize(lockedEntry.adapterCeiling);
  return {
    window: resolveWindowSize(lockedEntry.window),
    safetyWindow: resolveWindowSize(lockedEntry.safetyWindow),
    source: typeof lockedEntry.source === "string" ? lockedEntry.source : null,
    trusted: typeof lockedEntry.trusted === "boolean" ? lockedEntry.trusted : null,
    ...mappedWindow !== null ? { mappedWindow } : {},
    ...lockedEntry.wildcardMapped === true ? { wildcardMapped: true } : {},
    ...adapterCeiling !== null ? { adapterCeiling } : {}
  };
}
function resolveReservedTokens(header, spec) {
  for (const value of [header?.maxTokens, spec?.rawReservedCompletionTokens]) {
    if (Number.isFinite(value) && value >= 0) return Math.round(value);
  }
  if (Number.isFinite(spec?.contextWindow) && Number.isFinite(spec.messageBudgetTokens) && spec.contextWindow >= spec.messageBudgetTokens) return Math.round(spec.contextWindow - spec.messageBudgetTokens);
  return null;
}
function resolveWindowRoute({ session, failure, spec, stored }) {
  const header = safeSessionRequestHeader(session)?.config;
  const resolveIdent = (key) => safeWindowIdent(header?.[key]) ?? safeWindowIdent(failure?.[key]) ?? safeWindowIdent(spec?.[key]) ?? safeWindowIdent(stored?.[key]);
  const provider = resolveIdent("provider");
  const model = resolveIdent("model");
  const matches = (entry) => entry && (!provider || provider === safeWindowIdent(entry.provider)) && (!model || model === safeWindowIdent(entry.model));
  return {
    provider,
    model,
    header,
    activeSpec: matches(spec) ? spec : null,
    activeFailure: matches(failure) ? failure : null,
    rawLockedEntry: stored ? resolveLockedRouteWindow(stored, provider ?? void 0, model ?? void 0) : null
  };
}
function resolveCurrentWindowBudget(route, config, adapterWindow, rawReserved) {
  const { provider, model, activeSpec, rawLockedEntry } = route;
  const safetyWindow = resolveWindowSize(activeSpec?.safetyWindow ?? activeSpec?.contextWindow);
  if (!safetyWindow || rawReserved === null) return buildWindowBudgetStatus(activeSpec);
  const { entry, matched } = projectLockedWindow({
    previous: rawLockedEntry ?? {
      provider,
      model,
      safetyWindow,
      window: activeSpec.lockedWindow ?? safetyWindow,
      source: activeSpec.windowSource
    },
    provider,
    model,
    adapterWindow,
    providerMap: config.windowProviderMap,
    fallback: config.windowFallback,
    clampMin: config.windowClampMin,
    allowWindowMapAboveAdapter: config.allowWindowMapAboveAdapter === true
  });
  const policy = resolveTargetPolicy(config, provider, model);
  try {
    const spec = resolveEffectiveCompactSpec({
      policy,
      safetyWindow: entry.safetyWindow,
      adapterWindow,
      rawReserved,
      matchedMap: matched,
      windowSource: entry.source
    });
    return { safetyWindow: entry.safetyWindow, ...buildWindowBudgetStatus({ ...spec, policy }) };
  } catch (error) {
    if (error.code === "COMPACTION_INVALID_BUDGET" || error.code === "COMPACTION_RETAIN_EXCEEDS_THRESHOLD") return {};
    throw error;
  }
}
function buildWindowStatus(route, windowClampMin, effectiveWindowFallback, effectiveCfg) {
  const { provider, model, header, activeSpec, activeFailure, rawLockedEntry: lockedEntry } = route;
  const source = typeof lockedEntry?.source === "string" && ["locked", "config", "adapter", "fallback"].includes(lockedEntry.source) ? lockedEntry.source : activeFailure?.usedFallback ? "fallback" : activeSpec ? activeSpec.windowSource ?? "adapter" : null;
  const rawWindow = lockedEntry?.window ?? activeSpec?.lockedWindow ?? activeSpec?.contextWindow ?? null;
  const rawSafety = lockedEntry?.safetyWindow ?? activeSpec?.safetyWindow ?? activeSpec?.contextWindow ?? null;
  const liveAdapterWindow = activeFailure ? null : resolveWindowSize(activeSpec?.adapterWindow) ?? (activeSpec?.windowSource === "adapter" ? resolveWindowSize(activeSpec?.lockedWindow) : null);
  const reservedCompletionTokens = resolveReservedTokens(header, activeSpec);
  const trusted = lockedEntry ? !isUntrustedWindowRecord(lockedEntry, effectiveWindowFallback, Boolean(provider && model)) : Boolean(source === "locked" || source === "config" || source === "adapter");
  const lookupFailure = activeFailure ? {
    reason: typeof activeFailure.reason === "string" ? activeFailure.reason : "missing-window",
    usedFallback: activeFailure.usedFallback === true,
    provider: safeWindowIdent(activeFailure.provider),
    model: safeWindowIdent(activeFailure.model)
  } : null;
  return {
    source,
    window: resolveWindowSize(rawWindow),
    safetyWindow: resolveWindowSize(rawSafety),
    ...resolveCurrentWindowBudget(route, effectiveCfg, liveAdapterWindow, reservedCompletionTokens),
    adapterWindow: liveAdapterWindow,
    liveAdapterWindow,
    lockedEntry: buildPublicLock(lockedEntry),
    reservedCompletionTokens,
    trusted,
    provider,
    model,
    windowClampMin,
    effectiveWindowFallback,
    clamped: Boolean(source === "fallback" && effectiveWindowFallback < windowClampMin),
    lookupFailure
  };
}
function readSessionState(store, id) {
  if (typeof id !== "string" || !id) return null;
  try {
    return store.read(id);
  } catch {
    return null;
  }
}
var publicSessionMemoryInfo = (engine, sessionId) => {
  if (!engine || typeof engine.sessionMemoryStatusFor !== "function") return null;
  try {
    const raw = engine.sessionMemoryStatusFor(sessionId);
    if (!raw || typeof raw !== "object") return null;
    const mode = raw.mode === "jit" || raw.mode === "continuous" || raw.mode === "off" ? raw.mode : raw.enabled === true ? "continuous" : "off";
    return {
      mode,
      enabled: mode !== "off",
      ready: raw.ready === true,
      updating: raw.updating === true,
      coveredNodes: Number.isSafeInteger(raw.coveredNodes) && raw.coveredNodes >= 0 ? raw.coveredNodes : 0,
      coveredThroughSeq: Number.isSafeInteger(raw.coveredThroughSeq) && raw.coveredThroughSeq >= 0 ? raw.coveredThroughSeq : null,
      updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt.length <= 64 ? raw.updatedAt : null,
      callsUsed: Number.isSafeInteger(raw.callsUsed) && raw.callsUsed >= 0 ? raw.callsUsed : 0,
      totalCallsUsed: Number.isSafeInteger(raw.totalCallsUsed) && raw.totalCallsUsed >= 0 ? raw.totalCallsUsed : Number.isSafeInteger(raw.callsUsed) && raw.callsUsed >= 0 ? raw.callsUsed : 0,
      maxCalls: Number.isSafeInteger(raw.maxCalls) && raw.maxCalls >= 0 ? raw.maxCalls : 0
    };
  } catch {
    return null;
  }
};
function buildSlowCompactionNudge(snapshot, sessionMemory, summaryConfigPath) {
  let nudgeDismissed = false;
  try {
    nudgeDismissed = readSummaryConfig(summaryConfigPath)?.slowCompactionNudgeDismissed === true;
  } catch {
    nudgeDismissed = false;
  }
  const syncNudgeEligibleTrigger = ["pressure", "manual", "context-overflow", "proactive", "idle"].includes(snapshot.trigger);
  return !snapshot.active && snapshot.phase === "done" && syncNudgeEligibleTrigger && snapshot.reusedSessionMemory !== true && typeof snapshot.elapsedMs === "number" && snapshot.elapsedMs > 12e3 && (sessionMemory?.mode ?? "off") === "off" && !nudgeDismissed ? {
    elapsedMs: snapshot.elapsedMs,
    elapsedSec: snapshot.elapsedMs >= 13e3 ? String(Math.round(snapshot.elapsedMs / 1e3)) : (snapshot.elapsedMs / 1e3).toFixed(1)
  } : null;
}
function createBiliInspector() {
  const biliDetectCache = /* @__PURE__ */ new WeakMap();
  const readBiliDetection = (session) => {
    if (!session || typeof session.eventAt !== "function") return null;
    const seq = typeof session.seq === "number" ? session.seq : 0;
    const replaceGeneration = session.surface?.replaceGeneration ?? 0;
    const cached = biliDetectCache.get(session);
    if (cached && cached.seq === seq && cached.replaceGeneration === replaceGeneration) {
      return cached.result;
    }
    const result = detectBiliSession(session);
    biliDetectCache.set(session, { seq, replaceGeneration, result });
    return result;
  };
  const publicBiliInfo = (session) => {
    const detection = readBiliDetection(session) ?? {};
    return {
      detected: detection.detected === true,
      variant: detection.variant ?? null,
      strategy: detection.detected === true ? detection.strategy ?? null : null,
      surfaceNodeCount: Number.isSafeInteger(detection.surfaceNodeCount) && detection.surfaceNodeCount >= 0 ? detection.surfaceNodeCount : 0,
      estimatedSurfaceTokens: typeof detection.estimatedSurfaceTokens === "number" && Number.isFinite(detection.estimatedSurfaceTokens) ? Math.max(0, Math.round(detection.estimatedSurfaceTokens)) : 0,
      foldBlockCount: detection.foldBlockCount ?? 0,
      biliToolCount: detection.biliToolCount ?? 0,
      hasBrokenToolPairing: detection.hasBrokenToolPairing === true,
      canConvert: detection.canConvert === true,
      needsBackup: detection.needsBackup === true,
      hasOpenTurn: detection.hasOpenTurn === true,
      reasons: Array.isArray(detection.reasons) ? [...detection.reasons] : []
    };
  };
  return { publicBiliInfo, invalidateBiliDetection: (session) => biliDetectCache.delete(session) };
}
function createStatusInspector({
  registry,
  getSessions,
  getPersistence,
  getSessionQuery,
  engineConfig,
  resolvedStartup,
  summaryConfigPath,
  defaultArchiveStore,
  backupStore,
  defaultStateStore,
  defaultJournalStore,
  progressTracker
}) {
  const { runtime, liveEngines, activeCompactions, resolveEngineActivity } = registry;
  const { publicBiliInfo, invalidateBiliDetection } = createBiliInspector();
  let cachedArchiveStorage = null;
  let cachedArchiveAt = 0;
  let archiveStatsPromise = null;
  function readEffectiveConfig() {
    try {
      return resolveConfig(mergeSummaryConfig(engineConfig, readSummaryConfig(summaryConfigPath))).config;
    } catch {
      return resolvedStartup.config;
    }
  }
  const effectivePressureBreakerAction = (engine) => typeof engine?.config?.pressureBreakerAction === "string" ? engine.config.pressureBreakerAction : readEffectiveConfig().pressureBreakerAction;
  const effectiveArchiveWarnBytes = (engine) => Number.isInteger(engine?.config?.archiveWarnBytes) && engine.config.archiveWarnBytes >= 0 ? engine.config.archiveWarnBytes : readEffectiveConfig().archiveWarnBytes;
  const publicInheritedWindowConfig = () => {
    const windowProviderMap = sanitizeProviderMapView(engineConfig.windowProviderMap);
    const explicitWindowFallback = typeof engineConfig.windowFallback === "number" && Number.isFinite(engineConfig.windowFallback) && Number.isInteger(engineConfig.windowFallback) && engineConfig.windowFallback >= 1024 ? engineConfig.windowFallback : null;
    return {
      windowProviderMap,
      windowFallback: explicitWindowFallback,
      defaultWindowFallback: DEFAULT_CONFIG.windowFallback,
      windowClampMin: resolvedStartup.config.windowClampMin
    };
  };
  const readRuntimeDetails = () => {
    let saved;
    try {
      saved = readSummaryConfig(summaryConfigPath, { strict: true }) ?? {};
      resolveConfig(mergeSummaryConfig(engineConfig, saved));
    } catch {
      saved = null;
    }
    return inspectMountedEngines(liveEngines, saved);
  };
  const publicInheritedPolicyConfig = () => {
    const base = resolvedStartup.config;
    const view = { cachePreservePrefix: base.cachePreservePrefix };
    if (engineConfig.sessionMemoryMode !== void 0 || engineConfig.sessionMemoryEnabled !== void 0) {
      view.sessionMemoryMode = base.sessionMemoryMode;
    }
    for (const key of [
      "thresholdRatio",
      "minimumReductionRatio",
      "summaryReasoningEffort",
      "summaryCjkTokensPerChar",
      "largeWindowSoftCapTokens",
      "idleNonHumanWakeupEnabled",
      "maxVisibleImages",
      "maxVisibleAttachmentBytes",
      "archiveWarnBytes",
      "summaryConcurrency",
      "summaryRetryCount",
      "summaryRetryDelayMs",
      "summaryTimeoutMs",
      "auditBlockOnLoss",
      "sessionMemoryMaxCallsPerSession",
      "idleCompactionMinutes",
      "observationMaskingEnabled",
      "persistedOutputEnabled",
      "microcompactEnabled",
      "contextCollapseEnabled",
      "snipEnabled",
      "auditCoverageScope",
      "auditExhaustionPolicy",
      "pressureBreakerAction",
      "postCompactReinjectEnabled",
      "allowWindowMapAboveAdapter"
    ]) {
      if (engineConfig[key] !== void 0) view[key] = base[key];
    }
    if (Array.isArray(engineConfig.modelPolicies) && engineConfig.modelPolicies.length > 0) {
      view.modelPolicies = base.modelPolicies.map((p) => ({ ...p }));
    }
    return view;
  };
  function selectWindowSessions(reqId) {
    const sessions = getSessions();
    const candidates = [];
    const seenSessionIds = /* @__PURE__ */ new Set();
    const pushSession = (sess) => {
      if (!sess || typeof sess !== "object") return;
      const sid = typeof sess.id === "string" ? sess.id : "";
      if (sid && seenSessionIds.has(sid)) return;
      if (sid) seenSessionIds.add(sid);
      candidates.push(sess);
    };
    if (reqId && typeof sessions?.get === "function") {
      pushSession(sessions.get(reqId));
      return candidates;
    }
    if (typeof sessions?.values === "function") {
      for (const sess of sessions.values()) {
        pushSession(sess);
        if (candidates.length >= 64) break;
      }
    } else if (typeof sessions?.list === "function") {
      const listed = sessions.list();
      if (Array.isArray(listed)) listed.slice(0, 64).forEach(pushSession);
    }
    if (typeof sessions?.get === "function") {
      for (const id of activeArchiveSessionIds()) {
        pushSession(sessions.get(id));
        if (candidates.length >= 64) break;
      }
    }
    return candidates;
  }
  function readWindowSnapshot(reqId, defaultEngine) {
    let snapshot = {};
    for (const session of selectWindowSessions(reqId)) {
      const engine = runtime.getEngineForSession(session) ?? defaultEngine;
      const failure = engine?._lastWindowLookupFailure?.get?.(session);
      const spec = engine?._lastSpec?.get?.(session);
      const stored = readSessionState(engine?.sessionState ?? defaultStateStore, session.id)?.window;
      if (!snapshot.session || failure || spec || stored) snapshot = { session, failure, spec, stored };
      if (failure) break;
    }
    if (!snapshot.stored && reqId) {
      snapshot.stored = readSessionState(defaultEngine?.sessionState ?? defaultStateStore, reqId)?.window;
    }
    return snapshot;
  }
  function inspectWindowStatus(requestedSessionId = "") {
    const defaultEngine = runtime.getDefaultEngine();
    const effectiveCfg = defaultEngine?.config ?? readEffectiveConfig();
    const windowClampMin = Number.isInteger(effectiveCfg?.windowClampMin) && effectiveCfg.windowClampMin >= 1024 ? effectiveCfg.windowClampMin : resolvedStartup.config.windowClampMin;
    const effectiveWindowFallback = Number.isInteger(effectiveCfg?.windowFallback) && effectiveCfg.windowFallback >= 1024 ? effectiveCfg.windowFallback : DEFAULT_CONFIG.windowFallback;
    const reqId = typeof requestedSessionId === "string" ? requestedSessionId.trim() : "";
    const route = resolveWindowRoute(readWindowSnapshot(reqId, defaultEngine));
    return {
      publicStatus: buildWindowStatus(route, windowClampMin, effectiveWindowFallback, effectiveCfg),
      rawLockedEntry: route.rawLockedEntry
    };
  }
  const collectWindowStatus = (requestedSessionId) => inspectWindowStatus(requestedSessionId).publicStatus;
  function activeArchiveSessionIds() {
    const ids = new Set(activeCompactions.keys());
    for (const engine of liveEngines) {
      for (const session of engine?._busy ?? []) {
        if (typeof session?.id === "string" && session.id) ids.add(session.id);
      }
    }
    return ids;
  }
  function buildArchiveOptions(engine) {
    const persistence = getPersistence();
    const sessionQuery = typeof getSessionQuery === "function" ? getSessionQuery() : null;
    return {
      backupRoot: (engine?.backupStore ?? backupStore)?.root ?? null,
      stateRoot: (engine?.sessionState ?? defaultStateStore)?.root ?? null,
      journal: engine?.journal ?? defaultJournalStore,
      sessions: getSessions(),
      backend: persistence,
      sessionPersistence: persistence,
      ...sessionQuery ? { sessionQuery } : {},
      activeSessionIds: activeArchiveSessionIds()
    };
  }
  const collectArchiveStorageSummary = async (engine = null, { force = false } = {}) => {
    if (force) cachedArchiveAt = 0;
    const now = Date.now();
    const warnBytes = effectiveArchiveWarnBytes(engine);
    if (!force && cachedArchiveStorage && now - cachedArchiveAt < 5e3) {
      return {
        ...cachedArchiveStorage,
        warnBytes,
        warnExceeded: warnBytes > 0 && cachedArchiveStorage.totalBytes >= warnBytes
      };
    }
    if (!force && archiveStatsPromise) return archiveStatsPromise;
    const task = (async () => {
      const targetEngine = engine ?? runtime.getDefaultEngine();
      const targetArchive = targetEngine?.archive ?? defaultArchiveStore;
      const raw = await targetArchive.getStorageStats(buildArchiveOptions(targetEngine));
      const latestWarnBytes = effectiveArchiveWarnBytes(targetEngine);
      const summary = {
        totalBytes: raw.totalBytes,
        backupBytes: raw.backupBytes,
        sessionCount: raw.sessionCount,
        spanCount: raw.spanCount,
        legacyPlainSpanCount: raw.legacyPlainSpanCount,
        legacyPlainSpanBytes: raw.legacyPlainSpanBytes,
        orphanProbeAvailable: raw.orphanProbeAvailable,
        orphanSessionCount: raw.orphanSessionCount,
        orphanBytes: raw.orphanBytes,
        ambiguousSessionCount: raw.ambiguousSessionCount,
        warnBytes: latestWarnBytes,
        warnExceeded: latestWarnBytes > 0 && raw.totalBytes >= latestWarnBytes
      };
      cachedArchiveStorage = summary;
      cachedArchiveAt = Date.now();
      return summary;
    })();
    archiveStatsPromise = task;
    try {
      return await task;
    } finally {
      if (archiveStatsPromise === task) archiveStatsPromise = null;
    }
  };
  const compactionStatus = (sessionId, { locale } = {}) => {
    const id = typeof sessionId === "string" ? sessionId : "";
    const effectiveLocale = resolveUiLocale({ locale, language: engineConfig?.language });
    const sessions = getSessions();
    const session = id && typeof sessions?.get === "function" ? sessions.get(id) : null;
    const engine = runtime.getEngineForSession(session);
    const activeBackupStore = engine?.backupStore ?? backupStore;
    const activeStateStore = engine?.sessionState ?? defaultStateStore;
    const bili = publicBiliInfo(session);
    const savedBackup = summarizeBackups(activeBackupStore, id);
    const backup = session && savedBackup && isSqlitePersistence(getPersistence()) ? { ...savedBackup, restoreUnsupported: true } : savedBackup;
    const sessionMemory = publicSessionMemoryInfo(engine, id);
    let resumable = null;
    let sessionState = readSessionState(activeStateStore, id);
    if (id) {
      if (engine?._stopped?.get?.(id)) sessionState = { ...sessionState, stopped: true };
      try {
        resumable = publicResumableSummary(sessionState?.resumableCompaction, {
          stopped: sessionState?.stopped === true,
          failureThreshold: engine?.config?.failureThreshold
        });
      } catch {
        resumable = null;
      }
      resumable = buildPendingStatus(session, sessionState, resumable, { locale: effectiveLocale });
    }
    const biliConflict = runtime.getBiliConflict(id);
    const breakerAction = effectivePressureBreakerAction(engine);
    const breaker = publicBreakerSummary(sessionState, breakerAction);
    const liveWarnBytes = effectiveArchiveWarnBytes(engine);
    if (!cachedArchiveStorage || Date.now() - cachedArchiveAt > 15e3) {
      void collectArchiveStorageSummary(engine).catch(() => {
      });
    }
    const archiveWarning = cachedArchiveStorage && liveWarnBytes > 0 && cachedArchiveStorage.totalBytes >= liveWarnBytes ? {
      totalBytes: cachedArchiveStorage.totalBytes,
      warnBytes: liveWarnBytes,
      legacyPlainSpanCount: cachedArchiveStorage.legacyPlainSpanCount ?? 0
    } : null;
    const snapshot = progressTracker.snapshot(id, { bili, backup, resumable, breaker, biliConflict, archiveWarning });
    const rawErrorMeta = snapshot?.error && typeof progressTracker.errorMetaFor === "function" ? progressTracker.errorMetaFor(id) : null;
    if (effectiveLocale === "en" && snapshot?.error) {
      const synthErr = rawErrorMeta ?? { code: snapshot.error.code };
      const localizedErrMsg = failureExplanation(synthErr, null, null, { locale: effectiveLocale });
      if (localizedErrMsg) {
        snapshot.error = { ...snapshot.error, message: localizedErrMsg };
        if (snapshot.messageKey === "phase_error") snapshot.message = localizedErrMsg;
      }
    }
    const { engineActive, engineInactiveReason } = resolveEngineActivity(session, engine, biliConflict);
    const slowCompactionNudge = buildSlowCompactionNudge(snapshot, sessionMemory, summaryConfigPath);
    const lastSpec = session ? engine?._lastSpec?.get?.(session) : null;
    const lastTotal = session ? engine?._lastTotal?.get?.(session) : null;
    const measuredTokens = typeof lastTotal === "number" && Number.isFinite(lastTotal) ? lastTotal : typeof snapshot.currentTokens === "number" && Number.isFinite(snapshot.currentTokens) ? snapshot.currentTokens : typeof snapshot.beforeTokens === "number" && Number.isFinite(snapshot.beforeTokens) ? snapshot.beforeTokens : null;
    const messageBudgetTokens = typeof lastSpec?.messageBudgetTokens === "number" && Number.isFinite(lastSpec.messageBudgetTokens) ? lastSpec.messageBudgetTokens : null;
    const recoveryPending = Boolean(
      id && engine?._recoveryBlocked?.has?.(id) || session && engine?._recoveryBlocked?.has?.(engine._keyOf?.(session) ?? session) || sessionState?.lastFailureCode === "RECOVERY_REQUIRED" || snapshot.error?.code === "RECOVERY_REQUIRED"
    );
    if (recoveryPending && snapshot.resumable?.orphanedPending && !snapshot.resumable.lastErrorCode) {
      snapshot.resumable.lastErrorCode = "RECOVERY_REQUIRED";
      snapshot.resumable.lastErrorMessage = failureExplanation({ code: "RECOVERY_REQUIRED" }, null, null, { locale: effectiveLocale });
    }
    const skipOnceArmed = Boolean(engine?.isSkipCompactionOnceArmed?.(session ?? id));
    const hasPressureFailure = Number.isSafeInteger(sessionState?.failures) && sessionState.failures > 0 || snapshot.phase === "error" || sessionState?.stopped === true;
    const canSkipOnce = Boolean(
      !snapshot.active && !skipOnceArmed && hasPressureFailure && !recoveryPending && !sessionState?.continuationPending && !(sessionState?.stopped === true && breakerAction === "block") && measuredTokens !== null && messageBudgetTokens !== null && measuredTokens < messageBudgetTokens
    );
    const canResetWindow = Boolean(sessionState?.window);
    const extraFields = {
      engineActive,
      engineInactiveReason,
      slowCompactionNudge,
      canSkipOnce,
      skipOnceArmed,
      canResetWindow
    };
    const withSessionMemory = sessionMemory ? { ...snapshot, sessionMemory, ...extraFields } : { ...snapshot, ...extraFields };
    if (!snapshot.active && snapshot.phase === "idle") {
      const legacy = activeCompactions.get(id);
      if (legacy) {
        return {
          ...withSessionMemory,
          active: true,
          phase: "summarizing",
          startedAt: legacy.startedAt,
          elapsedMs: Math.max(0, Date.now() - legacy.startedAt),
          turn: legacy.turn
        };
      }
    }
    return withSessionMemory;
  };
  return {
    inspectWindowStatus,
    collectWindowStatus,
    compactionStatus,
    publicBiliInfo,
    invalidateBiliDetection,
    publicInheritedWindowConfig,
    publicInheritedPolicyConfig,
    readRuntimeDetails,
    effectivePressureBreakerAction,
    buildArchiveOptions,
    collectArchiveStorageSummary,
    invalidateArchiveStats: () => {
      cachedArchiveAt = 0;
    }
  };
}

// lib/index-rpc.js
function createRpcError(code, message) {
  return Object.assign(new Error(message), { code });
}
function resolveSessionId(params) {
  const id = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
  if (!id) throw createRpcError("INVALID_SESSION_ID", "sessionId is required");
  return id;
}
function assertWindowBudget({ publicStatus, rawLockedEntry }, previous, next, locale = "zh") {
  const project = (config) => evaluateWindowBudgetGuard({
    provider: publicStatus.provider,
    model: publicStatus.model,
    liveAdapterWindow: publicStatus.liveAdapterWindow,
    rawReserved: publicStatus.reservedCompletionTokens,
    effectiveFallback: config.windowFallback,
    clampMin: config.windowClampMin,
    effectiveMap: config.windowProviderMap,
    lockedEntry: rawLockedEntry,
    allowWindowMapAboveAdapter: config.allowWindowMapAboveAdapter === true
  });
  const beforeGuard = previous ? project(previous) : null;
  const afterGuard = project(next);
  if (!afterGuard || afterGuard.effectiveBudget > 0) return;
  const fallbackChanged = afterGuard.targetKind === "fallback" && previous?.windowFallback !== next.windowFallback;
  const routeChanged = ["matchedKey", "matchedValue", "window", "effectiveReserved", "effectiveBudget"].some((key) => beforeGuard?.[key] !== afterGuard[key]);
  if (!fallbackChanged && !routeChanged) return;
  const msg = locale === "en" ? `Not saved. Effective message budget is ${afterGuard.effectiveBudget} <= 0 (window ${afterGuard.window} tok minus reserved output ${afterGuard.effectiveReserved} tok); raise the window, map this model in windowProviderMap, or lower maxTokens.` : `\u672A\u4FDD\u5B58\u3002\u7A97\u53E3\uFF08${afterGuard.window} tok\uFF09\u6263\u9664\u5F53\u524D\u8DEF\u7531\u9884\u7559\u8F93\u51FA\uFF08${afterGuard.effectiveReserved} tok\uFF09\u540E\u53EF\u7528\u6D88\u606F\u9884\u7B97\u4E3A ${afterGuard.effectiveBudget} <= 0\uFF1B\u8BF7\u8C03\u5927\u7A97\u53E3\u3001\u4E3A\u8BE5\u6A21\u578B\u914D\u7F6E windowProviderMap \u6216\u964D\u4F4E\u4E3B\u56DE\u7B54 maxTokens\u3002`;
  throw createRpcError("INVALID_WINDOW_MESSAGE_BUDGET", msg);
}
function createSettingsHandler({ registry, engineConfig, summaryConfigPath, getLlm }, inspector) {
  const { runtime, liveEngines } = registry;
  function buildSettingsView(result, sessionId) {
    return {
      ...result,
      windowStatus: inspector.collectWindowStatus(sessionId),
      inheritedWindowConfig: inspector.publicInheritedWindowConfig(),
      inheritedPolicyConfig: inspector.publicInheritedPolicyConfig(),
      runtimeDetails: inspector.readRuntimeDetails()
    };
  }
  async function handleSummaryConfigGetRpc(payload, sessionId) {
    const result = await handleSummaryConfigRpc(payload, summaryConfigPath);
    const biliConflict = runtime.getBiliConflict();
    let archiveStorage = null;
    try {
      archiveStorage = await inspector.collectArchiveStorageSummary(runtime.getDefaultEngine());
    } catch {
      archiveStorage = null;
    }
    const installedVersion = await readInstalledVersion();
    const versions = /* @__PURE__ */ new Set();
    let unknownEngineCount = 0;
    for (const engine of liveEngines) {
      let version;
      try {
        version = safePluginVersion(engine.pluginVersion);
      } catch {
      }
      if (version) versions.add(version);
      else unknownEngineCount++;
    }
    return {
      ...buildSettingsView(result, sessionId),
      engineActive: Boolean(runtime.getDefaultEngine()),
      runtimeInfo: {
        scope: "host",
        pluginVersion: PLUGIN_VERSION,
        installedVersion,
        engineCount: liveEngines.size,
        engineVersions: [...versions].sort(),
        unknownEngineCount
      },
      ...biliConflict ? { biliConflict } : {},
      ...archiveStorage ? { archiveStorage } : {}
    };
  }
  async function handleSummaryConfigUpdateRpc(payload, params, sessionId, locale) {
    const cleared = new Set(Array.isArray(params.clear) ? params.clear : []);
    const shouldValidateWindow = payload.method === "clear" || ["windowFallback", "windowProviderMap", "allowWindowMapAboveAdapter", "modelPolicies"].some(
      (key) => Object.hasOwn(params, key) || cleared.has(key)
    );
    let previous = null;
    if (shouldValidateWindow) {
      try {
        previous = resolveConfig(mergeSummaryConfig(engineConfig, readSummaryConfig(summaryConfigPath))).config;
      } catch {
      }
    }
    const result = await handleSummaryConfigRpc(payload, summaryConfigPath, getLlm(), (saved) => {
      let mergedResolved;
      try {
        mergedResolved = resolveConfig(mergeSummaryConfig(engineConfig, saved)).config;
        for (const engine of liveEngines) engine.validateSettings?.(saved);
      } catch {
        throw createRpcError(
          "INCOMPATIBLE_ENGINE_SETTINGS",
          locale === "en" ? "Not saved. Check engine and model rules, including the trigger and retention ratios." : "\u672A\u4FDD\u5B58\u3002\u8BBE\u7F6E\u4E0E\u5F15\u64CE\u6216\u6A21\u578B\u7B56\u7565\u51B2\u7A81\uFF0C\u8BF7\u68C0\u67E5\u89E6\u53D1\u7EBF\u4E0E\u4FDD\u7559\u6BD4\u4F8B\u3002"
        );
      }
      if (shouldValidateWindow) assertWindowBudget(inspector.inspectWindowStatus(sessionId), previous, mergedResolved, locale);
    });
    inspector.invalidateArchiveStats();
    runtime.refreshAllConfigs();
    return buildSettingsView(result, sessionId);
  }
  return (payload, params) => {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
    const locale = resolveUiLocale({ locale: params.locale, language: engineConfig?.language });
    if (payload?.method === "get") return handleSummaryConfigGetRpc(payload, sessionId);
    if (payload?.method === "set" || payload?.method === "clear") {
      return handleSummaryConfigUpdateRpc(payload, params, sessionId, locale);
    }
    return handleSummaryConfigRpc(payload, summaryConfigPath, getLlm());
  };
}
async function resetStoredBreaker(sessionId, { services, defaultStateStore, defaultJournalStore }, action) {
  if (services.stockAdapter?.blocked?.has?.(sessionId)) {
    throw createRpcError(
      "RECOVERY_REQUIRED",
      "Session writer is quarantined; restart DSH to restore the verified transaction backup before resetting."
    );
  }
  const pending = await defaultJournalStore.pending(sessionId);
  if (Array.isArray(pending) && pending.length > 0) {
    throw createRpcError(
      "RECOVERY_REQUIRED",
      "Pending compaction recovery journal exists for this session; recover or restart DSH before resetting."
    );
  }
  const res = defaultStateStore.resetBreaker(sessionId, { rebuildOnInvalid: true });
  if (res.windowCleared || res.rebuilt) {
    forgetLockedWindow(sessionId);
  }
  return {
    ok: true,
    sessionId,
    reset: res.reset === true,
    rebuilt: res.rebuilt === true,
    windowCleared: Boolean(res.windowCleared || res.rebuilt),
    previousFailures: res.previousFailures ?? null,
    wasStopped: res.wasStopped ?? null,
    ...publicBreakerSummary(res.state, action)
  };
}
function createRuntimeRpcHandler(mount, inspector) {
  const {
    registry,
    services,
    getSessions,
    getPersistence,
    progressTracker,
    backupStore,
    defaultStateStore,
    defaultArchiveStore
  } = mount;
  const { runtime, activeCompactions, liveEngines, recoveryConfigs } = registry;
  const { publicBiliInfo, invalidateBiliDetection, effectivePressureBreakerAction } = inspector;
  const handleSettings = createSettingsHandler(mount, inspector);
  function resolveSessionTarget(sessionId) {
    const sessions = getSessions();
    const session = typeof sessions?.get === "function" ? sessions.get(sessionId) : null;
    const engine = runtime.getEngineForSession(session);
    return { session, engine, sessions };
  }
  function isSessionBusy(sessionId, engine, session) {
    return progressTracker.hasActiveRun(sessionId) || isGlobalSessionBusy(sessionId) || Boolean(session && engine?._busy?.has(session));
  }
  async function handleBiliRpc(method, params) {
    const sessionId = resolveSessionId(params);
    if (method === "bili-inspect") {
      const { session: session2, engine: engine2 } = resolveSessionTarget(sessionId);
      const activeBackupStore = engine2?.backupStore ?? backupStore;
      const bili = publicBiliInfo(session2);
      const backups = activeBackupStore.list(sessionId);
      const busy = isSessionBusy(sessionId, engine2, session2) || activeCompactions.has(sessionId);
      return { bili, backups, busy, hasOpenTurn: bili.hasOpenTurn };
    }
    if (params.confirmIrreversible !== true) {
      throw createRpcError(
        "CONFIRMATION_REQUIRED",
        "Irreversible conversion requires confirmIrreversible: true."
      );
    }
    const { sessions, session, engine } = resolveSessionTarget(sessionId);
    if (!session) {
      throw createRpcError("SESSION_NOT_FOUND", `Session "${sessionId}" is not loaded.`);
    }
    if (!engine || typeof engine.migrateBiliSession !== "function") {
      throw createRpcError("ENGINE_UNAVAILABLE", "Weave compaction engine is not ready for this session.");
    }
    if (isSessionBusy(sessionId, engine, session)) {
      throw createRpcError("busy", "Compaction or migration is already in progress for this session.");
    }
    const det = detectBiliSession(session);
    if (!det.detected) {
      throw createRpcError("NOT_BILI_SESSION", "No unmigrated billion-context format detected in this session.");
    }
    if (det.hasOpenTurn) {
      throw createRpcError("busy", "Cannot convert while a turn is open; wait until the session is idle.");
    }
    const persistence = getPersistence();
    const result = await engine.migrateBiliSession(session, {
      asyncRollingWave: true,
      sessions,
      backend: persistence,
      sessionPersistence: persistence
    });
    invalidateBiliDetection(session);
    return result;
  }
  async function handleBackupRpc(method, params) {
    const sessionId = resolveSessionId(params);
    if (method === "backup-list") {
      const { engine: engine2 } = resolveSessionTarget(sessionId);
      const activeBackupStore = engine2?.backupStore ?? backupStore;
      const summary = summarizeBackups(activeBackupStore, sessionId);
      return {
        backups: activeBackupStore.list(sessionId),
        pendingRestore: activeBackupStore.readPendingRestore(sessionId),
        originalBackupId: summary.originalBackupId,
        latestBackupId: summary.latestBackupId,
        items: summary.items
      };
    }
    if (params.confirmRestore !== true) {
      throw createRpcError("CONFIRMATION_REQUIRED", "Backup restore requires confirmRestore: true.");
    }
    const backupId = typeof params.backupId === "string" && params.backupId.trim() ? params.backupId.trim() : void 0;
    const { engine, session, sessions } = resolveSessionTarget(sessionId);
    const { stockAdapter } = services;
    const defaultSpec = [...recoveryConfigs.values()][0];
    const stateStore = engine?.sessionState ?? defaultSpec?.[1] ?? null;
    const transactionKey = stateStore ? `${stateStore.root}:${JSON.stringify(sessionId)}` : `restore:${JSON.stringify(sessionId)}`;
    const isBusy = activeTransactions.has(transactionKey) || isSessionBusy(sessionId, engine, session) || Boolean(engine?._busy && [...engine._busy].some((s) => s?.id === sessionId));
    if (isBusy) {
      throw createRpcError("busy", "Cannot restore while compaction, migration, or another restore is active on this session.");
    }
    const persistence = getPersistence();
    let res;
    if (engine && typeof engine.restoreSessionBackupFor === "function") {
      res = await engine.restoreSessionBackupFor(sessionId, {
        backupId,
        sessions,
        backend: persistence,
        sessionPersistence: persistence,
        stockAdapter
      });
    } else {
      activeTransactions.add(transactionKey);
      try {
        res = await progressTracker.withRun(
          sessionId,
          { trigger: "restore", phase: "restoring", overallPercent: 20 },
          () => restoreSessionBackup(backupStore, {
            sessionId,
            backupId,
            sessions,
            backend: persistence,
            sessionPersistence: persistence,
            stockAdapter,
            stateStore: defaultSpec?.[1],
            journal: defaultSpec?.[0]
          })
        );
      } finally {
        activeTransactions.delete(transactionKey);
      }
    }
    if (session) invalidateBiliDetection(session);
    return {
      status: res.status,
      requiresReopen: res.requiresReopen === true,
      backupId: res.backupId,
      backupPath: res.backupPath,
      targetPath: res.targetPath
    };
  }
  async function resolveOrphanResumeAgent(session, engine, pendingId) {
    if (!session || typeof engine?._assertOrphanResumeReady !== "function") {
      throw createRpcError("ENGINE_UNAVAILABLE", "Pending continuation verification is unavailable.");
    }
    const id = session.id;
    await engine._assertOrphanResumeReady(session, pendingId);
    if (getSessions()?.get?.(id) !== session || runtime.getEngineForSession(session) !== engine || engine._disposed || typeof engine.compactNow !== "function") {
      throw createRpcError("ENGINE_UNAVAILABLE", "The original session and compaction engine must be available.");
    }
    if (isSessionBusy(id, engine, session) || activeCompactions.has(id)) {
      throw createRpcError("busy", "Compaction is currently active.");
    }
    if (services.stockAdapter?.blocked?.has(id)) {
      throw createRpcError("RECOVERY_REQUIRED", "Recovery required before resuming pending continuation.");
    }
    const agent = safeGetService(engine.ctx, "agents")?.get?.(id) ?? engine._resolveLiveAgent?.(session);
    if (agent?.session !== session || typeof agent.runMaintenance !== "function") {
      throw createRpcError("ENGINE_UNAVAILABLE", "Active agent unavailable to resume pending continuation.");
    }
    return agent;
  }
  async function readCompactionStatus(id, locale) {
    const status = inspector.compactionStatus(id, { locale });
    const job = status.resumable;
    if (!job?.orphanedPending || job.verificationState !== "verified_valid" || job.lastErrorCode || status.active) return status;
    const { engine, session } = resolveSessionTarget(id);
    try {
      await resolveOrphanResumeAgent(session, engine, job.jobId);
      job.discardOnly = false;
    } catch {
    }
    return status;
  }
  async function resumeOrphanedPending(session, engine, params) {
    if (params.confirmResume !== true || !params.pendingId) {
      throw createRpcError("CONFIRMATION_REQUIRED", "Confirm this checkpoint before resuming. Summary model charges may apply.");
    }
    const agent = await resolveOrphanResumeAgent(session, engine, params.pendingId);
    let result;
    try {
      result = await engine.compactNow(agent, void 0, `rpc-resume-${session.id}`, true, { pendingId: params.pendingId });
    } catch (error) {
      if (error?.cause?.code === "CONTINUATION_PENDING_CHANGED") throw error.cause;
      throw error;
    }
    invalidateBiliDetection(session);
    return { accepted: true, alreadyRunning: false, completed: Boolean(result), continuedPending: true, runId: result?.runId ?? null };
  }
  async function handleCompactionControlRpc(method, params) {
    const sessionId = resolveSessionId(params);
    if (method === "discard-resume" && params.confirmDiscard !== true) {
      throw createRpcError("CONFIRMATION_REQUIRED", "Discarding resumable progress requires confirmDiscard: true.");
    }
    const { engine, session, sessions } = resolveSessionTarget(sessionId);
    if (method === "cancel-compaction") {
      const res2 = typeof engine?.cancelActiveCompactionFor === "function" ? engine.cancelActiveCompactionFor(sessionId) : progressTracker.cancelRun(sessionId);
      return {
        cancelled: res2?.cancelled === true,
        runId: res2?.runId ?? null
      };
    }
    if (method === "discard-resume") {
      if (isSessionBusy(sessionId, engine, session)) {
        throw createRpcError("busy", "Compaction is currently active; pause it before discarding saved progress.");
      }
      if (engine && typeof engine.discardResumableFor === "function") {
        return engine.discardResumableFor(sessionId);
      }
      const activeStateStore = engine?.sessionState ?? defaultStateStore;
      return {
        discarded: clearResumableCompaction(activeStateStore, sessionId),
        clearedContinuation: clearPendingContinuation(activeStateStore, sessionId)
      };
    }
    if (isSessionBusy(sessionId, engine, session)) {
      return {
        accepted: true,
        alreadyRunning: true,
        completed: false,
        runId: progressTracker.snapshot(sessionId)?.runId ?? null
      };
    }
    if (!session) {
      throw createRpcError("SESSION_NOT_FOUND", `Session "${sessionId}" is not loaded.`);
    }
    const resume = method === "resume-compaction";
    const state = (engine?.sessionState ?? defaultStateStore)?.read(sessionId, { bypassCache: true });
    if (!resume) assertRetryAllowed(state);
    if (resume && (params.pendingId !== void 0 || hasOrphanedPending(state))) {
      return resumeOrphanedPending(session, engine, params);
    }
    const action = resume ? "resumeCompactionFor" : "retryCompactionFor";
    if (typeof engine?.[action] !== "function") {
      throw createRpcError("ENGINE_UNAVAILABLE", "Weave compaction engine is not ready for this session.");
    }
    const persistence = getPersistence();
    const res = await engine[action](session, {
      ...resume ? { manualRetry: true } : {},
      asyncRollingWave: true,
      idempotent: true,
      sessions,
      backend: persistence,
      sessionPersistence: persistence
    });
    if (resume && !res) {
      throw createRpcError("NO_RESUMABLE_COMPACTION", "No resumable compaction job exists for this session.");
    }
    invalidateBiliDetection(session);
    return {
      accepted: true,
      alreadyRunning: res?.alreadyRunning === true,
      completed: res?.completed === true,
      runId: res?.runId ?? null
    };
  }
  async function handleBreakerRpc(method, params) {
    const sessionId = resolveSessionId(params);
    if (method === "bypass-breaker") {
      const bypass = params.bypass !== false;
      if (bypass === true && params.confirmBypass !== true) {
        throw createRpcError("CONFIRMATION_REQUIRED", "Bypassing the circuit breaker requires confirmBypass: true.");
      }
      const { engine: engine2 } = resolveSessionTarget(sessionId);
      const action = effectivePressureBreakerAction(engine2);
      if (bypass === true && action === "block") {
        throw createRpcError(
          "BREAKER_BLOCK_POLICY",
          "pressureBreakerAction is set to block; bypassing the circuit breaker is disabled."
        );
      }
      let summary;
      if (engine2 && typeof engine2.setBreakerBypassFor === "function") {
        summary = engine2.setBreakerBypassFor(sessionId, bypass);
      } else {
        const activeStateStore = engine2?.sessionState ?? defaultStateStore;
        const nextState = activeStateStore.update(sessionId, (current) => ({
          ...current,
          breakerBypassed: current.stopped ? Boolean(bypass) : false
        }));
        summary = publicBreakerSummary(nextState, action);
      }
      return { ok: true, sessionId, ...summary };
    }
    const { engine, session } = resolveSessionTarget(sessionId);
    if (isSessionBusy(sessionId, engine, session)) {
      throw createRpcError(
        "busy",
        "Compaction or migration is currently active for this session; pause or wait for it to finish before resetting."
      );
    }
    let result;
    if (engine && typeof engine.resetBreakerFor === "function") {
      result = await engine.resetBreakerFor(session ?? sessionId);
    } else {
      result = await resetStoredBreaker(sessionId, mount, effectivePressureBreakerAction(engine));
    }
    for (const liveEngine of liveEngines) {
      liveEngine._clearInMemoryBreaker?.(sessionId, session);
    }
    return result;
  }
  async function handleArchiveRpc(method, params) {
    const engine = runtime.getDefaultEngine();
    const archive = engine?.archive ?? defaultArchiveStore;
    let result;
    if (method === "archive-compress-legacy") result = await archive.compressLegacySpans();
    if (method === "archive-cleanup-orphans") {
      if (params.confirmDelete !== true) {
        throw createRpcError("CONFIRMATION_REQUIRED", "Orphan archive cleanup requires confirmDelete: true.");
      }
      result = await archive.cleanupOrphanArchives({ confirmDelete: true, ...inspector.buildArchiveOptions(engine) });
    }
    const storage = await inspector.collectArchiveStorageSummary(engine, { force: true });
    return { ...result, storage };
  }
  async function handleSkipOnceRpc(params, locale) {
    const sessionId = resolveSessionId(params);
    const { engine, session } = resolveSessionTarget(sessionId);
    if (!engine || typeof engine.armSkipCompactionOnce !== "function") {
      throw createRpcError("ENGINE_UNAVAILABLE", locale === "en" ? "Weave compaction engine is not ready for this session." : "Weave \u538B\u7F29\u5F15\u64CE\u5C1A\u672A\u5C31\u7EEA\u3002");
    }
    const res = await engine.armSkipCompactionOnce(session ?? sessionId);
    return {
      ...res,
      message: locale === "en" ? "One-shot skip armed. Please resend your message." : "\u5DF2\u6302\u8D77\u5355\u6B21\u8DF3\u8FC7\uFF0C\u8BF7\u91CD\u65B0\u53D1\u9001\u6D88\u606F"
    };
  }
  async function handleResetWindowRpc(params) {
    const sessionId = resolveSessionId(params);
    const { engine, session } = resolveSessionTarget(sessionId);
    let cleared = false;
    if (engine && typeof engine.clearSessionWindowLock === "function") {
      cleared = engine.clearSessionWindowLock(session ?? sessionId).cleared === true;
    } else {
      defaultStateStore.update(sessionId, (state) => {
        if (!Object.hasOwn(state, "window") || state.window === void 0) return state;
        cleared = true;
        const next = { ...state };
        delete next.window;
        return next;
      });
      forgetLockedWindow(sessionId);
    }
    return {
      ok: true,
      sessionId,
      cleared,
      windowStatus: inspector.collectWindowStatus(sessionId)
    };
  }
  return async function handleRuntimeRpc(payload) {
    const method = typeof payload?.method === "string" ? payload.method : "";
    const params = payload?.params && typeof payload.params === "object" ? payload.params : {};
    const locale = resolveUiLocale({ locale: params.locale, language: mount.engineConfig?.language });
    switch (method) {
      case "status":
        return readCompactionStatus(params.sessionId, locale);
      case "self-check":
        return runtime.inspectSession(resolveSessionId(params));
      case "skip-once":
        return handleSkipOnceRpc(params, locale);
      case "reset-window":
        return handleResetWindowRpc(params);
      case "bili-inspect":
      case "bili-migrate":
        return handleBiliRpc(method, params);
      case "backup-list":
      case "backup-restore":
        return handleBackupRpc(method, params);
      case "cancel-compaction":
      case "resume-compaction":
      case "discard-resume":
      case "retry-compaction":
        return handleCompactionControlRpc(method, params);
      case "bypass-breaker":
      case "reset-breaker":
        return handleBreakerRpc(method, params);
      case "archive-stats":
      case "archive-compress-legacy":
      case "archive-cleanup-orphans":
        return handleArchiveRpc(method, params);
      default:
        return handleSettings(payload, params);
    }
  };
}

// lib/index.js
setExternalFoldClassifier(isExternalFoldEvent);
var name = "compaction-weave";
var SUMMARY_RPC_PATH = "/plugins/dsh-compaction-weave/rpc";
var inject = [];
function provideService(ctx, key, value) {
  try {
    if (typeof ctx.provide === "function") ctx.provide(key, value);
    else ctx.reflect?.provide?.(key, value);
  } catch (error) {
    const warning = key === "compactionWeaveGate" ? "; load order is not guaranteed" : "";
    ctx.logger?.warn?.(`[compaction-weave] could not expose ${key}: ${error?.message ?? error}${warning}`);
  }
}
function createConfigListener(ctx, registry, state, { engineConfig, mode, logPath }) {
  return function onInternalConfig(raw, next) {
    const resolved = next();
    const rows = pluginRowsOf(resolved);
    if (rows === null) return resolved;
    const entryName = readEntryName(this, raw, resolved);
    registry.applyConfigOwnership(rows, entryName, this, raw, resolved);
    const matched = countEngineRows(rows);
    if (matched === 0) return resolved;
    const rewritten = mode === "disable-and-inject" ? injectBesideOfficial(rows, engineConfig) : renameOfficialRows(rows, engineConfig);
    if (rewritten === null) return resolved;
    for (const config of collectEngineConfigs(rewritten.plugins)) registry.registerRecoveryConfig(config);
    state.rewrites += 1;
    ctx.logger?.info?.(
      `[compaction-weave] engine installed in ${entryName} (mode=${mode}, ${matched} official row(s) rewritten)`
    );
    if (rewritten.strippedDisabled > 0) {
      ctx.logger?.warn?.(
        `[compaction-weave] stripped stale disabled: true on ${rewritten.strippedDisabled} replaced compaction row(s) (may be left over from billion-context or another plugin that modifies compaction-basic) so Weave can mount cleanly`
      );
    }
    if (rewritten.inheritedAutoFalse > 0) {
      ctx.logger?.warn?.(
        `[compaction-weave] detected inherited auto: false on ${rewritten.inheritedAutoFalse} replaced compaction row(s) (may be left over from billion-context or another plugin that modifies compaction-basic); automatic pressure compaction stays disabled unless auto: false is removed or engine.auto: true is configured`
      );
    }
    void writeReceipt(logPath, {
      at: (/* @__PURE__ */ new Date()).toISOString(),
      entry: entryName,
      mode,
      matched,
      rewritten: {
        rewritten: rewritten.rewritten ?? 0,
        strippedDisabled: rewritten.strippedDisabled ?? 0,
        inheritedAutoFalse: rewritten.inheritedAutoFalse ?? 0
      }
    }).catch(() => {
    });
    return withPluginRows(resolved, rewritten.plugins);
  };
}
function installRecovery(host, { services, registry, backupStore }) {
  const { sessions, sessionPersistence } = host;
  services.sessions = sessions;
  services.persistence = sessionPersistence;
  let adapter;
  if (isSqlitePersistence(sessionPersistence)) {
    host.logger?.info?.(
      "[compaction-weave] stock JSONL transaction adapter skipped on SQLite persistence; using native session commit"
    );
  } else {
    try {
      adapter = installStockTransactionAdapter(sessionPersistence, sessions, host.logger);
      for (const spec of registry.recoveryConfigs.values()) adapter.register(...spec);
      adapter.registerBackupStore(backupStore);
      host.provide("compactionWeaveTransactions", adapter);
      services.stockAdapter = adapter;
    } catch (error) {
      host.logger?.warn?.(`[compaction-weave] stock transaction support unavailable: ${error.message}`);
    }
  }
  return () => {
    if (services.sessions === sessions) services.sessions = null;
    if (services.persistence === sessionPersistence) services.persistence = null;
    if (services.stockAdapter === adapter) services.stockAdapter = void 0;
    adapter?.dispose();
  };
}
function injectBootToken(host, rpcToken, logger) {
  try {
    return host.on?.("webserver/index-inject", (table, peer) => {
      if (peer !== void 0 && peer?.principal?.kind !== "owner") return;
      if (Array.isArray(table) && !table.some((row) => row?.kind === "global" && row?.name === "__WEAVE_RPC_TOKEN__")) {
        table.push({ kind: "global", name: "__WEAVE_RPC_TOKEN__", value: rpcToken });
      }
    });
  } catch (error) {
    logger?.warn?.(`[compaction-weave] webserver/index-inject unavailable: ${error?.message ?? error}`);
  }
}
function installSettingsRoute(host, ctx, services, dispatch, cleanups) {
  let removeToken, removeRoute;
  const dispose = () => {
    if (!cleanups.delete(dispose)) return;
    try {
      if (typeof removeRoute === "function") removeRoute();
    } finally {
      if (typeof removeToken === "function") removeToken();
    }
  };
  cleanups.add(dispose);
  try {
    const rpcToken = getProcessRpcToken();
    removeToken = injectBootToken(host, rpcToken, ctx.logger);
    const getConnection = () => services.authConnection ?? services.connection ?? safeGetService(host, "connection") ?? safeGetService(ctx, "connection");
    return host.effect(() => {
      if (!cleanups.has(dispose)) return;
      removeRoute = host.webServer.register({
        kind: "exact",
        path: SUMMARY_RPC_PATH,
        auth: (request) => resolveSummaryRpcAuthPolicy(request, rpcToken),
        handler: (request, response, peer) => serveSummaryConfigRpc(request, response, dispatch, {
          getConnection,
          webServer: host.webServer,
          rpcToken,
          hostPeer: peer
        })
      });
      return dispose;
    }, "compaction-weave: summary settings route");
  } catch (error) {
    dispose();
    ctx.logger?.warn?.(`[compaction-weave] summary settings route unavailable: ${error?.message ?? error}`);
  }
}
function bindService(services, key, value) {
  services[key] = value;
  return () => {
    if (services[key] === value) services[key] = null;
  };
}
function apply(ctx, rawConfig = {}) {
  const mode = rawConfig?.mode === "disable-and-inject" ? "disable-and-inject" : "replace";
  const summaryConfigPath = defaultSummaryConfigPath();
  const savedSummary = readSummaryConfig(summaryConfigPath);
  const engineConfig = { ...rawConfig?.engine ?? {} };
  if (savedSummary?.provider && savedSummary?.model) {
    ctx.logger?.info?.(
      `[compaction-weave] summary model from settings: ${savedSummary.provider}/${savedSummary.model}` + (savedSummary.maxTokens === null ? "" : ` (maxTokens=${savedSummary.maxTokens})`)
    );
  }
  const logPath = rawConfig?.receiptPath ?? defaultReceiptPath();
  const state = { rewrites: 0 };
  const progressTracker = new CompactionProgressTracker();
  const resolvedStartup = resolveConfig(engineConfig);
  for (const warnItem of collectClampedConfigWarnings(engineConfig, resolvedStartup.config)) {
    ctx.logger?.warn?.(
      `[compaction-weave] clamped config ${warnItem.key}=${warnItem.requested} to ${warnItem.applied} (valid range: ${warnItem.min}..${warnItem.max})`
    );
  }
  const defaultArchive = resolvedStartup.config.archiveDir ?? defaultArchiveRoot();
  const defaultArchiveStore = new CompactionArchive({
    root: defaultArchive,
    maxSearchCacheSessionBytes: resolvedStartup.config.maxSearchCacheSessionBytes
  });
  const defaultJournalStore = CompactionJournal.alongside(defaultArchive);
  const backupStore = SessionBackupStore.alongside(defaultArchive);
  const defaultStateStore = new SessionStateStore(join13(dirname9(defaultJournalStore.root), "state"));
  const services = {};
  const mount = {
    engineConfig,
    resolvedStartup,
    summaryConfigPath,
    progressTracker,
    services,
    defaultArchiveStore,
    defaultJournalStore,
    backupStore,
    defaultStateStore,
    getLlm: () => services.llm ?? safeGetService(ctx, "llm"),
    getSessions: () => services.sessions ?? services.sessionList ?? safeGetService(ctx, "sessions"),
    getPersistence: () => services.persistence ?? services.stockAdapter?.backend ?? safeGetService(ctx, "sessionPersistence"),
    getSessionQuery: () => services.sessionQuery ?? safeGetService(ctx, "sessionQuery")
  };
  const registry = createWeaveRuntime(ctx, mount);
  mount.registry = registry;
  registry.registerRecoveryConfig(engineConfig);
  const inspector = createStatusInspector(mount);
  const dispatch = createRuntimeRpcHandler(mount, inspector);
  const cleanups = /* @__PURE__ */ new Set();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const remove of cleanups) {
      if (typeof remove !== "function") continue;
      try {
        remove();
      } catch (error) {
        ctx.logger?.warn?.(`[compaction-weave] cleanup failed: ${error.message}`);
      }
    }
    cleanups.clear();
    registry.dispose();
  };
  ctx.effect?.(() => dispose);
  const injectWhileMounted = (keys, install) => ctx.inject?.(keys, (host) => {
    if (!disposed) return install(host);
  });
  cleanups.add(installCommandHeartbeat(ctx));
  injectWhileMounted(["llm"], (host) => bindService(services, "llm", host.llm));
  injectWhileMounted(["connection"], (host) => bindService(services, "connection", host.connection));
  injectWhileMounted(["connection", "connection.authentication"], (host) => bindService(services, "authConnection", host.connection));
  injectWhileMounted(["sessionPersistence", "sessions"], (host) => installRecovery(host, mount));
  injectWhileMounted(["sessions"], (host) => bindService(services, "sessionList", host.sessions));
  injectWhileMounted(["sessionQuery"], (host) => bindService(services, "sessionQuery", host.sessionQuery));
  injectWhileMounted(["webServer"], (host) => installSettingsRoute(host, ctx, services, dispatch, cleanups));
  provideService(ctx, "compactionWeaveRuntime", registry.runtime);
  if (typeof ctx.on !== "function") {
    ctx.logger?.warn?.("[compaction-weave] ctx.on is unavailable; the engine will not be installed");
    return dispose;
  }
  cleanups.add(ctx.on("session/event", registry.applySessionEvent, { global: true }));
  cleanups.add(ctx.on("session/disposed", registry.disposeSession, { global: true }));
  const onConfig = createConfigListener(ctx, registry, state, { engineConfig, mode, logPath });
  cleanups.add(ctx.on("internal/config", onConfig, { global: true }));
  ctx.logger?.info?.(`[compaction-weave] gate ready (mode=${mode})`);
  provideService(ctx, "compactionWeaveGate", Object.freeze({
    owner: "dsh-compaction-weave",
    ready: true,
    rewrites: () => state.rewrites
  }));
  return dispose;
}
var index_default = { name, inject, apply };
export {
  SUMMARY_RPC_PATH,
  apply,
  countEngineRows,
  index_default as default,
  hasNonOfficialCompactionEngine,
  hasReplaceableEngine,
  inject,
  injectBesideOfficial,
  mergeSummaryConfig,
  name,
  readEntryName,
  renameOfficialRows
};
