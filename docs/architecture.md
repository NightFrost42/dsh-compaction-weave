# 工作原理

[简体中文](architecture.md) · [English](en/architecture.md)

面向使用者的完整讲解、数值例子、静态示意图和保证边界见 [压缩原理详解](principles.md)。本页用于代码导航。

## 从历史到下一步

Weave 在 DSH 的会话维护阶段整理上下文。一次压缩按以下顺序执行：

1. 读取当前消息表，测量输入规模（`engine/routing-budget.js` 结合实测返回用量做非对称双向 BPE 漂移校准，仅对未被实测用量覆盖的节点调价，硬预算不计入下调量，并对包含式 `cacheReadTokens` 去重防双算）；在开启归档、历史检索工具可用且开启 `observationMaskingEnabled` 时，由滞回 Stage-1（`observation-mask.js` / `microcompact.js`）优先把近期热尾之外超过 4000 字的非报错工具输出存入归档并折叠为首尾预览（在存在前序可压历史且未达非倒挂 `hardWallTokens` 时保护当前未闭合轮次最新未读 `history_search`/`history_read` 结果，必要时由 `engine/auto-pressure.js` `tryOpenTurnToolRescue` 执行“清旧保新”掩码救生），若重新实测空间已降到触发线和目标内则直接结束、免调摘要模型，并附带 `history_read` 回查指针。
2. 仍超水位时由规划期统一决策选出工具调用配对完整且边界合法的历史区间（`engine.js` / `command-compact.js` 对手动 `/compact` 应用统一尾部保留规则及 `--all` 一键全量折叠，并支持 `summary.js` / `summary-budget.js` / `region.js` / `engine/span-commit.js` 落地 ADR-039 零正文思考自愈与 ADR-040 条件性 `flattenToolInputForIsolation` 工具隔离及局部检查点预算）；默认 `sessionMemoryMode: 'jit'`（90% 高水位 + 步末预热）可直接复用兼容预热，否则在保留热尾与压缩目标的前提下，当摘要路由与主对话一致且预算允许时启用 `preservePrefixCache` 原样前缀复用（并在独立紧凑摘要中投影省略无签名 `reasoning` 块）。
3. 从原始消息提取有效要求、近期原话锚点、XML 通道隔离元数据（`source-provenance.js` / `instruction-source.js` / `reference-input.js`：`user` 与 `<untrusted_reference>` / `<channel-provenance>`）和最新工作报告，建立来源引用。
4. 通过 `singleTarget: true`（`CAP03`）向单一主摘要目标请求 v2 四节候选；大段历史可受控分块（`thresholdTokens > 160000` 时应用 48 条用户消息波次封顶），适用容量问题可进入后台分页接续。
5. 由 `checkpoint-compile.js` 统一编译完整检查点并校验结构、要求、进度与双重严格缩小（支持 `cacheDynamicFallback` 正确解包 `SUMMARY_ALL_FAILED`），失败时按需局部重建或触发受控瞬时 Pin 兜底；合格后归档选区原文与附件（`history.js` 同步记录表面序 `firstSurfaceSeq`/`lastSurfaceSeq`），并附上 `History archive: <compactionId>` 指针与涉及文件列表。
6. 核验事务条件，单趟拷贝兼哈希备份并持久化替换，写入成功决定后发布检查点；后续对话从更新后的上下文继续。`v0.8.1` Wave 2D 同步对事务恢复（`engine/recovery.js`）、并发备份锁（`session-backup.js`）、磁盘活性校验（`disk-liveness.js`）、工作区重注入边界（`file-reinject.js`）、线性脱敏与 ReDoS/Unicode 边界（`redact.js`）、审计子句正则边界（`audit/clauses.js`）及策略恢复（`memory-policy.js`）完成安全与故障恢复加固；设置页（`client.js` / `summary-config.js`）支持热编辑 `windowFallback` 与 `windowProviderMap`。

常规多块流程逐块提交，后块失败时前块可能已经完成。分页接续保存已接受页面用于恢复，完整候选通过后才替换主历史。

**窗口与预留。** `window.js` 对精确映射可返回 `config`，通配封顶时可返回 `adapter`，重开会话时可返回 `locked`。`engine/routing-budget.js` 的 `resolveSpec` 核对当前映射值仍等于安全窗口，并验证物理容量，随后给预算预检和完整压缩应用同一套[预留公式](principles.md)，不改发给模型的请求。

## 缓存策略

`cache-policy.js` 优先选择最后一个检查点之后的历史区间。已有检查点和保留前缀维持原有内容，只在后面追加新摘要。

选择区间时同时考虑近期对话、摘要输出预算、原话预算、最新工作报告和最小释放空间。以下情况会切换到合并路径：

- 闲置恢复压缩主动关闭增量前缀保留；
- 已达到 `cacheMaxCheckpoints`；
- 新要求修订了旧检查点携带的要求；
- 增量区间无法释放所需空间。

这样把前缀复用与上下文容量放在同一个决策里。服务端实际缓存量从模型返回的 usage 读取，测试记录单独展示压缩后的恢复过程。

## 要求与来源

`memory-policy.js` 在 `0.8.0` 采用 $O(1)$ 倒排索引追踪要求的生效、修订与取消，并从 `source-refs.js` 导入真实 `sourcePartCoordinates` 保证多代压缩坐标严格对齐。近期原话锚点（v2 第 4 节）默认收紧至 `4` 条 / `960` tokens（`6144 B` / `2304 B`），仍有效的早期要求独立保留。

`lib/audit/` 采用 6 层无环子模块组织（`normalize.js` → `numeric.js` → `clauses.js` → `polarity.js` / `provenance.js` → `compaction.js`，由 `audit.js` 聚合重导出），在 `0.8.0` **物理切除自由散文正则闭包并移除 `audit-verifier.js` LLM 二审**后，聚焦确定性机器级红线（开关、`--flag`、精确标量/同族单位、硬极性、`provenance` 来源溯源与 `auditCoverageScope` 范围覆盖）；从 `0.9.0` 起审核只提醒，不拦下提交：`audit-fallback.js` 负责挑选经过核验的用户原话，附在检查点最前面（`<pinned-source-rules>`）。

> **有界确定性防线契约**：`lib/redact.js` 的凭据/私钥脱敏、`lib/file-reinject.js` 的工作区敏感路径黑名单以及 `lib/audit/*` 的机器级红线审计与溯源校验均为**有界确定性防线**——重点覆盖常见密钥格式、DSH 原生边界及精确参数/极性/溯源约束，有意不追逐脆弱的开放域散文正则启发式。

原始事件号、文本片段和哈希共同标识来源。历史检查点中的生成文字不会成为新的原始要求；下一代压缩仍从经过核验的原始事件恢复依据。

独立的“继续”等低信息原话可以移出检查点。取消上一条时仍按原始用户消息顺序定位，避免因为裁剪改变指代对象。

## 进度与工作报告

`work-report.js` 保存最新工作报告的来源。短报告可随检查点携带原话，长报告保存来源标识，供后续摘要与回查使用。

`progress-facts.js` 基于显式 `key: value` 结构化进度声明与 SHA-256 来源校验跟踪计数、状态、产物路径和 `nextAction`，避免领域词表对普通自然语言的误判。

## 分页接续与重试

完整摘要请求包含源消息、规则、近期原话索引、`<channel-provenance>` 通道隔离声明和工作报告。`summary-budget.js` 按完整请求规划容量，`continuation.js` 在需要时分页生成工作笔记。

每个已接受页面保存来源身份、进度与 `ledgerVersion: 2` 逐页 `callCount` 账本（并发 `summaryConcurrency >= 2` 时启用 Map-Reduce 并行分页、`completedMapPages` 乱序缓冲与多组 Reduce 游标/组哈希持久校验）。重试或恢复时复用匹配的已完成页面，未完成页面继续请求；若断点等待期间策略变更，自动前置续传会以 `CONTINUATION_PENDING_POLICY_CHANGED` 暂停等待显式确认。调用额度、实际发送与未知用量分别记录。

`summary-retry.js` 对超时、断流、空摘要、结构不合格和检查失败进行有限重试（`writeSpan()` 遇到超时与中止异常透传而非误归因成 `ARCHIVE_FAILED`）。常规、预算规划和接续请求均坚持 `singleTarget: true`（`CAP03`，且多目标诊断仅限主目标 `idx === 0` 写入，防止备选目标污染主容量诊断）。`window.js` 统一导出 `lookupProviderWindow`，按 `provider/model` > 适配器声明 > `provider/*` > `windowFallback` 四级锁窗（并对适配器与映射保守取小 `Math.min`），在缺失窗口 metadata 时标记一等状态 `missing-window`。`cache-health.js` 校准缓存命中观测。

## 归档、HMR 单文件打包与提交

归档以消息区间组织，写入前先对凭据脱敏并执行 `32 MiB` 未压缩字节预检，保存原始事件、消息块和工具关系（并在索引记录 `firstSurfaceSeq`/`lastSurfaceSeq`），默认通过 Node.js 24 原生 `zstd` 无损压缩存储。`history-search.js` 与 `history.js` 提供纯 JS BM25F 多字段检索（CJK 双字 + 英文词干 + 子模去冗余 Top-K + 2-hop 关联 + 按 span 失效的有界 LRU 缓存；超过 `maxSearchCacheSessionBytes` 默认 `16 MiB` 时切换为带全局统计的候选流式归约，且 `order: 'chronological'` 采用精确命中分层聚焦与噪声淘汰并透出 `totalMatches`），`tools.js` 支持 `history_search(queries[])` 最多 `4` 条并行批查、连续回查连击刹车与批量 `history_read({ seqs })`。

事务适配器对经审查的 DSH `0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3` 与 `0.2.3-alpha.2` 宿主方法做指纹核验，按“单趟拷贝兼哈希备份、持久化替换、持久化成功决定、发布”的顺序提交。默认 `strictHostFingerprints: false` 时，确认无未恢复原子日志后平顺降级至公开 `Session.append(replace)` + `sessions.flush()` 安全提交。`state.js` 与 `session-memory-store.js` 的跨工作线程锁绑定 `threadId`、`(dev, ino)` 与原子 `.reclaim` 门禁，`session-backup.js` 执行排他锁。

## 插件入口与单文件自包含产物

`cordis.patch.yml` 注册配置入口，并让五种 preset 在入口就绪后加载。入口通过 `hasReplaceableEngine` 检查仅在预设内存在 `@deepseek-ai/dsh-compaction-basic` 时才替换压缩引擎与 `/compact` 命令（自带压缩引擎的第三方预设在双模式下均自动退让），并在按会话查询生效引擎时优先校验 `ctx.agentPresets.presetForSession(session)`。

`scripts/build-bundles.mjs` 用 esbuild 构建三个单文件入口。DSH 插件管理器通过 `package.json` 的 `main` 和 `exports["./engine"]` 加载两个自包含 ESM 入口 `lib/bundle-index.mjs` 和 `lib/bundle-engine.mjs`。两者通过 `globalThis[Symbol.for('dsh-compaction-weave.sharedState.v1')]` 在热更新前后共享活跃事务、锁与会话忙态。

浏览器入口由 `lib/client/*.js` 中的 `entry.js` 组装，打包为 `lib/client.js`。DSH 通过 `window.__ModuleLoader__` 加载，启动只请求 React，弹窗按需加载 React DOM。进度卡通过串联的 `setTimeout` 自适应轮询。`scripts/check.mjs` 检查三个产物的入口、版本、源码 SHA-256、相对导入和逐字节新鲜度，并检查浏览器产物无顶层 ESM 语句。计算源码哈希时排除全部生成物。

设置页与对话 Dock 都会在 `engineActive` 为 `false` 时提示引擎接管冲突。设置页把模型、三档预设和压缩滑块放在顶层，窗口与容量、预热与闲置、摘要与保留、归档与媒体四组默认折叠。`settings-state.js` 复用 `window.js` 的预算校验，旧锁的信任结论由 `index-status.js` 在隐藏路由前计算。选择均衡预设会清除最小缩减比例覆盖，随后拖动滑块可重新指定比例。大窗软限和非真人闲置唤醒分别热保存，后者默认关闭，只允许 0-LLM 轻压缩，不授予消息任何权限。

`index.js` 通过 `webserver/index-inject` 注入进程级 `x-weave-rpc-token`（`timingSafeEqual`、`hostPeer`、非 `owner` 角色 `403` 拦截与同源校验）。`summary-config.js` 负责读取、校验和保存设置。`command-compact.js` 接入手动命令并兼容无前缀 `rawInput`。

> **第三方记账/审计插件契约（`surfaceOp: replace` vs 原始 JSONL）**：Weave 每次压缩都通过 DSH `surfaceOp: replace` 整表替换可见消息视图（`surface`），而磁盘原始 JSONL 会话日志仍保持只追加（append-only）。因此，统计当前上下文或按轮计费的第三方插件必须订阅 `surface` 变更事件（或读取当前 `surface` 快照），切勿假设历史 JSONL 行与可见窗口 1:1 增量累加，否则会在压缩后出现重复记账或行号错位。

## DSH 五类宿主端口边界

[端口契约测试](../test/v090-m5-port-contracts.mjs) 用本地替身和临时存储验证以下边界。指定宿主时还会用对应版本的 `foldSurface` 重放事件。替换宿主实现时，消费点依赖下表中的行为，源码目录保持原样。

| 端口 | Weave 消费点 | 替换实现须保留的行为 |
| --- | --- | --- |
| 模型调用 | `summary-budget.js`、`summary.js`、`meter.js` | `ctx.llm.resolveModelInfo` 与 `stream` 遵守单路由、取消与调用预算。保留截断、纯思考和图片卸载错误，区分缓存读是否计入输入。 |
| 会话表面 | `region.js`、`engine/shared.js`、`lib/dsh-snapshot.js` | 通过 `eventAt` 和 `deriveEventMessage` 读取，按 `surface.nodes` 的位置选区。只追加事件，保护系统头、工具配对和结果来源，检查 `replaceGeneration`。 |
| 归档 | `history.js`、`history-search.js`、`tools.js` | `CompactionArchive` 写前脱敏并检查 32 MiB 上限。按会话、授权跨度和所有者检索，传递取消，损坏索引必须报告不完整。 |
| 持久化 | `state.js`、`session-memory-store.js`、`summary-config.js`、`journal.js`、`session-backup.js`、`transaction.js` | 保留原子替换、锁归属、恢复日志和首份备份。SQLite 走原生提交，跳过 JSONL 私有适配器。 |
| 遥测与诊断 | `stage-trace.js`、`failure-diagnostics.js`、`progress-tracker.js`、`cache-health.js`、`index-status.js` | 诊断只收集脱敏元数据，限制记录和缓存容量。状态读取不改会话，公开响应仅含投影，原始路由锁窗只供内部校验。 |

## 代码导航

`496` 个发布源文件中，`lib/**/*.js` 共 `136` 个文件，包含 `135` 个 ESM 源模块和生成的 `lib/client.js`。`scripts/check.mjs` 将全部源模块（含 `lib/client/` 的 `10` 个模块）纳入 **0 环 DAG** 校验。三个运行入口为 `bundle-index.mjs`、`bundle-engine.mjs` 和 `client.js`。

`scripts/core-candidates.json` 的 `62` 个模块包含 `lib/core/` 下全部 `14` 个模块及 `lib/file-reinject.js`。核心读取有序可见消息和可选历史接口，`workspaceRoots.initial` 标识初始工作目录。DSH 适配器按需解析仅存在于日志中的 PTC 子调用和中断批次。`historicalLog: false` 时快照不提供历史接口。实时历史读取跨越版本时抛出 `SNAPSHOT_VERSION_MISMATCH`。

| 目录或模块 | 职责 |
| --- | --- |
| `lib/index.js`、`engine-entry.js`、`hooks.js`、`bundle-*.mjs` | 组装服务、注册加载屏障并提供双单文件入口 |
| `lib/index-config-patch.js` | 识别配置树，在预设边界内改写引擎和命令 |
| `lib/index-http-rpc.js` | 校验宿主准入、同源和启动令牌，限制请求体并写脱敏回执 |
| `lib/index-runtime.js` | 管理引擎归属、跨引擎钩子、恢复目录和卸载清场 |
| `lib/index-status.js` | 只读投影状态，隔离公开字段与原始路由锁窗 |
| `lib/index-rpc.js` | 分派会话操作，保存设置前校验受影响路由的预算 |
| `lib/engine.js`、`lib/engine/*.js`（12 模块）、`checkpoint-compile.js`、`idle-compaction.js` | 规划期统一决策、v2/v1 统一检查点编译、Stage-2 边界对齐、断点续传、并发折叠与事务提交 |
| `lib/observation-mask.js`、`tool-preview.js` | 滞回 Stage-1 工具输出归档折叠、Tier-Test/Tier-Build 与 Tier-4 散文/骨架预览 |
| `lib/core/types.js`、`lib/core/plan.js`、`lib/core/selection.js` | 通用消息与快照、方案能力和版本校验、按工具配对与轮次边界选区。由 `tsconfig.core.json` 检查 JSDoc 类型。 |
| `lib/core/meter.js`、`lib/core/idle.js`、`lib/core/provenance.js` | 估算投影消息的 token 和可见图片大小，按轮次状态和投递时间判断空闲间隔，依据消息来源区分通道。未知身份不能授权。 |
| `lib/core/history-source.js`、`lib/core/reference-input.js`、`lib/core/memory-policy.js`、`lib/core/continuation-wave.js` | 校验替换来源，准备引用输入，选择记忆并规划有预算上限的续压批次。 |
| `lib/core/disk-liveness.js`、`lib/file-reinject.js` | 按调用时点解析工作目录，核验真实路径边界，检查磁盘状态并限量读取脱敏片段。`lib/disk-liveness.js` 提供文件系统操作并适配旧会话。 |
| `lib/core/persisted-output.js`、`lib/core/microcompact.js` | 规划尾部大输出预览、观察结果折叠、重复读取与状态快照去重，保护未消费的并行结果并估算 Stage 1 收益。 |
| `lib/core/context-collapse.js` | 选择工具配对完整的前缀，保留最近的真实用户轮次，判断是否仍需完整空闲摘要。 |
| `lib/dsh-snapshot.js` | 将宿主事件转换成 `UniversalMessage` 和 `UniversalSnapshot`，将目录、调用、时间与轮次的按需读取绑定到同一版本。 |
| `lib/cache-health.js`、`cache-policy.js`、`window.js`、`region.js`、`date-grounding.js` | 缓存健康校准、前缀复用、四级窗口锁定（含 `provider/*` 与 `missing-window`）、工具配对与日期锚定 |
| `lib/source-provenance.js`、`instruction-source.js`、`reference-input.js` | 宿主通道分类、`<untrusted_reference>` / `<channel-provenance>` XML 隔离 |
| `lib/memory-policy.js`、`source-refs.js`、`lib/audit.js`、`lib/audit/*.js`（6 层模块） | $O(1)$ 要求生命周期、源坐标映射、A1 确定性机器级红线审计与来源校验 |
| `lib/redact.js`、`lib/file-reinject.js` | 统一凭据/线性 PEM 私钥脱敏与压缩后安全文件重注入 |
| `lib/progress-facts.js`、`work-report.js` | 结构化 `key: value` 进度与报告来源 |
| `lib/summary-*.js`、`stage-trace.js` | 流式请求、派发计量、重试与阶段追踪 |
| `session-memory.js`、`session-memory-store.js` | 预热准入、前后台共用窗口预算、选区规划与刷新执行。存储层负责文件锁、原子写入与周期计数。 |
| `continuation.js`、`continuation-core.js` | 公开入口、扩窗后安全退出续传的条件、共用约束和工作笔记渲染 |
| `continuation-wave.js`、`continuation-runner.js` | 选择工具配平的前缀并规划分页预算，按顺序或并行 map/reduce 执行并持久化回执。额度耗尽后等待手动恢复。 |
| `runtime-context.js` | 严格匹配快照。第一阶段只在已有改写点之后顺带归档重复项，第二阶段只在不保留前缀的请求中投影重复引用。 |
| `lib/history.js`、`history-search.js`、`attachments.js`、`tools.js` | `zstd` 归档、`writeSpan` 中止透传、BM25F `queries[]` 批查与物理 `[L#]` 切片 `history_*` 工具 |
| `lib/persisted-output.js`、`lib/microcompact.js`、`lib/context-collapse.js`、`lib/snip.js` | 适配规划输入，提供 Snip 紧急裁剪。`commitPersistedOutput` 与 `commitMicrocompact` 仍通过 `lib/observation-mask.js` 的 `commitObservationMask` 写入。 |
| `lib/transaction*.js`、`journal.js`、`state.js`、`session-backup.js`、`bili-conflict.js` | 事务提交、并发锁、会话完整备份与 `billion-context` 兼容迁移 |
| `lib/failure-diagnostics.js`、`audit-reject.js`、`audit-fallback.js`、`reconstruct.js` | 脱敏诊断、`missing-window` / `sourceKind` 透出、受控瞬时 Pin 兜底与确定性行重建 |
| `lib/settings-schema.js`、`summary-config.js`、`locale.js`、`lib/client/*.js`（含 `model-policies-editor.js`）→ `lib/client.js` | 设置元数据、热配置存储、双语文本、模型策略编辑区与对话进度卡 |
| `test/` | 离线回归（150 套）与 DSH 宿主集成测试（12 套；旧散文正则测试已归档至 `test/archived-regex/`） |
