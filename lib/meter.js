// Assemble streamed summaries and meter projected messages without session writes.
// Final blocks supersede deltas. Host-specific usage and detached-session
// recovery stay here while fixed-density pricing is shared with snapshots.

import { estimateMessageContentTokens, estimateUniversalMessageTokens, measureUniversalSnapshot,
  scanInputImages, scanVisibleImagesFromSnapshot } from './core/meter.js';
import { isBlankIgnoringInvisibleFormatChars } from './core/text-structure.js';
import { isSafetyOrInvalidPromptError } from './summary-retry.js';

/**
 * 没有 `index` 的 chunk 共用的 partial 键。
 * 用 Symbol 而不是数字，避免和真实 index 撞键。
 */
const ANONYMOUS_BLOCK = Symbol('anonymous-block');

export class SummaryAssembler {
  constructor() {
    /**
     * index → { blockType, text, block }
     * `block` 一旦被 block-end 填上就是终态，后续同 index 的 delta 一律忽略。
     * @type {Map<number, {blockType:string, text:string, block:any}>}
     */
    this._partials = new Map();
    /** 流里出现过的 index，按首次出现顺序。 @type {number[]} */
    this._order = [];
    /** @type {string[]} */
    this._reasoning = [];
    /** @type {number} */
    this._reasoningChars = 0;
    /** @type {{inputTokens?:number, outputTokens?:number, cacheReadTokens?:number, cacheWriteTokens?:number}|null} */
    this.usage = null;
    /** @type {{kind:string, failure?:unknown}|null} */
    this.finish = null;
    this._chunkCount = 0;
    this._sawToolCall = false;
  }

  _recordUsage(raw) {
    if (!raw || typeof raw !== 'object') return;
    const parsed = compactUsage({
      inputTokens: pickNumber(raw.inputTokens, raw.input_tokens, raw.promptTokens, raw.prompt_tokens),
      outputTokens: pickNumber(raw.outputTokens, raw.output_tokens, raw.completionTokens, raw.completion_tokens),
      totalTokens: pickNumber(raw.totalTokens, raw.total_tokens),
      cacheReadTokens: pickNumber(
        raw.cacheReadTokens,
        raw.cache_read_input_tokens,
        raw.cachedInputTokens,
        raw.prompt_tokens_details?.cached_tokens,
        raw.input_tokens_details?.cached_tokens,
      ),
      cacheWriteTokens: pickNumber(
        raw.cacheWriteTokens,
        raw.cache_creation_input_tokens,
        raw.cacheCreationInputTokens,
        raw.prompt_tokens_details?.cache_creation_tokens,
        raw.input_tokens_details?.cache_creation_tokens,
      ),
      reasoningTokens: pickNumber(
        raw.reasoningTokens,
        raw.reasoning_tokens,
        raw.thinkingTokens,
        raw.thinking_tokens,
        raw.output_tokens_details?.reasoning_tokens,
        raw.completion_tokens_details?.reasoning_tokens,
      ),
    });
    if (parsed) {
      this.usage = this.usage ? { ...this.usage, ...parsed } : parsed;
    }
  }

  /** @param {any} chunk */
  push(chunk) {
    if (!chunk || typeof chunk !== 'object') return;
    this._chunkCount += 1;
    const change = { textChanged: false, reasoningChanged: false };

    switch (chunk.type) {
      case 'block-start': {
        this._ensure(chunk.index, chunk.blockType);
        if (chunk.blockType === 'tool-call' || chunk.blockType === 'tool_use') {
          this._sawToolCall = true;
        }
        break;
      }
      case 'text-delta':
      case 'reasoning-delta': {
        const text = chunk.text ?? chunk.delta ?? chunk.content;
        const isText = chunk.type === 'text-delta';
        const partial = this._ensure(chunk.index, isText ? 'text' : 'reasoning');
        // 已被 block-end 关闭：迟到的 delta 属于畸形流，忽略（宿主同样处理）。
        if (partial.block) break;
        if (typeof text === 'string' && text.length > 0) {
          partial.text += text;
          if (isText) {
            change.textChanged = true;
          } else {
            change.reasoningChanged = true;
            partial.reasoningChars += text.length;
            this._reasoningChars += text.length;
            this._reasoning.push(text);
          }
        }
        break;
      }
      case 'block-end': {
        const block = chunk.block;
        if (!block || typeof block !== 'object' || typeof block.type !== 'string') break;
        const partial = this._ensure(chunk.index, block.type);
        // 首次关闭生效；重关闭忽略，避免后来的畸形块覆盖已定稿内容。
        if (partial.block) break;
        if (block.type === 'tool-call' || block.type === 'tool_use') {
          this._sawToolCall = true;
        } else if (block.type === 'reasoning' || block.type === 'thinking') {
          const blockText =
            typeof block.text === 'string'
              ? block.text
              : typeof block.thinking === 'string'
                ? block.thinking
                : '';
          if (blockText.length > 0 && blockText !== partial.text) {
            change.reasoningChanged = true;
          }
          const prevChars = partial.reasoningChars ?? 0;
          const finalLen = Math.max(blockText.length, prevChars);
          this._reasoningChars += finalLen - prevChars;
          partial.reasoningChars = finalLen;
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0 && block.text !== partial.text) {
          change.textChanged = true;
        }
        partial.block = block;
        break;
      }
      case 'usage': {
        // ⚠️ 这里只能放**已定义的数值字段**。宿主 `session.append` 用
        // `snapshotJsonValue` 做无损 JSON 校验（`dsh-session/lib/index.js:1523`），
        // 它不像 `JSON.stringify` 那样把 undefined 丢掉，而是直接判定
        // "non-JSON-serializable data" 并抛错。而宿主自己的 `mapUsage`
        // （`dsh-llm-pi-ai/lib/index.js:1439-1446`）恰恰在缓存为 0 时会
        // **省略** `cacheReadTokens` / `cacheWriteTokens` —— 也就是说，
        // 一个完全合法的 usage 经过无条件四字段重建后，就会让压缩在提交阶段
        // 失败，只留下 compaction/start 和一个报错的 compaction/end。
        this._recordUsage(chunk.usage ?? chunk);
        break;
      }
      case 'finish': {
        // finish 的形态在不同适配器/版本里有三种：
        //   { type:'finish', kind:'max-tokens' }
        //   { type:'finish', reason:{ kind:'max-tokens', failure? } }
        //   { type:'finish', finishReason:'max-tokens' }
        this._recordUsage(chunk.usage ?? chunk.reason?.usage);
        const reason = chunk.reason;
        const kind =
          typeof chunk.kind === 'string'
            ? chunk.kind
            : typeof reason === 'string'
              ? reason
              : typeof reason?.kind === 'string'
                ? reason.kind
                : typeof chunk.finishReason === 'string'
                  ? chunk.finishReason
                  : 'stop';
        if (kind === 'tool-calls' || kind === 'tool_calls' || kind === 'tool_use') {
          this._sawToolCall = true;
        }
        const failure = chunk.failure ?? chunk.error ?? reason?.failure ?? reason?.error;
        const finishError = chunk.error ?? reason?.error;
        const finishCode =
          typeof chunk.code === 'string' && chunk.code.trim().length > 0
            ? chunk.code
            : typeof reason?.code === 'string' && reason.code.trim().length > 0
              ? reason.code
              : undefined;
        const rawDetail = reason?.detail ?? chunk.detail;
        const detailCandidates = [
          reason?.reason,
          reason?.message,
          reason?.detail,
          reason?.incomplete_details?.reason,
          chunk.incomplete_details?.reason,
          chunk.detail,
          chunk.message,
        ];
        const detail = detailCandidates.find((v) => typeof v === 'string' && v.trim().length > 0);
        const isSafetyKind = (value) =>
          typeof value === 'string' &&
          ['content_filter', 'content-filter', 'safety', 'refusal', 'moderation', 'invalid_prompt', 'invalid-prompt'].includes(
            value.trim().toLowerCase(),
          );
        const nextFinish = {
          kind,
          failure,
          ...(finishCode !== undefined ? { code: finishCode } : {}),
          ...(finishError !== undefined ? { error: finishError } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(detail !== undefined ? { detail } : {}),
          ...(rawDetail !== undefined && rawDetail !== detail ? { rawDetail } : {}),
        };
        const finishIsSafety =
          isSafetyKind(kind) ||
          isSafetyOrInvalidPromptError(nextFinish) ||
          (rawDetail !== undefined && isSafetyOrInvalidPromptError(rawDetail));
        if (finishIsSafety) {
          this._safetyFinish = nextFinish;
        }
        // Once a safety/refusal termination arrives, never let a later finish overwrite it.
        if (!this._safetyFinish || finishIsSafety) {
          this.finish = nextFinish;
        }
        break;
      }
      case 'tool-call-delta':
      case 'tool-arg-delta':
      case 'tool-call':
      case 'tool_use':
        this._sawToolCall = true;
        break;
      default:
        break;
    }
    return change;
  }

  /**
   * 取（或建）某个 index 的 partial，与宿主 `ensure` 同义。
   *
   * ⚠️ 缺 `index` 的 chunk 必须落进**同一个** partial，不能每条都新建。
   * 宿主用 `partials.get(chunk.index)`：`undefined` 也是个普通键，
   * 所有没带 index 的 delta 都累加进那一份。这里若拿"当前序号"当键，
   * 两个连续的 `{type:'text-delta', text:'你'}` / `{text:'好'}` 会变成
   * 两个块，拼出来是 `你\n好` —— 一份被无声切成两半的正文。
   * @param {any} index
   * @param {string} blockType
   */
  _ensure(index, blockType) {
    const key = typeof index === 'number' ? index : ANONYMOUS_BLOCK;
    let partial = this._partials.get(key);
    if (!partial) {
      partial = { blockType, text: '', block: null, reasoningChars: 0 };
      this._partials.set(key, partial);
      this._order.push(key);
    }
    return partial;
  }

  /**
   * 把单个 partial 折叠成块，与宿主 `assemble` 同义：
   * 已关闭的取终态 block，未关闭的文本块用累积 delta。
   * @param {{blockType:string, text:string, block:any}} partial
   */
  _assemble(partial) {
    if (partial.block) return partial.block;
    switch (partial.blockType) {
      case 'text':
        return { type: 'text', text: partial.text };
      case 'reasoning':
        return { type: 'reasoning', text: partial.text };
      default:
        // 未关闭的非文本块（tool-call 等）：摘要用不到，返回 null 由调用方跳过。
        return null;
    }
  }

  /** 是否已经有可见正文。 */
  get hasText() {
    return this.blocks().some(
      (block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0,
    );
  }

  /**
   * 纯文本正文，按流顺序拼接。
   *
   * ⚠️ 块之间必须用换行连接，与 `blocksToText` 完全一致。
   * 这里曾经用空串 `join('')`：模型把九个 Markdown 小节各放在一个 text 块里、
   * 每块末尾不带换行时，拼出来就是 `## 1. …## 2. …## 3. …` 一整行 ——
   * 提交前的行首标题校验只会看到第 1 节，另外 8 节全被判成"缺失"，
   * 一份完全合法的摘要被拒绝。生成、校验、审计、存储必须共用**同一个**
   * 文本表示，否则"校验通过"和"存进去的东西"根本不是同一份。
   */
  get text() {
    return blocksToText(this.blocks());
  }

  get reasoningChars() {
    return this._reasoningChars;
  }

  get chunkCount() {
    return this._chunkCount;
  }

  get sawToolCall() {
    return this._sawToolCall === true;
  }

  /**
   * 折成 ContentBlock[]，按流顺序，**保留所有可组装的块类型**。
   *
   * ⚠️ 这里不能只留 text。摘要内容政策要做两件不同的事：
   * 图片块必须像宿主一样**显式拒绝**（`UNSUPPORTED_CONTENT`），
   * 而"先过滤掉再检查"等于把该报的错吞了 —— 模型输出了图片，
   * 插件却当成纯文本摘要提交成功，用户拿到一份缺内容的检查点。
   * 所以过滤交给调用方（`summaryText`）做，这里如实反映流里有什么。
   * 只有"未关闭且不属于 text/reasoning"的块才返回 null（tool-call 之类）。
   */
  blocks() {
    const out = [];
    for (const key of this._order) {
      const partial = this._partials.get(key);
      if (!partial) continue;
      const block = this._assemble(partial);
      if (!block) continue;
      out.push(block);
    }
    return out;
  }

  get hasSafetyFinish() {
    return Boolean(this._safetyFinish);
  }

  /**
   * 按官方 `finishError` 的语义把异常 finish 转成 throw。
   * @throws {Error}
   */
  throwIfFailed() {
    const finish = this._safetyFinish ?? this.finish;
    if (finish === null) return;
    const SAFETY_FINISH_KINDS = new Set([
      'content_filter',
      'content-filter',
      'safety',
      'refusal',
      'moderation',
    ]);
    const pickNonEmptyString = (...values) => {
      for (const value of values) {
        if (typeof value === 'string' && value.trim().length > 0) return value;
      }
      return null;
    };
    const extractFinishMessage = (fallback) =>
      pickNonEmptyString(
        finish.failure && typeof finish.failure === 'object' ? finish.failure.message : finish.failure,
        finish.error && typeof finish.error === 'object' ? finish.error.message : finish.error,
        finish.reason && typeof finish.reason === 'object' ? finish.reason.message : finish.reason,
        finish.rawDetail && typeof finish.rawDetail === 'object' ? finish.rawDetail.message : null,
        finish.detail,
      ) ?? fallback;
    const extractFinishCode = (fallback) =>
      pickNonEmptyString(
        finish.code,
        finish.failure && typeof finish.failure === 'object' ? finish.failure.code : null,
        finish.error && typeof finish.error === 'object' ? finish.error.code : null,
        finish.reason && typeof finish.reason === 'object' ? finish.reason.code : null,
        finish.detail && typeof finish.detail === 'object' ? finish.detail.code : null,
        finish.rawDetail && typeof finish.rawDetail === 'object' ? finish.rawDetail.code : null,
      ) ?? fallback;
    const extractFinishCause = () => {
      if (finish.failure !== undefined) return finish.failure;
      if (finish.error !== undefined) return finish.error;
      if (finish.rawDetail && typeof finish.rawDetail === 'object') return finish.rawDetail;
      if (finish.reason && typeof finish.reason === 'object') return finish.reason;
      return undefined;
    };
    const attachFinishContext = (error) => {
      error.finish = finish;
      if (finish.failure && typeof finish.failure === 'object') error.failure = finish.failure;
      if (finish.reason !== undefined) error.reason = finish.reason;
      if (finish.detail !== undefined || finish.rawDetail !== undefined) {
        error.detail = finish.rawDetail ?? finish.detail;
      }
      const cause = extractFinishCause();
      if (cause !== undefined) error.cause = cause;
      return error;
    };
    const normalizedKind = typeof finish.kind === 'string' ? finish.kind.trim().toLowerCase() : '';
    if (normalizedKind === 'invalid_prompt' || normalizedKind === 'invalid-prompt') {
      const error = new Error(extractFinishMessage(`summarization stream rejected (${normalizedKind})`));
      error.code = extractFinishCode('INVALID_PROMPT');
      error.finishKind = finish.kind;
      throw attachFinishContext(error);
    }
    if (SAFETY_FINISH_KINDS.has(normalizedKind)) {
      const error = new Error(
        extractFinishMessage(`summarization stream blocked by ${normalizedKind}`),
      );
      error.code = 'CONTENT_FILTER';
      error.finishKind = finish.kind;
      throw attachFinishContext(error);
    }
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      const error = new Error(extractFinishMessage(`summarization stream ended with ${finish.kind}`));
      error.code = extractFinishCode(finish.kind === 'aborted' ? 'ABORTED' : 'STREAM_ERROR');
      throw attachFinishContext(error);
    }
    if (
      finish.kind === 'max-tokens' ||
      finish.kind === 'max_tokens' ||
      finish.kind === 'max_output_tokens' ||
      (finish.kind === 'length' && (this.hasText || this._reasoningChars > 0))
    ) {
      const textChars = this.text.trim().length === 0 ? 0 : this.text.length;
      const error = new Error(
        `summarization truncated at the token cap (finish=${finish.kind}, textChars=${textChars}, reasoningChars=${this._reasoningChars}; incomplete checkpoint)`,
      );
      error.code = 'MAX_TOKENS';
      error.truncationFinishKind = finish.kind;
      error.textChars = textChars;
      error.reasoningChars = this._reasoningChars;
      throw error;
    }
    if (finish.kind === 'incomplete') {
      const error = new Error(extractFinishMessage('summarization stream ended incomplete'));
      error.code = extractFinishCode('INCOMPLETE');
      throw attachFinishContext(error);
    }
    if (this._safetyFinish) {
      const error = new Error(extractFinishMessage('summarization stream blocked by safety metadata'));
      error.code = extractFinishCode('CONTENT_FILTER');
      error.finishKind = finish.kind;
      throw attachFinishContext(error);
    }
    if (this._sawToolCall && !this.hasText) {
      const error = new Error('summarization model attempted a tool call without emitting summary text');
      error.code = 'SUMMARY_TOOL_CALL';
      error.toolCallAttempted = true;
      throw error;
    }
  }
}

function pickNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * 去掉值为 `undefined` 的键，得到一个**可被宿主无损 JSON 快照**接受的 usage 对象。
 *
 * `session.append` 走的是 `snapshotJsonValue`，它把 `undefined` 视为
 * 不可序列化（而不是像 `JSON.stringify` 那样跳过），所以任何值为 undefined
 * 的字段都必须在这里剔除。全部字段都缺失时返回 `null`，让调用方整段省略。
 *
 * @param {{inputTokens?:number, outputTokens?:number, totalTokens?:number, cacheReadTokens?:number, cacheWriteTokens?:number}} raw
 * @returns {{inputTokens?:number, outputTokens?:number, totalTokens?:number, cacheReadTokens?:number, cacheWriteTokens?:number}|null}
 */
export function compactUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
      count += 1;
    }
  }
  return count === 0 ? null : out;
}

/**
 * 粗估 token：CJK 按 1 字 ≈ 1 token，其余按 4 字符 ≈ 1 token。
 * 只用于"摘要是否比原文小"这类相对判断，不用于绝对预算。
 *
 * ⚠️ 这不是真实分词。宿主 `tokenMeter.estimateMessage` 同样是固定 4 字符/token
 * 加结构开销（`dsh-token-meter/lib/index.js:615-667`），两者都只是估算。
 * 任何"请求一定落在窗口内"的结论都不能建立在这个数上。
 *
 * @param {string} text
 */
export { approxTokens } from './core/meter.js';

/**
 * 从 ContentBlock[] 里抽纯文本。
 * @param {readonly any[]|undefined} blocks
 */
export function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/**
 * 官方 `summaryText` 的等价实现：**只拒绝图片**，其余块一律滤成 text。
 *
 * 宿主实现（`dsh-compaction-basic/lib/index.js:370-374`）：
 * ```js
 * function summaryText(blocks) {
 *   if (contentHasImage(blocks)) throw new LlmError("compaction summary cannot contain image output", "UNSUPPORTED_CONTENT");
 *   return blocks.filter((block) => block.type === "text");
 * }
 * ```
 * `contentHasImage` 只判 `block.type === "image"`（`dsh-llm/lib/index.js:593-595`）。
 *
 * ⚠️ 不能顺手把 reasoning 一起拒掉。开思考的模型先吐 `thinking_start/delta/end`
 * （pi-ai 映射成 reasoning 块）再吐正文是**正常流形态**，不是畸形流：
 * 宿主会接受这种摘要，而这里一旦报 `UNSUPPORTED_CONTENT`，
 * 三级目标链会连着三个都失败，用户看到的是"摘要模型全部失败"，
 * 实际每个模型都好好答完了。内部推理不进检查点是对的（它不该被存下来），
 * 但"不存"和"当作不支持内容拒绝"是两件完全不同的事。
 *
 * @param {readonly any[]} blocks
 * @returns {readonly {type:'text', text:string}[]}
 */
export function summaryText(blocks) {
  if (!Array.isArray(blocks)) {
    const error = new Error('summarization produced no text summary content');
    error.code = 'EMPTY_SUMMARY';
    throw error;
  }
  if (blocks.some((block) => block && typeof block === 'object' && block.type === 'image')) {
    const error = new Error('compaction summary cannot contain image output');
    error.code = 'UNSUPPORTED_CONTENT';
    throw error;
  }
  const text = blocksToText(blocks);
  if (isBlankIgnoringInvisibleFormatChars(text)) {
    const error = new Error('summarization produced no text summary content');
    error.code = 'EMPTY_SUMMARY';
    throw error;
  }
  return [{ type: 'text', text }];
}

function* readImageRows(session, seqs) {
  if (typeof session?.eventAt !== 'function') return;
  for (const seq of seqs) {
    const event = session.eventAt(seq);
    const user = event?.type === 'user/message';
    if (!user && event?.type !== 'tool/result') continue;
    const message = typeof session.deriveEventMessage === 'function'
      ? session.deriveEventMessage(event) : user ? event.data : event.data?.message;
    if (!Array.isArray(message?.content)) continue;
    yield { seq, role: user ? 'user' : 'tool', blocks: message.content, rawMeta: { eventType: event.type } };
  }
}

/** Only projected input images are offloadable. No attachment I/O or block copies. */
export function scanVisibleImages(session, seqs = undefined) {
  if (Array.isArray(session?.visible)) return scanVisibleImagesFromSnapshot(session, seqs);
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  return scanInputImages(readImageRows(session, Array.isArray(seqs) ? seqs : nodes));
}

/**
 * Format a compact metadata placeholder for an un-offloaded image when building
 * an in-memory summary request or replacing a `tool/result` image block.
 *
 * @param {object} block
 * @param {number} [seq]
 * @returns {string}
 */
export function formatStrippedImagePlaceholder(block, seq = undefined) {
  const att = block?.attachment && typeof block.attachment === 'object' ? block.attachment : null;
  const parts = [];
  if (typeof att?.attachmentId === 'string' && att.attachmentId.length > 0) {
    parts.push(`attachmentId=${att.attachmentId}`);
  }
  const mediaType =
    typeof att?.mediaType === 'string' && att.mediaType.length > 0
      ? att.mediaType
      : typeof block?.mediaType === 'string' && block.mediaType.length > 0
        ? block.mediaType
        : typeof block?.mimeType === 'string' && block.mimeType.length > 0
          ? block.mimeType
          : null;
  if (mediaType) parts.push(`mediaType=${mediaType}`);
  const w = typeof att?.width === 'number' && Number.isFinite(att.width) ? att.width : null;
  const h = typeof att?.height === 'number' && Number.isFinite(att.height) ? att.height : null;
  if (w !== null && h !== null) parts.push(`dimensions=${w}x${h}`);
  if (typeof att?.bytes === 'number' && Number.isFinite(att.bytes)) parts.push(`bytes=${att.bytes}`);
  if (Number.isSafeInteger(seq)) parts.push(`seq=${seq}`);
  const detail = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  return `[Image omitted for summary${detail}]`;
}

/**
 * Return a shallow-cloned copy of `messages` where un-offloaded `image` blocks
 * are replaced with compact text metadata placeholders. Never mutates inputs.
 *
 * @param {readonly any[]} messages
 * @returns {any[]}
 */
export function stripImagesFromMessages(messages) {
  if (!Array.isArray(messages)) return [];
  let anyMessageChanged = false;
  const mapped = messages.map((message) => {
    if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return message;
    let changed = false;
    const nextContent = message.content.map((block) => {
      if (block && typeof block === 'object' && block.type === 'image' && block.offloaded !== true) {
        changed = true;
        return { type: 'text', text: formatStrippedImagePlaceholder(block) };
      }
      return block;
    });
    if (!changed) return message;
    anyMessageChanged = true;
    return { ...message, content: nextContent };
  });
  return anyMessageChanged ? mapped : [...messages];
}

/**
 * Exact DSH `@deepseek-ai/dsh-token-meter` fixed-density heuristic estimator.
 * Must match host `estimateMessage` bit-for-bit so `compaction/summary` and
 * `compaction/prune` `shadowedTokenCount` produce zero projection drift.
 *
 * @param {any} message
 * @returns {number}
 */
export function estimateHostHeuristicMessage(message) {
  if (!message || typeof message !== 'object') return 0;
  if (Array.isArray(message.blocks) && message.kind) return estimateUniversalMessageTokens(message);
  return estimateMessageContentTokens(message.role, message.content);
}

/**
 * Sum host `tokenMeter.estimateMessage` (when available) or `estimateHostHeuristicMessage`
 * across the surface events named by `seqs`, preserving `0` for empty system messages.
 *
 * @param {any} session
 * @param {readonly number[]} seqs
 * @param {any} [tokenMeter]
 * @returns {number}
 */
export function estimateHostHeuristicSpan(session, seqs, tokenMeter = null) {
  if (Array.isArray(session?.visible)) return measureUniversalSnapshot(session, seqs).totalTokens;
  if (!session || !Array.isArray(seqs) || seqs.length === 0) return 0;
  const hostEstimate = typeof tokenMeter?.estimateMessage === 'function' ? tokenMeter.estimateMessage.bind(tokenMeter) : null;
  let total = 0;
  for (const seq of seqs) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (!event) continue;
    const message =
      typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event.data?.message ?? event.data);
    if (!message) continue;
    if (hostEstimate) {
      try {
        const value = hostEstimate(message);
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          total += value;
          continue;
        }
      } catch {
        /* fall back to host heuristic */
      }
    }
    total += estimateHostHeuristicMessage(message);
  }
  return total;
}

/**
 * Estimate token cost for a single message using `tokenMeter.estimateMessage` when available
 * and falling back offline to `estimateHostHeuristicMessage` so image/tool-call blocks
 * are accounted for accurately instead of collapsing to 0 tokens.
 *
 * @param {any} message
 * @param {any} [tokenMeter]
 * @returns {number}
 */
export function estimateMessageTokens(message, tokenMeter = null) {
  if (Array.isArray(message?.blocks) && message.kind) return estimateUniversalMessageTokens(message);
  if (!message || typeof message !== 'object') return 0;
  if (tokenMeter && typeof tokenMeter.estimateMessage === 'function') {
    try {
      const value = tokenMeter.estimateMessage(message);
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    } catch {
      /* fall back to host heuristic */
    }
  }
  return estimateHostHeuristicMessage(message);
}

/**
 * Estimate token cost for content blocks using `tokenMeter.estimateMessage` or the
 * offline `estimateHostHeuristicMessage` fallback. Returns 0 for empty arrays/missing content.
 *
 * @param {any} blocks
 * @param {string} [role='user']
 * @param {any} [tokenMeter]
 * @returns {number}
 */
export function estimateContentTokens(blocks, role = 'user', tokenMeter = null) {
  if (blocks === undefined || blocks === null) return 0;
  if (Array.isArray(blocks) && blocks.length === 0) return 0;
  if (typeof blocks === 'string' && blocks.length === 0) return 0;
  return estimateMessageTokens({ id: 'estimate', role, content: blocks }, tokenMeter);
}

/**
 * True when DSH's `Session.requestHeader()` / `Session.toolHistory()` fails because the
 * underlying `ArraySessionData` has no bound `SessionDataService` or lacks state registration
 * (common on detached or minimal test/cold sessions in `@deepseek-ai/dsh-session-store@0.3+`).
 */
export function isDetachedSessionStateError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.code === 'SESSION_STATE_UNREGISTERED') return true;
  if ((error instanceof TypeError || error.name === 'TypeError') && /\bgetState\b/.test(error.message ?? '')) {
    return true;
  }
  return false;
}

/**
 * Safely read `session.requestHeader()`, falling back to reverse-scanning committed
 * `request/header` events when `SessionDataService` state is unregistered/detached.
 */
export function safeSessionRequestHeader(session, { allowLogFallback = true } = {}) {
  if (!session || typeof session.requestHeader !== 'function') return undefined;
  try {
    return session.requestHeader();
  } catch (error) {
    if (!isDetachedSessionStateError(error)) throw error;
    if (!allowLogFallback) return undefined;
    const endSeq = typeof session.seq === 'number' && Number.isFinite(session.seq) ? session.seq : 0;
    const minSeq =
      typeof session.baseSeq === 'number' && Number.isFinite(session.baseSeq)
        ? Math.max(0, session.baseSeq)
        : 0;
    if (typeof session.eventAt === 'function' && endSeq >= minSeq) {
      for (let seq = endSeq; seq >= minSeq; seq -= 1) {
        const event = session.eventAt(seq);
        if (event?.type === 'request/header' && event.data?.header !== undefined) {
          return event.data.header;
        }
      }
    }
    return undefined;
  }
}

/**
 * Safely read `session.toolHistory()`, returning `undefined` instead of throwing when
 * `SessionDataService` state is unregistered/detached.
 */
export function safeSessionToolHistory(session) {
  if (!session || typeof session.toolHistory !== 'function') return undefined;
  try {
    return session.toolHistory();
  } catch (error) {
    if (!isDetachedSessionStateError(error)) throw error;
    return undefined;
  }
}
