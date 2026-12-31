export const DEFAULT_SUMMARY_RETRY_COUNT=2;
export const DEFAULT_SUMMARY_RETRY_DELAY_MS=1000;
export function summaryRetryPolicy(options={}) {
  return {count:Number.isInteger(options.retryCount)&&options.retryCount>=0&&options.retryCount<=4?options.retryCount:DEFAULT_SUMMARY_RETRY_COUNT,
    delayMs:Number.isInteger(options.retryDelayMs)&&options.retryDelayMs>=0&&options.retryDelayMs<=30000?options.retryDelayMs:DEFAULT_SUMMARY_RETRY_DELAY_MS};
}
export const CONTENT_RETRY_CODES=new Set(['SUMMARY_STRUCTURE_INVALID','SUMMARY_INVALID','SUMMARY_NOT_SMALLER','EMPTY_SUMMARY','CHECKPOINT_COVERAGE_INCOMPLETE','CONTINUATION_STRUCTURE','CONTINUATION_TOOL_OUTPUT','CONTINUATION_TOO_LARGE']);
export const EXPLICIT_HTTP_4XX_STATUSES=new Set([400,401,402,403,404,405,413,422]);
export function isExplicitHttp4xxError(error){
  const seen=new Set();
  for(let e=error,n=0;e&&n<5&&!seen.has(e);e=e.cause,n++){
    seen.add(e);
    const status=Number(e.status??e.statusCode??e.httpStatus??e.response?.status??e.failure?.status);
    if(EXPLICIT_HTTP_4XX_STATUSES.has(status))return true;
  }
  return false;
}

const TRANSPORT_RETRY_CODES = new Set([
  'RATE_LIMIT', 'SERVER', 'OVERLOADED', 'TIMEOUT', 'TRANSPORT', 'ECONNRESET', 'ETIMEDOUT',
  'ECONNABORTED', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'NETWORK_ERROR',
  'NETWORK', 'STREAM_INTERRUPTED', 'STREAM_ERROR', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'ABORTED',
]);
function isTransportRetryableNode(node) {
  const status = Number(node.status ?? node.statusCode ?? node.httpStatus ?? node.response?.status ?? node.failure?.status);
  if ([408, 425, 429, 500, 502, 503, 504].includes(status)) return true;
  if (TRANSPORT_RETRY_CODES.has(node.code)) return true;
  if (node.name === 'AbortError' || node.name === 'APIConnectionTimeoutError') return true;
  return /fetch failed|\b(?:request|connection|connect|read|headers|body) (?:timed out|timeout)\b|network (?:error|failure)|socket hang up|connection (?:error|reset|closed)|premature (?:close|end)|stream (?:interrupted|disconnected)|\b(?:HTTP[ /:]*)?(?:429|502|503|504)\b/i.test(node.message ?? '');
}

const MAX_OPAQUE_ERROR_NODES = 32;
const RATE_LIMIT_CODE_RE = /rate[_-]?limit|too[_-]?many[_-]?requests|\b429\b/i;
const RATE_LIMIT_MSG_RE = /\b(?:HTTP[ /:]*)?429\b|rate[_\s-]?limit|too\s+many\s+requests|\b(?:RPM|TPM)\b/i;
const OPAQUE_EXCLUDED_CODES = new Set([
  'ABORTED', 'CANCELLED', 'CANCELED', 'SUMMARY_TIMEOUT', 'TIMEOUT', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'CONTEXT_WINDOW_EXCEEDED', 'CONTEXT_LENGTH_EXCEEDED', 'PROMPT_TOO_LONG', 'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_CONTENT', 'IMAGE_OFFLOAD_REQUIRED', 'BILI_PROXY_CONFLICT', 'BILI_COEXISTENCE_CONFLICT',
  'UNSUPPORTED_REASONING_EFFORT', 'INVALID_REQUEST', 'INVALID_REQUEST_ERROR', 'MAX_TOKENS',
]);
const OPAQUE_EXCLUDED_CODE_RE =
  /AUTH|CREDENTIAL|PERMISSION|UNAUTHORIZED|FORBIDDEN|INVALID_API_KEY|QUOTA|BILLING|PAYMENT_REQUIRED|MODEL_NOT_FOUND|NOT_FOUND|CONTENT_POLICY|CONTENT_FILTER|SAFETY|POLICY_VIOLATION/i;
const OPAQUE_EXCLUDED_MESSAGES = [
  RATE_LIMIT_MSG_RE,
  /\b(?:aborted|cancelled|canceled|timed?\s*out|timeout)\b/i,
  /\b(?:invalid[_ -]?api[_ -]?key|authentication|unauthorized|permission[_ -]?denied|forbidden|access[_ -]?denied|invalid[_ -]?token|401\s+unauthorized|403\s+forbidden)\b/i,
  /\b(?:insufficient[_ -]?quota|account[_ -]?quota|quota[_ -]?exceeded|payment[_ -]?required|billing|402\s+payment)\b/i,
  /\b(?:model[_ -]?not[_ -]?found|does not exist|no such model|unknown model|404\s+not\s+found)\b/i,
  /(?:\b|_)(?:content[_ -]?policy|content[_ -]?filter|safety|moderation|policy[_ -]?violation)(?=\b|_)/i,
  /\b(?:HTTP(?:\/\d(?:\.\d)?)?[ /:]*|status(?:[ _]?code)?[ :=]*)(?:4\d\d|5\d\d)\b|\b400\s+bad\s+request\b/i,
  /(?:^|[:\n]\s*)(?:4\d\d|5\d\d)(?:\s*[-:{\["']|\s+[A-Za-z])/,
  /(?:context\s+length|context\s+window|model\s+window|maximum\s+context|too\s+long|payload\s+too\s+large|request\s+entity\s+too\s+large|oversized\s+content|CONTEXT_WINDOW_EXCEEDED|CONTEXT_LENGTH_EXCEEDED)/i,
  /(?:cannot contain image output|does not support image|image input|multimodal|too many images|image dimensions?)/i,
  /preflight_compress_failed|payload\s+core\s+text\s+alone\s+is\b|no\s+upstream\s+can\s+accept\s+it/i,
  /deferred\s+response\b[\s\S]{0,120}\bnot\s+supported\b/i,
];

const PI_AI_TARGET_CODES = new Set(['PI_AI_ERROR']);
const INVALID_REQUEST_CODES = new Set(['INVALID_REQUEST', 'INVALID_REQUEST_ERROR']);
const VERBATIM_OPAQUE_TARGET_CODES = new Set(['PI_AI_ERROR', 'INVALID_REQUEST', 'INVALID_REQUEST_ERROR']);

function hasNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasParamField(obj) {
  return Boolean(obj && typeof obj === 'object' && (hasNonEmptyString(obj.param) || hasNonEmptyString(obj.parameter)));
}

function hasStructuredParamError(node) {
  if (!node || typeof node !== 'object') return false;
  for (const candidate of [node, node.error, node.details, node.body, node.body?.error, node.response?.body?.error]) {
    if (hasParamField(candidate)) return true;
  }
  for (const list of [node.errors, node.details?.errors]) {
    if (Array.isArray(list) && list.some(hasParamField)) return true;
  }
  return false;
}

function excludesOpaqueRescue(node, { allowInvalidRequestCode = false } = {}) {
  if (node && typeof node === 'object') {
    if (hasStructuredParamError(node)) return true;
    if (isTransportRetryableNode(node)) return true;
    for (const raw of [node.status, node.statusCode, node.httpStatus, node.response?.status]) {
      const status = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
      if (Number.isFinite(status) && status >= 400) return true;
    }
    if (node.name === 'TimeoutError') return true;
    if (typeof node.type === 'string') {
      const typeUpper = node.type.trim().toUpperCase();
      const allowedInvalidType = allowInvalidRequestCode && INVALID_REQUEST_CODES.has(typeUpper);
      if (
        !allowedInvalidType &&
        (RATE_LIMIT_CODE_RE.test(node.type) || OPAQUE_EXCLUDED_CODES.has(typeUpper) || OPAQUE_EXCLUDED_CODE_RE.test(node.type))
      ) {
        return true;
      }
    }
    const codes = [node.code, node.failureCode, ...(Array.isArray(node.failureCodes) ? node.failureCodes : [])];
    for (const code of codes) {
      if (typeof code !== 'string') continue;
      const upper = code.trim().toUpperCase();
      if (allowInvalidRequestCode && INVALID_REQUEST_CODES.has(upper)) continue;
      if (RATE_LIMIT_CODE_RE.test(code) || OPAQUE_EXCLUDED_CODES.has(upper) || OPAQUE_EXCLUDED_CODE_RE.test(code)) return true;
    }
  }
  const message = typeof node === 'string' ? node : node.message;
  if (typeof message !== 'string') return false;
  const trimmed = message.trim();
  return OPAQUE_EXCLUDED_MESSAGES.some((pattern) => pattern.test(trimmed));
}

function matchesZeroOutputOpaqueError(error, { targetCodes, allowInvalidRequestCode }) {
  if (!error || typeof error !== 'object') return false;
  if (error.code != null && error.code !== '' && (typeof error.code !== 'string' || !targetCodes.has(error.code.trim().toUpperCase()))) {
    return false;
  }
  if ((error.textChars ?? error.diagnostics?.textChars) !== 0 ||
      (error.reasoningChars ?? error.diagnostics?.reasoningChars) !== 0) return false;
  for (const src of [error, error.diagnostics, error.failure]) {
    if (!src || typeof src !== 'object') continue;
    for (const key of ['textChars', 'reasoningChars', 'reasoningTokens']) {
      if (key in src && src[key] !== 0) return false;
    }
    if (src.observedReasoning === true || src.zeroTextReasoning === true || src.sawToolCall === true) return false;
  }
  if (isExplicitHttp4xxError(error)) return false;

  // Only the primary chain and the direct failure can establish the target code.
  const seen = new Set();
  let hasTargetCode =
    typeof error.failure?.code === 'string' && targetCodes.has(error.failure.code.trim().toUpperCase());
  for (let e = error; e && !seen.has(e); e = e.cause) {
    if (seen.size >= MAX_OPAQUE_ERROR_NODES) return false;
    seen.add(e);
    if (typeof e.code === 'string' && targetCodes.has(e.code.trim().toUpperCase())) hasTargetCode = true;
  }
  if (!hasTargetCode) return false;
  const addNestedNode = (value) => {
    if (value && (typeof value === 'object' || typeof value === 'string')) seen.add(value);
  };
  // Set iteration visits newly added nodes, including causes of failure records.
  // Decline rescue if the graph cannot be fully checked within the bound.
  for (const node of seen) {
    if (excludesOpaqueRescue(node, { allowInvalidRequestCode })) return false;
    if (typeof node !== 'object') continue;
    addNestedNode(node.cause);
    addNestedNode(node.failure);
    addNestedNode(node.error);
    addNestedNode(node.details);
    addNestedNode(node.body);
    addNestedNode(node.body?.error);
    addNestedNode(node.response?.body);
    addNestedNode(node.response?.body?.error);
    for (const list of [node.failures, node.errors, node.details?.errors]) {
      if (!Array.isArray(list)) continue;
      if (list.length > MAX_OPAQUE_ERROR_NODES) return false;
      for (const item of list) addNestedNode(item);
    }
    if (seen.size > MAX_OPAQUE_ERROR_NODES) return false;
  }
  return true;
}

export function hasInvalidRequestErrorCode(error) {
  if (!error || typeof error !== 'object') return false;
  const seen = new Set();
  for (let e = error, n = 0; e && typeof e === 'object' && n < 5 && !seen.has(e); e = e.cause, n += 1) {
    seen.add(e);
    for (const raw of [e.code, e.failure?.code, e.error?.code, e.body?.error?.code, e.response?.body?.error?.code]) {
      if (typeof raw === 'string' && INVALID_REQUEST_CODES.has(raw.trim().toUpperCase())) return true;
    }
  }
  return false;
}

export function isZeroOutputOpaquePiAiError(error) {
  return matchesZeroOutputOpaqueError(error, {
    targetCodes: PI_AI_TARGET_CODES,
    allowInvalidRequestCode: false,
  });
}

// Scoped predicate for the single verbatim -> compact downgrade only.
// Never call this from retryableSummaryError; INVALID_REQUEST stays fail-fast globally.
export function isZeroOutputOpaqueVerbatimError(error) {
  return matchesZeroOutputOpaqueError(error, {
    targetCodes: VERBATIM_OPAQUE_TARGET_CODES,
    allowInvalidRequestCode: true,
  });
}

export function retryableSummaryError(error){
  if(isExplicitHttp4xxError(error))return false;
  if(CONTENT_RETRY_CODES.has(error?.code)||error?.code==='SUMMARY_TIMEOUT')return true;
  const chain=[],seen=new Set();
  for(let e=error,n=0;e&&n<5&&!seen.has(e);e=e.cause,n++){seen.add(e);chain.push(e);}
  for(const e of chain){
    if (isTransportRetryableNode(e)) return true;
  }
  if (isZeroOutputOpaquePiAiError(error)) return true;
  return false;
}
export async function waitForSummaryRetry(base,index,signal){
  signal?.throwIfAborted?.();const ms=Math.min(30000,base*2**Math.max(0,index-1));
  if(ms>0)await new Promise((resolve,reject)=>{
    let settled=false;
    const onAbort=()=>{if(settled)return;settled=true;clearTimeout(timer);reject(signal.reason??Object.assign(new Error('Aborted'),{code:'ABORTED'}));};
    const timer=setTimeout(()=>{if(settled)return;settled=true;signal?.removeEventListener?.('abort',onAbort);resolve();},ms);
    signal?.addEventListener?.('abort',onAbort,{once:true});
  });
  signal?.throwIfAborted?.();return ms;
}
