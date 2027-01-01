# 更新记录

## [0.9.2] - 2027-01-02

### 升级前请看

- **封顶窗口的输出预留改为连续比例缩放**：`windowProviderMap` 或大窗口软上限生效时，预留缩放从旧版 `O₀ > W/2 → 25%` 阶跃改为平滑比例公式 `O = min(O₀, floor(O₀ × W / A), W - 1)`，部分封顶或软上限配置的自动压缩触发点会略有移动。请求本身的 `maxTokens` 与摘要输出上限不变。
- **停用对摘要正文的自然语言语义正则审核**：不再因表述差异误拒、重试或附加置顶块（减少无效摘要调用与误报）。结构完整性、第 4 节近期原话逐字一致、来源通道隔离与体积/预算检查继续生效；旧版 `audit*` 配置项仍可安全读取。
- **摘要提示词改为纯 3 节 Markdown 标题**：移除旧的 `<weave_s1..3>` 分段标签，改为标准 3 节 `## ` 标题并按出现顺序编译为规范 4 节 v2 检查点（第 4 节仍由引擎确定性填入近期原话锚点）；历史检查点与归档保持兼容。

### 新增

- **设置页底部新增默认折叠的「高级配置覆盖（JSON）」抽屉**：支持通过原生 JSON 热保存 58 个底层白名单配置键（持久化到 `summary-config.json` 的 `advancedOverrides`，不改写 `cordis.patch.yml`），与上方独立表单控件严格互斥；留空或填 `{}` 即可恢复继承值。
- **新增 4 个缓存与一级掩码取舍配置键**：`stage1MaxCacheRewriteRatio`、`stage1MinSuffixRewriteTokens`、`stage1MinReductionRatio` 与 `cacheMinPreservedPrefixTokens`，均支持全局与 `modelPolicies` 级联覆盖。
- **新增 `modelPolicies.*.stripsPriorTurnReasoning` 可选布尔开关**：供经由自建反代、企业网关或第三方聚合调用 DeepSeek 思考模型的用户显式声明历史思考链是否剥离（未设置时沿用保守的官方端点自动识别，避免误伤保留思考链的端点）。
- **平台无关核心提取奠基**：新增 `lib/core/` 通用契约（`UniversalMessage`、`UniversalSnapshot`、`CompactionPlan`、`HostCapabilities`）、零运行时依赖的 `tsconfig.core.json` 静态类型检查、`lib/dsh-snapshot.js` 翻译层与双档位内存 `FakeHost`，将 19+ 个只读、选区、计量与规划模块（含 `file-reinject.js`）解耦至核心白名单（`scripts/core-candidates.json` 共 55 个模块）。

### 改进

- **中大窗口 Stage 1 缓存 ROI 保护与 Stage 2 破头/弱前缀深清成对上线**：Stage 1 缓存 ROI 保护扩展至 `thresholdTokens >= 64,000`（默认最低失效后缀下限 `min(32768, floor(threshold * 10%))`，默认最大重写/释放比 `2×`，保留逼近硬墙或无 Stage 2 候选时的急救放行，并移除旧 20% 豁免）；Stage 2 新增有效可保前缀门槛（计入 DeepSeek 开放轮次插检查点导致的思考链断缓存扣除）与窄窗（`<= 250K`）叠层收紧，确定破头/折叠时直接深清回 `retainTokens` + 单检查点余量而不在 `0.75×` 半途停手（低于触发线后的深清块为可中断软目标且禁进续压）。
- **路由级 BPE 漂移保守双向校准与压后缩放延续**：保持向上敏感、向下保守（需连续 2 个有效样本确认、安全下限 `0.65`），切换路由或触发窗口溢出时立即重置为 `1.0`；Stage 2 压后遮蔽旧锚点时延续合理缩放，且硬预算检查严格排除向下调整。
- **兼容 DSH `0.4.0-rc.2`、`0.4.1-alpha.1` 与 `0.4.1-alpha.2`**：适配 `0.4.1-alpha.2` 新增的 `session/before-append` 写前准入钩子（在写入磁盘与提交日志前执行准入校验，发布阶段不重复触发）与 Cordis `4.3.1-alpha.3` 的 `Fiber` 返回值语义；本地宿主回归扩展至 10 个版本，GitHub Actions CI 与发版兼容矩阵同步更新。
- **摘要请求容错与安全拒收零重发**：`verbatim` 模式遇到零输出不透明失败时，跳过同模式 `omit-effort` 直接执行至多 1 次 `compact` 隔离降级（覆盖 `span-commit` 与 `parallel-fold`，不拉黑路由）；零输出不透明 `PI_AI_ERROR` 支持至多 1 次 `omit-effort` 救援与有界退避重试（不永久拉黑思考档位）；遇到 `content_filter`、`invalid_prompt`、安全拒绝等结束态或错误（含嵌套字段、流中已吐出部分正文及并发池外层 429 包装）立即失败退出，严格 0 次重试、0 次降级、0 次重入队。

### 修复

- **自动续压分层保尾回退（[#99](https://github.com/NightFrost42/dsh-compaction-weave/issues/99)）**：`pressure` 触发下自动续压保前缀未命中时改为“保前缀 → 带 `retainTokens` 尾界全前缀 → 仅硬预算/溢出才放宽”，并收紧批失败尾界与补齐 `traceOutcome.reason` 可观测性。
- **修复续压中途断网后自动压缩永久停摆**：中断时若持久态存在合法且源未漂移的 `continuationPending`，无论普通断网、超时、额度耗尽或取消都会正确持久化可恢复的 `resumableCompaction`（复用原有 `jobId` 与失败计数），避免被误判为孤儿断点而永久静默跳过。
- **修复紧窗（`<= 40K`）续压预算、并发墙与 BPE 突增触发回归**：补齐有界续压 token 预算预检、并行墙约束与突增保护；预算内可安全延后的 `SUMMARY_STRUCTURE_INVALID` 不再直接拉闸失败，并兼容无歧义的旧 `<weave_s*>` 结构标签笔误。
- **严格 Schema 工具参数容错与回查失败防循环**：`history_read` 与 `history_search` 归一化空值、占位 `0`、空数组与常见默认值（保留单独 `{ seq: 0 }` 合法性），合理合并 `seq`+`seqs` / `query`+`queries` 并允许行范围/`pattern` 与 `charLimit` 共存；不可执行报错附可直接照抄的最简示例，同轮连续参数失败 3 次触发停重试提示且不写入去重缓存。
- **结构边界零宽字符清洗（[#100](https://github.com/NightFrost42/dsh-compaction-weave/issues/100)）**：仅在围栏外结构标记边界清除 `U+200B` 等零宽格式字符，不伤正文、复合 Emoji、代码块与原话校验和；纯零宽输出仍正确判为 `EMPTY_SUMMARY`。
- **请求体与 `zstd` 监听器对称清理（[#102](https://github.com/NightFrost42/dsh-compaction-weave/issues/102)）**：修复 HTTP `readBody` 与 `zstd` 解压路径的监听器清理对称性。
- **其他确定性小修**：挂起 `skip-once` 遇 `block` 熔断时准确返回 `BREAKER_BLOCK_POLICY`；关闭 `allowWindowMapAboveAdapter` 时清理残留 `mappedWindow` 元数据；补齐健康孤立断点的安全续传入口衔接；精简长路由失败首句；备份列表读异常时区分“无法确认”与“无备份”。

## [0.9.1] - 2026-12-27

### 修复

- **多轮压缩第二轮失败时不再误拦消息**：第一轮已经把上下文压到触发线以下后，第二轮遇到失败会警告放行，保留断点与已提交分片，不拉闸熔断器，也不会在下一条消息仍低于触发线时立刻自动重压（等再次涨过触发线或手动续传时再继续）。仅事务未提交完需恢复（`RECOVERY_REQUIRED`）、用户取消或超出硬预算时继续拦截；`/compact skip-once` 也同步放开普通待续传断点拦截。
- **`/compact` 拼错子命令不再静默开始压缩**：与内置子命令仅差 1 个编辑距离（缺/多/替 1 字母或相邻 2 字母写反），或已知子命令后带了多余文字时，改为提示用法并给出可直接复制的 `/compact -- <原文>`，不影响正常的聚焦压缩。
- **脱敏补齐 `TOKEN=`、`APP_SECRET=`、`GITHUB_TOKEN=` 等写法及 5 处边界**：普通字符串密钥会按规则遮住，变量引用与函数调用继续保持原样，不误改写代码。
- **删除带通配符的窗口映射后自动解除旧锁**：移除 `provider/*` 映射规则后，已打开的会话会自动更新窗口状态，不再需要手动执行 `/compact reset-window`。
- **兼容 DSH `0.4.0-rc.1`（`0.3.0-rc.5` 无需改动即可兼容）**：承接 `agent/request-finish` 超限重试（[#97](https://github.com/NightFrost42/dsh-compaction-weave/pull/97)），补充降额 `max-tokens` 截断重试、持久化 `flush` 通知、`0.4.0-rc.1` 指纹以及无工具注册表精简模式下的安全降级。
- **历史消息插入占位文本后不再锁死会话（[#98](https://github.com/NightFrost42/dsh-compaction-weave/issues/98)）**：当宿主、第三方插件或修复工具在历史消息中插入非空占位文本块（如缺失附件提示）时，改用已有分片校验和做受限精确重锚定，避免触发 `MEMORY_SOURCE_UNAVAILABLE / sha_mismatch` 锁死，同时不会把占位文本混入用户指令。
- **修复英文摘要指令与槽位校验导致的误拒和重试卡死**：英文指令补齐全部 6 个带反引号的开闭标签与闭合要求，并明确不要把槽位格式说明写进 `<weave_s1>`；槽位解析器新增严格行边界复核，正文句中提及 `<weave_s*>` 不再误杀合法摘要，坏格式重试提示会附带 `detectedSlots` 槽位诊断以便下一轮自愈。

### 改进

- **归档提示明确写清何时必须回查**：检查点与续压的归档提示写明三类回查时机——要引用原文、给出精确值，或要说明“之前没提过”时。
- **优化主摘要与续压指令条目**：补充失败做法、已排除方向及值得重新考虑的条件（限流、断网等瞬态错误不算方案走不通）、事实先后取代关系（降低多代滚动压缩后的旧值复活），以及下一步的具体完成判据；主指令维持 13 条不增条数。
- **大窗口下近期原话额度平滑放大并优先保留关键短句**：触发阈值 `<= 96,000` token 时保持原有默认（`4` 条 / `960` token）；大于 `96,000` 且未手动覆盖时，按 `min(3200, floor(T * 0.01))` 放大到最高 `10` 条 / `3,200` token（单条上限 `384 → 768`，字节上限同步 `×6`，放大部分受压缩区 25% / 检查点 45% 封顶）。选取时先锁定最近 2 条短消息，再按“短+含数字 > 短 > 中长+含数字 > 中长”贪心装入。
- **完善提示说明与发版流程**：轻量摘要模型推荐提示补充质量与返工权衡说明；GitHub Release 自动附带对应版本的 `CHANGELOG.md` 更新记录；CI 与发版兼容矩阵补入 DSH `0.4.0-rc.1` 与缺失的宿主依赖包。

## [0.9.0] - 2026-12-23

### 升级前请看

- **1M 等大窗口模型会更早开始整理。** 窗口大于 60 万 token 时，默认按 60 万计算触发点。以 1M 窗口为例，触发点从约 80 万 token 提前到约 48 万；主回答预留的输出很大时还会更早。想恢复原来的触发点，把 `largeWindowSoftCapTokens` 设为 `0`。已经用 `windowProviderMap` 指定窗口的模型不受影响。
- **大窗口模型每次会多腾出一些空间。** 窗口达到 51.2 万 token 时，每次自动压缩至少释放 25%，原来是 20%，避免刚压完很快又要再压。想保持 20%，把“最小压缩幅度”明确设为 `0.2`。
- **摘要审核改为只提醒。** 摘要漏了要求、数值对不上或授权没有依据时，不再因此拦下压缩或你的消息，而是把相关原话附在检查点前面。旧选项 `auditBlockOnLoss`、`auditProvenanceBlock` 和 `auditExhaustionPolicy` 仍可填写，但不再起作用；想完全跳过审核，把 `auditEnabled` 设为 `false`。

### 新增

- **备用摘要模型**：单独指定摘要模型后，可在配置文件里用 `summarizationFallbacks` 再设置最多 4 个。摘要模型返回 401、402、403、404 或额度用尽时，按顺序换下一个；限流（429）、服务端错误、断线和超时只会重试，不会切换。默认不启用，摘要模型跟随会话时也不生效。
- **临时跳过自动压缩**：执行 `/compact skip-once` 后重新发送消息，这条消息处理完之前不会触发自动压缩，中间多次调用工具也不受影响。有待续传断点或超出硬预算时仍会拦截。
- **重新识别窗口**：`/compact reset-window` 清除当前会话记住的窗口大小，下次请求重新探测。
- **更容易查状态**：新增 `/compact status` 和 `/compact help`，都不调用模型。`/weave-status` 会多显示工作窗口、触发点和挂起状态。
- **按模型单独设置**：设置页可以为指定模型设置触发比例、保留量和摘要模型等 8 项。
- **两个默认关闭的开关**：`allowWindowMapAboveAdapter` 用于适配器上报的窗口偏小、而你确知真实大小的情况；`idleNonHumanWakeupEnabled` 允许非真人消息在长时间闲置后触发不调用模型的轻压缩，这类消息不会因此获得任何指令权限。

### 改进

- **历史搜索先给最新的结果**：结果太多放不下时，优先保留最近的内容。需要从头看时，仍可按时间顺序查。
- **没看过的结果不会被提前收走**：同一批并行工具的结果，在模型读到之前不会被折叠或摘要，除非已经逼近硬预算。
- **工具输出预览更干净**：去掉颜色代码和进度条刷新，合并重复日志，搜索结果按文件归组。
- **大窗口更省缓存**：如果折叠旧内容省不了多少，却会让大段提示词缓存失效，就跳过折叠，直接做摘要。
- **长历史的摘要更详细**：一次整理超过 10 万 token 时，摘要目标从 2000 字放宽到 3200 字。
- **很长的用户原话也能留下来**：过长时保留开头和结尾，不再整条省略，全文仍在归档里。
- **日期按发消息的人所在时区计算**：跨时区使用时，“今天”“明天”不再算错一天。代码块和引用里的日期词不再标注。
- **归档里遮住更多类型的密钥**：新增 `JWT_SECRET`、`SESSION_SECRET`、`AUTH_TOKEN`、`accessToken` 和 `Cookie`。
- **完善对 DSH `0.3.0-rc.4` 的支持**：在新的 `run_code` 调用方式下，历史工具的参数说明能完整显示，压缩后也能重新读取最近用过的文件。
- **深色主题和皮肤下更容易看清**：提示和报错的文字改用主题的正文色，颜色只用在圆点、色条和底色上；“保存”按钮也跟随皮肤配色。
- **继续中断的任务只用一个命令**：`/compact resume` 同时处理未完成的压缩和迁移。

### 修复

- **摘要里的最新状态不再被换回旧值。** 你贴过 `status=500`，助手修好后摘要写 `status=200`，旧版可能把这句换回你当初的原话，后续模型就看不到已经修好。
- **归档不再改坏一部分普通代码。** `const password = form.password;`、`user.password = await hash(input, 10);` 这类变量赋值和函数调用按原样保存，写死的密钥仍会遮住。`self.password = password` 等写法目前仍会被遮住。
- **关闭 `auditEnabled` 现在真的会跳过全部审核。** 以前只跳过一部分。
- **英文用户能看懂提示了。** 没有设置语言时，出错提示和命令回执同时显示中英文；语言设为中文或英文时，只显示对应语言。
- **清理归档不再误删分叉会话要用的内容**：仍被分叉会话引用的父会话归档会保留；读不全会话列表时，不删除任何归档。
- **多次分叉后仍能找回早期会话的归档。**
- 修复 AI 助手速查里 `extraReferenceSourceKinds` 示例的缩进错误，照抄会解析失败。
- 更正 `v0.8.1` 跑分说明：DeepSeek 的耗时对比来自不同批次；补上小窗口比不压缩更慢、更贵的数据；审核拒绝次数改为完整统计。首页不再展示旧版成绩，数据移到[测试记录](docs/testing.md)。

### 已知问题

- **压缩分两轮时，第二轮失败会拦下当条消息。** 第一轮已经腾出空间，第二轮却遇到限流或断线，这条消息仍不会发出。点“仅这次跳过压缩”或等服务恢复后重新发送即可，已经压好的部分会保留。旧版也有这个问题，计划在后续小版本修复。
- **命令拼错会直接开始压缩。** 例如把 `/compact backups` 写成 `/compact backup`，会被当成压缩时的关注重点。不确定时先用 `/compact help`。
- **有些密钥写法还不会遮住**，例如 `TOKEN=`、`GITHUB_TOKEN=` 和 `APP_SECRET=` 后面的普通字符串。分享归档或诊断文件前请自己检查。
- **删除带通配符的窗口映射后，已打开的会话仍记着旧窗口**，需要执行 `/compact reset-window`。

## [0.8.26] - 2026-12-19

### 修复与改进

- **修正归档预算规划重复计入旧检查点历史（#86）**：修正 `lib/summary-budget.js` 中 `planSummaryRange` 的归档体积预估逻辑（`addArchiveNodeEstimate`），改为仅沿 `tool/result` 展开经过 `0 <= sSeq < curSeq`、目标类型及 `callId` 校验的 `sourceEventSeqs`（与 `historySourceSeqs` 规则一致），不再展开旧 `compact-checkpoint` 等非 `tool/result` 事件的溯源指针，避免早已归档的隐藏历史被重复计入新段预算而导致提前切段。
- **修复策略提示字节上限在首条超限时被突破并挤掉后续短禁令（#87）**：`lib/memory-policy.js` 新增 `capPolicyLines`，使首条与后续条目统一受 UTF-8 字节上限约束（绝不截断单条正文）；超限时从最新往早挑选完整条目、按时间正序输出，在保证已有真实条目优先存活的前提下按需将省略提示从完整文案降级为短提示或 `...`。
- **修复续写调用额度耗尽后仍进入退避睡眠才报错（#88）**：`lib/summary.js` 在 `summarizeWithChain` 进入 `waitForSummaryRetry` 退避睡眠前调用无副作用预检回调 `beforeRetryDelay`；`lib/continuation.js` 在顺序续写与串行 reduce 路径直接于额度耗尽时返回 `CONTINUATION_CALL_BUDGET`，并行 map 仅在 `inFlightMapCalls === 0 && poolControl.activeWorkers <= 1` 时触发预检，避免误杀并发在途与收尾提交任务。
- **修正流适配器调用前截止线与进度回调时序（#89）**：`lib/summary.js` 将首次 `emitProgress(true)` 调序至最终 `checkDeadline()` 之前、紧贴 `stepRequestStarted = true` 与调用 `ctx.llm.stream` 之前，确保同步进度回调中取消或越过截止线时直接终止而不触发流适配器调用，且 `requestStarted` 保持 `false` 以便续传预留安全回滚。

### 验证

- `npm test`：136 个离线测试集全部通过（`2,095` 项检查，`0` 失败）。
- 6 套本地 DSH 宿主回归全部通过：`0.2.2-rc.5`（`2,241` 项）、`0.2.3-alpha.4`（`2,241` 项）、`0.3.0-alpha.1`（`2,242` 项）、`0.3.0-rc.1`（`2,242` 项）、`0.3.0-rc.2`（`2,242` 项）、`0.3.0-rc.4`（`2,242` 项），均为 `0` 失败。

## [0.8.25] - 2026-12-19

### 修复与改进

- **跳过宿主存储中已缺失的历史文件附件，避免归档卡死与检查点失效（[#84](https://github.com/NightFrost42/dsh-compaction-weave/issues/84)）**：
  - `lib/attachments.js` 与 `lib/history.js` 修正 `readFileStream()` 异步生成器实际进入读取前的 `sourceReadComplete` 时序问题；当宿主文件已删除（如 `ENOENT` / `ATTACHMENT_NOT_FOUND`）时跳过该附件继续归档，不再因单个缺失附件卡死整轮压缩。
  - 在归档索引头记录受正文 `checksum(body)` 独立保护的 `missingFileAttachments` 元数据清单（无缺失文件时保持零字段开销并实现逐字节兼容），在检查点注入 `<missing-file-attachments>` 提醒；在 `session-memory` 复用、`fold-adopt` 迁移、`continuation` 续压、Snip 与 observation-mask（新增 `550 B / 600 B` 存根上限及裁剪后重注入计量 `reinjectFiles`/`reinjectBytes` 归零）全链路执行预算裁剪与失败清理回滚。
  - `lib/tools.js` 的 `resolveRecoveredMissingFileIds` 按 `ownerDir` 维度分桶隔离并做完整 SHA-256 恢复校验，解决跨父/子 fork 会话 `history_read({ seqs })` 批量回查同 `attachmentId` 时恢复状态或损坏状态串台的问题；在 `lib/engine.js`、`lib/manual-error.js`、`lib/failure-diagnostics.js` 与 `lib/command-compact.js` 贯通缺失附件计数回执，使普通 `/compact`、聚焦、`/compact --all`、`resume`、网络中断及维护信号取消部分提交后均能稳定展示缺失附件提示。
- **兼容 DSH `0.3.0-rc.3` / `0.3.0-rc.4` 的工具白名单与 `chat` 预设模式**：
  - 适配 DSH `preset-chat` 工具白名单（`allow: [web_search, web_fetch]`）与省略 `working-directory-context` 场景：`lib/engine-entry.js` 安全缓存 `_toolsService` 避免未注入 `tools` 服务时触发 Cordis 代理异常，`lib/engine.js` 通过 `historyToolsAvailableFor` 按会话/agent 精确判定 `run_code` 或 `history_list`/`history_search`/`history_read` 工具是否完整可用；`chat` 模式下在 `lib/foreign-fold.js` 与检查点构建中省略无效的历史回查工具提示。
  - `test/integration/native-rc2-compat.mjs` 新增 `DSH 0.3.0-rc.4` 隔离宿主集成验证，覆盖真实磁盘附件删除、工具白名单及跨 6 宿主无代理恢复路径检验。

### 验证

- `npm test`：136 个离线测试集全部通过（`2,089` 项检查，`0` 失败）。
- 6 套本地 DSH 宿主回归全部通过：`0.2.2-rc.5`（`2,235` 项）、`0.2.3-alpha.4`（`2,235` 项）、`0.3.0-alpha.1`（`2,236` 项）、`0.3.0-rc.1`（`2,236` 项）、`0.3.0-rc.2`（`2,236` 项）、`0.3.0-rc.4`（`2,236` 项），均为 `0` 失败。

## [0.8.24] - 2026-12-18

### 修复与改进

- **修复独立摘要模型推理档位 `none`/`off`/`disabled` 匹配与省略反升档问题（[#79](https://github.com/NightFrost42/dsh-compaction-weave/issues/79)）**：
  - 按目标模型 `resolveModelInfo` 声明的 `efforts` 自动匹配真实关闭档位（`none` / `off` / `disabled` 择一并保留适配器原大小写）；当模型无关闭档且 `defaultEffort` 本身已是最低合法档时显式下发该最低档而非误报预检失败，存在更低合法档时绝不因省略 `reasoningEffort` 回落并升入更高的 `defaultEffort`（仅无思考能力元数据或省略不会升档时省略参数）；`LOW_OR_LOWER_EFFORTS` 同步纳入 `off` 与 `disabled`，主会话关闭思考时在 `auto` / `low` 同路由与跨路由均保持关闭。
  - `resolveCandidateEfforts` 将“按模型能力选档”与“按拒绝缓存过滤 + 防升档拦截”分离为两阶段，修复路由提示缓存（`routeReasoningHint.preferEffortNone`）受拒绝缓存影响删除字段绕过防升档、以及拒绝缓存复用把合法 `low` 抬升到 `medium` 的问题；所有安全非升档候选均被拒时直接抛出 `UNSUPPORTED_REASONING_EFFORT`（不再静默省略升档）。
  - 统一保留阶段一自愈（截断、`emptyStarved`、大思考耗尽）后遇网络瞬断重试时的 `reasoningEffortOverride` 与 `maxTokensOverride`；普通 `EMPTY_SUMMARY` 连续重试改为记录并透传上次实际触发空摘要的 `emptySummaryLastEffort`，跳过已拒档位继续向下降级（非 `EMPTY_SUMMARY` 网络瞬断保持该字段不变）。
- **诊断白名单与配置文档同步**：`lib/failure-diagnostics.js` 将 `'off'` / `'disabled'` 纳入 `SAFE_REASONING_EFFORTS`，增记纯元数据字段 `effortPolicy`、`appliedEffort`（区分 `'omitted'` 与非白名单 `'custom'`）与 `effortReason`，且同尝试后续步骤省略参数时同步清除过期 `row.effort`；修正中英文 [`configuration.md`](docs/configuration.md) 对 `auto` / `low` / `none` 的行为说明。

### 验证

- `npm test`：136 个离线测试集全部通过（`2,087` 项检查，`0` 失败）。
- 5 套本地 DSH 宿主回归全部通过：`0.2.2-rc.5`（`2,231` 项）、`0.2.3-alpha.4`（`2,231` 项）、`0.3.0-alpha.1`（`2,232` 项）、`0.3.0-rc.1`（`2,232` 项）、`0.3.0-rc.2`（`2,232` 项），均为 `0` 失败。

## [0.8.23] - 2026-12-18

### 修复与改进

- **已卸载且宿主已删除的旧图片不再卡死归档与压缩**：当历史截图已在 `image/offload`（含单节点 `tool/result` 替换链中的后续投影节点）中确认卸载、且宿主缓存已清理对应原图时，归档与 `readSpan` 不再触发 `ARCHIVE_FAILED`，而是改由绑定归档正文 SHA-256 校验和的 `offloadedMissingAttachments` 防篡改清单安全放行（同时支持本地 `.blob` 并发复查与内容寻址恢复，并保持 `foreignFallback` 严格校验与 V2 隔离；无缺失普通归档段自动移除 `offloadedImageIndexes`，实现逐字节兼容）。
- **工具输出阶段一替换路径统一保留 `offloaded: true` 投影**：`lib/observation-mask.js`、`lib/microcompact.js`、`lib/persisted-output.js` 与 `lib/image-budget.js` 改写 `tool/result` 时统一通过 `deriveToolResultMessage(session, event)` 读取投影消息，并在 `commitObservationMask` 提交期补充防 TOCTOU 图片卸载状态合并守卫，避免工具输出裁剪、微压缩或持久化替换把已卸载图片重新复活为活跃图片。

### 验证

- `npm test`：136 个离线测试集全部通过（`2,086` 项检查，`0` 失败）。
- 5 套本地 DSH 宿主回归全部通过：`0.2.2-rc.5`（`2,230` 项）、`0.2.3-alpha.4`（`2,230` 项）、`0.3.0-alpha.1`（`2,231` 项）、`0.3.0-rc.1`（`2,231` 项）、`0.3.0-rc.2`（`2,231` 项），均为 `0` 失败。

## [0.8.22] - 2026-12-17

### 修复与改进

- 超大 `billion-context` 老会话迁移断点默认禁用随普通消息自动续跑（`canAutoResume: false`），禁止普通压力/紧急裁剪/上游 400 超限自动压缩覆盖或删失迁移断点，并在迁移卡片新增转换前预检（区分复用旧折叠块、本地修复损坏工具配对与分波重压及体量提示）。
- 补齐摘要阶段工具隔离：非前缀缓存复用路径（`preservePrefixCache === false`）默认剥离 `tools`/`toolHistory` 并无损展平工具参数与报错状态，`summarizeWithChain` 内置默认隔离重建，补检「先输出部分文本再调工具」并纳入共享生成预算，且在隔离展平前按排除英文记忆策略的规则锁定中文摘要语言（`preservePrefixCache: true` 主对话首块保持原样前缀不变）。
- 低水位闲置全量摘要失败（同时严格低于触发阈值与 `50%` 消息预算，且排除取消、恢复锁、部分提交、持久化及预算错误）记录诊断后放行本轮正常聊天并保留最终请求预算硬检查；高水位或异常场景照旧拦截并恢复输入。
- 窗口配置保存校验抽出与 `lockWindow` 同源的无副作用推演并镜像运行时 0.25 预留缩放与 `clampMin` 规则：前后端一致硬拦截导致活跃路由有效预算 `<= 0` 的修改或清空操作，对 `(0, 32768)` 偏窄预算给黄色预警，修正同路由查询失败与跨路由状态残留，并在 `COMPACTION_INVALID_BUDGET` 报错文案补充停用插件重启解卡步骤。

### 验证

- `npm test`：136 个离线测试集全部通过（`2,076` 项检查，`0` 失败）。
- 5 套本地 DSH 宿主回归全部通过：`0.2.2-rc.5`（`2,219` 项）、`0.2.3-alpha.4`（`2,219` 项）、`0.3.0-alpha.1`（`2,220` 项）、`0.3.0-rc.1`（`2,220` 项）、`0.3.0-rc.2`（`2,220` 项），均为 `0` 失败。

## [0.8.21] - 2026-12-16

### 修复与行为调整

- **修复 `windowProviderMap` 覆盖与旧记录恢复边界（#73）**：
  - `lib/window.js` 中，当 `windowProviderMap` 精确映射解除或清除了此前被锁定的 `safetyWindow` 时，同步抬升或恢复 `window` 与 `firstResolved`，并持久化 `mappedWindow` 与单调 `adapterCeiling`，避免恢复态继续沿用过期窄窗。
  - 为遗留的 `safetyWindow < window` 记录增加安全边界保护（`hasLegacyCeilingRisk`）：在 `adapter` 查询失败时保留保守下界，继承旧 `source: 'adapter'` 记录的 `adapterCeiling`，并在 Q13 场景下保留遗留 `source: 'config'` 记录的清空恢复行为，确保通过 `validateWindowRecord` 一致性校验。
- **修复自动续跑预算耗尽报告与断点物化（#72）**：
  - `lib/client.js` 中 `shareableSessionReport` 的安全诊断码白名单将不存在的 `CONTINUATION_BUDGET_EXHAUSTED` 修正为引擎实际抛出的 `CONTINUATION_CALL_BUDGET`，并补齐其余 6 个安全诊断码。
  - `lib/engine/fallback-guards.js` 中 `handleAutoBatchFailure` 在自动连续压缩于 `0` 个已提交 chunk 时遇到 `CONTINUATION_CALL_BUDGET` 失败后，会校验有效的 `continuationPending`（`readPendingContinuation` + `assertPendingSource`），且在不覆盖已有 `resumableCompaction`、不持久化 hook `focusInstruction` / `softenCoverageForFocus` 的前提下，基于 `engine._shadowedTokens(session, pending.seqs)` 物化 `paused_budget` 状态的 `resumableCompaction` 供用户后续手动续跑。

### 验证

- `npm test`：136 个离线测试集全部通过（`2,071` 项检查，`0` 失败）。
- 5 套本地 DSH 宿主回归全部通过：`0.2.2-rc.5`（`2,213` 项）、`0.2.3-alpha.4`（`2,213` 项）、`0.3.0-alpha.1`（`2,214` 项）、`0.3.0-rc.1`（`2,214` 项）、`0.3.0-rc.2`（`2,214` 项），均为 `0` 失败。

## [0.8.20] - 2026-12-15

- **DSH `0.3.0-rc.1` / `0.3.0-rc.2` 宿主兼容适配**：
  - **补齐 `preset-chat` 注入**（[`cordis.patch.yml`](cordis.patch.yml)、[`test/release-billing-safety.mjs`](test/release-billing-safety.mjs)）：新增 `- id: preset-chat` 与 `inject: [compactionWeaveGate]`，使 `chat` 预设同样接入 Weave 压缩入口；并收紧单测按每段 `- id:` 独立校验 `inject`，同时兼容旧 4 预设宿主的单条无害告警降级。
  - **补齐 6 个一方非用户事件通道**（[`lib/reference-policy.js`](lib/reference-policy.js)、[`lib/reference-input.js`](lib/reference-input.js)、[`test/v070-compat-31-28-alpha2.mjs`](test/v070-compat-31-28-alpha2.mjs)）：将 DSH `0.3.0-rc.1/rc.2` 新增的一方通知通道 `latest-reminder`、`cua-activity`、`cua-held-inputs`、`cua-inputs-released`、`session-auto-resume`、`timeline-priority` 纳入 `REFERENCE_CONTEXT_KINDS`，并将 `latest-reminder` 纳入可压缩参考投影（`COMPACTABLE_REFERENCE_KINDS`），避免系统提醒或 CUA 状态通知被误判为不可丢失的用户指令；真实用户输入通道（`user`、`retry`、`retry-rpc`、`user-question-reply`、`sdk-user`、`user-rpc`）仍保持严格拦截。
  - **对齐 `dsh-token-meter@0.3.0` 系统消息计量与宿主复用**（[`lib/meter.js`](lib/meter.js)、[`lib/engine/span-commit.js`](lib/engine/span-commit.js)、[`lib/engine/migration.js`](lib/engine/migration.js)）：`estimateHostHeuristicSystemMessage` 按 `0.3.0` 宿主口径对齐为对文本块先 `trim()`、跳过空块、非空块间按 `+2` 换行拼接计算字符长度并在全空时返回 `0`；`estimateHostHeuristicSpan` 新增可选 `tokenMeter` 参数并在 [`span-commit.js`](lib/engine/span-commit.js) 与 [`migration.js`](lib/engine/migration.js) 传入 `engine.ctx?.tokenMeter`（接受合法 `0` 返回值），消除 `compaction/summary` 的 `shadowedTokenCount` 与宿主 `contextPressure` 表面计量漂移，同时继续兼容 `0.2.2-rc.5` 旧宿主计量函数。
- **新增多宿主集成测试与 5 版本回归验证**（[`test/integration/native-rc2-compat.mjs`](test/integration/native-rc2-compat.mjs)）：覆盖 5 预设与旧 4 预设补丁校验、新增 6 通道与用户通道分类及 `latest-reminder` 投影、全宿主通用的 `estimateHostHeuristicSpan` 零漂移校验，以及 `0.3.0+` 真实 `AgentLoop` + `SystemPrompt` `needsRebuild` + `TokenMeter` + `agents.resume` 端到端测试。离线全量 136 套（`2,066` 项）与 DSH `0.2.2-rc.5`、`0.2.3-alpha.4`、`0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2` 五套真实宿主回归（147 套，分别通过 `2,208`、`2,208`、`2,209`、`2,209`、`2,209` 项）全部 0 失败通过。

## [0.8.19] - 2026-12-13

- **恢复与错误诊断（[#65](https://github.com/NightFrost42/dsh-compaction-weave/issues/65)）**　内存恢复补写 `compaction/end` 与 `resetBreakerFor` 统一遵守 `session/end-seed` 边界，杜绝在重载种子之后追加孤立 `compaction/end` 导致 v4 日志损坏；热恢复还原表面后补齐落盘刷新，并将残留的纯对象错误包装统一切换为脱敏可读的 `safeErrorText()`（不再输出 `[object Object]`）。
- **跨会话分叉归档回查（[#66](https://github.com/NightFrost42/dsh-compaction-weave/issues/66)）**　支持 DSH UI 分叉子会话（无 `parentSession`）基于 Weave 结构化元数据与事件图关系（`compaction/*`、`compact-checkpoint`、多代 `parents`/`childArchiveIds` 及校验后的遮罩/持久化替换记录）只读回查父会话归档，兼容默认带头预览遮罩；拒绝未经归属验证的损坏外部归档，并统一单条与批量 `history_read` 的本地归档优先规则与有界目录缓存。
- **超大会话迁移、审计性能与 Windows 稳定性（[#67](https://github.com/NightFrost42/dsh-compaction-weave/issues/67)）**　授权溯源改为倒排索引与稀缺前缀分桶（5,000×5,000 共享词压测亚秒级，差分零语义偏差）；收紧布尔开关观测日志豁免（过滤中英文探活返回日志，严格保留真实用户指令极性红线）；在不采用非原子原地覆写前提下，将 Windows 异步/同步原子替换重试窗口分别扩展至 `2530ms` / `1500ms`；修复 `proxy-raw-rolling` 外源工具残留迁移尾页收敛及多波留尾后的未提交 `continuationPending` 清理与自动模式熔断误扣；`/compact migrate` 改为异步滚动续跑；`summary-config.json` 误写键（如 `provider`/`model`）输出去重提示并保留严格校验细则；输出截断（含 `length` / `max-tokens`）按模型申报 `maxOutputTokens` 与实际小窗可用预算有界升档重试；优化常驻约束下的工作笔记保底与 `continuationMaxBytes` 提示。
- **混合计量续压预算与 UTF-16 孤立代理防御（[#68](https://github.com/NightFrost42/dsh-compaction-weave/issues/68)）**　修复上游 `usage` 与逐节点启发式差额全部归咎到保留区导致的 `budget-arith-exhausted` 算术死锁，移除孤立 `usage` 锚点重算对 `rawSurfaceDelta < 0` 的误限制以防提交后触发 `COMPACTION_REQUEST_BUDGET_EXCEEDED`，并修正 `/compact --all` 留尾时的原始保留条数回执；发往 `ctx.llm.stream` 的请求投影统一按码点截断并对正文、工具参数（含 JSON 转义）、工具定义及工具历史执行 `toWellFormed()` 净化，避免第三方插件截断 emoji 引发网关 `400` 连坐。
- **兼容验证**　通过离线 136 套（`2,066` 项）与 DSH `0.2.2-rc.5`、`0.2.3-alpha.4`、`0.3.0-alpha.1` 及最新 **`0.3.0-rc.1`** 四套真实宿主集成验证（分别通过 `2,204`、`2,204`、`2,205`、`2,205` 项，0 失败）。

## [0.8.18] - 2026-12-12

- **续传与迁移**　区分首次完成、续传完成、部分提交和失败。修复跳过续压时误报 100%、残留旧格式时误清断点、熔断后仍提示自动继续的问题。无实际进展的重复续传受现有失败上限约束。
- **设置与诊断**　显示下次操作的基础配置、来源和各引擎摘要请求统计。修复继承值显示错误及无关保存改写含逗号路径的问题。保存前核对引擎与模型策略是否兼容。新增面向反馈的脱敏复制，区分取消、额度、限流和待恢复状态。
- **长历史与工具预览**　未切分的相同片段复用哈希，多个预览步骤共用有界行索引，减少长日志中段扫描。
- **运行状态**　在设置页核对 Weave 入口、当前安装目录和已挂载引擎的版本，可复制脱敏的运行报告。新命令 `/weave-status` 单独检查当前会话绑定和自动压缩开关。证据不足时显示未知。
- **SQLite 备份**　空闲时可切换查看不同备份并复制所选路径。SQLite 快照仍仅供导出，旧 JSONL 备份不能覆盖 SQLite 会话。

## [0.8.17] - 2026-12-12

- **连续任务**　在消息预算内，可延期的空摘要等问题不再让普通自动压缩提前触发会话熔断。长工具链和 `/goal` 回合沿用有界冷却。切换摘要模型后可重新尝试。真实额度错误和硬预算检查仍生效。
- **手动压缩、迁移与恢复**　修复全量折叠和续压回退可能吞掉待答消息的问题。部分续传显示剩余消息，迁移遇到计量失败、范围冲突或残留记录时不再误报完成。核验检查点来源和当前存储后端，防止用旧 JSONL 备份误还原 SQLite 会话。
- **审计和回查**　补齐单文件授权、撤销、布尔开关、带环境限定的数值要求和等价时间单位的检查。修复历史搜索部分读取失败后无法重试、词形漏检、工作目录切换时复用错误工具结果及 JSON 预览数值失真。
- **审计边界**　区分同一环境里的不同参数，例如超时和重试超时。评分中的“分”不会触发分钟约束。文件授权支持等价的当前目录写法，命令执行仍区分 `./setup` 与 `setup`。
- **设置与诊断**　正确显示继承设置，尊重已停用的插件组，修正预热名额、原话字节数与限流诊断，减少日志及失败代码泄露敏感信息的风险。

## [0.8.16] - 2026-12-12

- **修复大窗口模型提前封顶后无法发送消息或执行 `/compact` 的问题。** 例如真实窗口为 `1048576`、输出上限为 `256000`，通过 `windowProviderMap` 封顶到 `196608` 时，压缩按 `49152` 预留，消息预算为 `147456`。重开会话后同样生效。模型实际输出上限不变，真实窗口未知或本身容不下预留时仍保留预算校验。详见[计算示例](docs/principles.md)。
- **手动压缩与续传。** `/compact --all` 可纳入已完成的末条助手回复，仍保护待答问题和未闭合工具调用。若本次只完成旧断点，回执会说明范围。并行分页中已完成的乱序页面纳入断点，达到压缩目标后保留后续原文。修正进度起始量、闲置触发标记与过期断点提示。
- **要求保留与摘要。** 修复同名标题、独立开关和同条消息内更正的识别，补齐数值冲突和授权对象被替换的检查。修复中文摘要语言判断、超长重试格式、空响应及断流重试、相同模型的推理设置继承和预热容量增大后仍退避的问题。图片能力探测支持取消和超时，显式图片数量上限按配置生效。
- **历史回查。** 同轮查询临时失败后可以重试。纠正分页范围、多词流式搜索和超长单行的命中片段，保留密集日志尾部的失败信息。切换目录后按工具执行时的目录核验同名文件。
- **迁移与设置。** 避免已迁移会话重复提示和普通兼容代理误报。JSONL 落盘请求明确未处理时，阻止以旧日志创建新备份。SQLite 快照仅供导出，界面隐藏不可用的还原操作。改进预热失败提示和设置加载失败时的保护。
- **验证。** [测试记录](docs/testing.md)涵盖 133 套离线测试和 10 套宿主集成测试。历史模型评测仍标注原始版本，本次未调用付费模型。

## [0.8.15] - 2026-12-12

- **DSH `0.3.0-alpha.1` 兼容适配（游离/未注册会话状态防御回退 + `@deepseek-ai/dsh-session-persistence-sqlite` 默认持久化支持；[meter.js](lib/meter.js)、[index.js](lib/index.js)、[session-backup.js](lib/session-backup.js)、[summary.js](lib/summary.js)、[routing-budget.js](lib/engine/routing-budget.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[span-commit.js](lib/engine/span-commit.js)、[session-memory.js](lib/session-memory.js)、[cache-health.js](lib/cache-health.js)、[region.js](lib/region.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)、[dsh-session-compat.mjs](test/helpers/dsh-session-compat.mjs)、[session-backup.mjs](test/session-backup.mjs)、[native-sqlite-compat.mjs](test/integration/native-sqlite-compat.mjs)）**：
  - 在 [`lib/meter.js`](lib/meter.js) 新增 [`safeSessionRequestHeader`](lib/meter.js)（捕获 `SESSION_STATE_UNREGISTERED` 或 `TypeError(...getState...)` 后从 `session.seq` 倒序回扫至 `seq === 0` 提取最近一条 `request/header`，其余错误原样抛出）与 [`safeSessionToolHistory`](lib/meter.js)，全面接入全仓 `requestHeader()` / `toolHistory()` 调用点，规避 `@deepseek-ai/dsh-session-data` / `dsh-session-store` `getState` 在游离或未注册会话上的崩溃；
  - 在 [`lib/index.js`](lib/index.js) `ctx.inject(['sessionPersistence', 'sessions'])` 精准识别 `SqliteSessionPersistence`（缺失 `findLog`/`persistBatch` 且具备 `compactStorage`/`markerPath`/`selected`），输出 `info` 级别跳过日志替代未知宿主 `warn` 警告，沿用宿主原生会话提交；
  - 在 [`lib/session-backup.js`](lib/session-backup.js) 为 SQLite 会话提供经 SHA-256 与 `verifySessionBackup` 校验的 `sqlite-snapshot` 逻辑快照备份（`session-snapshot.jsonl.zstd`，支持 `reuseIdentical` 去重）以支撑 `/compact migrate`，并在 `restoreSessionBackup` 遇 `source.kind === 'sqlite-snapshot'` 时以结构化错误 `{ code: 'SQLITE_RESTORE_UNSUPPORTED', backupPath }` 安全拒绝覆写共用 SQLite 数据库（同时 100% 保留原有 JSONL 逐字节备份/还原语义）；
  - 更新 [`test/helpers/dsh-session-compat.mjs`](test/helpers/dsh-session-compat.mjs) 为 `ArraySessionData` 绑定兼容 `SessionDataService`（`requestHeader`/`requestContext`/`toolHistory`），新增 [`test/integration/native-sqlite-compat.mjs`](test/integration/native-sqlite-compat.mjs) 实测真实 `@deepseek-ai/dsh-session-persistence-sqlite` 挂载、压缩、冷重开与快照备份/恢复拒绝流程。
- **工程验证与多宿主基线（`npm run check` / `npm test` / `npm run test:host` / `npm run pack:release`）**：
  - `npm run check`（`409` 源文件 / `94` 非客户端 ESM 模块 `0` 环 DAG / 单文件 bundle SHA-256 同步）、`npm test`（**`133` 套、`1,875` 项通过，0 失败**）、真实 DSH **`0.2.2-rc.5`、`0.2.3-alpha.4` 与 `0.3.0-alpha.1`** 三套本地宿主运行时 `npm run test:host`（均达成 **`143` 套、`2,012` 项通过，0 失败**）及 `npm run pack:release` 本地发版打包校验全部通过；DSH `0.2.2-rc.1` 交由 GitHub Actions CI（[ci.yml](.github/workflows/ci.yml) / [release.yml](.github/workflows/release.yml)）覆盖。

## [0.8.14] - 2026-12-11

- **修复普通工具输出命中 `BILI_CORROBORATION_RE` 触发 `billion-context` 误报，并在迁移卡新增按会话持久化的「忽略」关闭开关（[#63](https://github.com/NightFrost42/dsh-compaction-weave/issues/63)，感谢 `@ykoneee` 反馈；[foreign-fold.js](lib/foreign-fold.js)、[client.js](lib/client.js)、[bili-migration-e2e.mjs](test/bili-migration-e2e.mjs)、[client-progress.mjs](test/client-progress.mjs)）**：
  - 在 [`detectBiliSession`](lib/foreign-fold.js) 新增 `callToolNameById`（从 `assistant/message` 与独立 `tool/call` 收集工具名而不改动 `runningDelta`/`openCallIds` 配对语义）、[`toolResultToolName`](lib/foreign-fold.js)（读取 `toolName` / `source.toolName` / `name`）及 `event.sourceEventSeqs` 回查，当 `tool/result` 已确认来自已知非 `bili` 普通工具（不在 `BILI_UNIQUE_TOOLS` 与 `BILI_GENERIC_TOOLS` 中，例如 `read`、`read_file`、`bash`、`grep` 等）时跳过 `bili_tool_result_marker` 兜底分支，不再因读取代码/日志文本包含 `[acp-stored #m...]`、`[acp-crush: ...]` 等字符串触发误报；同时完整保留 `BILI_UNIQUE_TOOLS`、受佐证的 `BILI_GENERIC_TOOLS`、真正缺失前置调用的孤儿结果（`orphan-bili-call`）、`isExternalFoldEvent` 与 `acp/block` 检测；
  - 在 [`client.js`](lib/client.js) 为兼容迁移卡「兼容转换为 Weave」旁新增「`忽略` / `Ignore`」次按钮（`data-action="bili-dismiss"`，迁移执行中禁用），点击后立即隐藏迁移提示并清理确认态，同时通过仅以 `sessionId` 为键的 LRU `localStorage`（`dsh-compaction-weave:dismissed-bili-sessions:v1`，上限 `128` 条）按会话持久化，后续 `biliToolCount` 变化亦不重复弹窗，且不影响手动 `/compact migrate` 命令与共存冲突弹窗。
- **工程验证与本地宿主基线（`npm run check` / `npm test` / `npm run test:host` / `npm run pack:release`）**：
  - `npm run check`（`408` 源文件 / `94` 非客户端 ESM 模块 `0` 环 DAG / 单文件 bundle SHA-256 同步）、`npm test`（**`133` 套、`1,872` 项通过，0 失败**）、真实 DSH **`0.2.2-rc.5` 与 `0.2.3-alpha.4`** 两套本地宿主运行时 `npm run test:host`（均达成 **`142` 套、`2,008` 项通过，0 失败**）及 `npm run pack:release` 本地发版打包校验全部通过；DSH `0.2.2-rc.1` 交由 GitHub Actions CI（[ci.yml](.github/workflows/ci.yml) / [release.yml](.github/workflows/release.yml)）在跨平台矩阵中自动覆盖。

## [0.8.13] - 2026-12-11

- **修复超长会话手动压缩进度更新与归档/引用扫描阻塞 DSH 事件循环（[#62](https://github.com/NightFrost42/dsh-compaction-weave/issues/62)，感谢 `@TTtheresaA` 反馈；[resumable.js](lib/engine/resumable.js)、provenance.js、compaction.js、[constraint-scope.js](lib/constraint-scope.js)、[span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.13/lib/engine/fallback-guards.js)、[session-memory.js](lib/session-memory.js)、[continuation.js](lib/continuation.js)、[summary-budget.js](lib/summary-budget.js)、[engine.js](lib/engine.js)、[live-feedback-fixes.mjs](test/live-feedback-fixes.mjs)）**：
  - 在 [`computeCompressionProgress`](lib/engine/resumable.js) 中按 `session.surface.nodes` 引用/长度/首尾 `seq`/`replaceGeneration` 与 `compressionTargetSeqSet` 缓存 `{ liveSet, compDoneNodes, compDoneTokens, compTotalTokens }`，并通过 `WeakMap` 按 `shadowedSeqs` 引用+长度+端点缓存 `activeSpanNodes`/`activeSpanTokens`，将流式 `onProgress` 高频回调由每块 `O(N)` 降为 `O(1)`（并核查 [`buildProgressScope`](lib/engine/resumable.js) / [`syncProgressScopeAfterMask`](lib/engine/resumable.js) 均无 `O(N^2)` 热路径）；
  - 扩展 `auditInstructionProvenance`、`auditCompaction` 与 [`auditMemorySelection`](lib/constraint-scope.js) 支持 `referenceMessages` 传 `Array` 或惰性函数 `() => Array`，仅当出现缺少直接已核验用户授权的声明候选时求值一次并 memoize；在 [`span-commit.js`](lib/engine/span-commit.js)、[`parallel-fold.js`](lib/engine/parallel-fold.js)、[`session-memory.js`](lib/session-memory.js)、[`continuation.js`](lib/continuation.js) 与 [`fallback-guards.js`](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.13/lib/engine/fallback-guards.js) 停止发 LLM 前无条件全表扫描 `session.surface.nodes`，改为传递仅针对当前压缩候选范围 `candidateSeqs`（`verbatimSeqs` 或 `shadowedSeqs`）且跨单次摘要校验共享的惰性 memoize thunk（常规摘要触发 `0` 次祖先遍历，同时完整保留归档 `tool/result` 洗白授权拦截）；
  - 在 [`summary-budget.js`](lib/summary-budget.js) 为 `addArchiveNodeEstimate` 增加模块级 `WeakMap` `EVENT_JSON_BYTES_CACHE` 消除重复 `JSON.stringify`，支持 [`planSummaryRange`](lib/summary-budget.js) 与 [`parallel-fold.js`](lib/engine/parallel-fold.js) 同波次复用 `selectMemory`、`selectProgress`、`spanSupersededReads` 与 `balancedIndices`，并在 `parallel-fold.js` 多片规划/构建循环及 `span-commit.js` 重同步准备后、发 LLM/审计前插入协作式事件循环让出 `yieldEventLoop()`（`setImmediate`）与取消信号检查。
- **修复归档超过缓存预算后 `history_search` 必超 15 秒不可用（[#60](https://github.com/NightFrost42/dsh-compaction-weave/issues/60)，感谢 `@MianBAIXP` 反馈；[history.js](lib/history.js)、[history-search.js](lib/history-search.js)、[tools.js](lib/tools.js)、[config.js](lib/config.js)、[settings-schema.js](lib/settings-schema.js)、[engine.js](lib/engine.js)、[index.js](lib/index.js)、[history-search-bm25f.mjs](test/history-search-bm25f.mjs)）**：
  - 在 [`CompactionArchive`](lib/history.js) 实现单遍扫描批查 `searchBatch(sessionId, queries, options)` 并由 `search` 与 [`tools.js`](lib/tools.js) 的 `history_search` 复用，彻底消除多关键词并发查询时的 N 遍重复读盘与缓存踩踏；
  - 超预算 `streaming` 路径在分词前改为基于 [`readSpan`](lib/history.js)（`includeRawLines: true`）解压后的原始 JSONL 行做全查询轻量大小写不敏感关键词预筛（[`prepareStreamingBatchFromRawSpan`](lib/history-search.js)，完整覆盖 `entry.blocks` 工具参数检索），仅对命中条目连同 `±4` 因果邻近行做局部准备与 BM25F 打分，未命中分片精确累加 `corpusStats`（`totalDocs` 与各字段长度），同时保留完整 SHA-256/校验和核验与 `unreadable` 诚实告警；
  - 进入 `streaming === true` 后停止调用 `_setCachedSearchSpan` 消除 FIFO 驱逐抖动，并将 `_collectSpanInventory` 与 `readSpan` 改为并发度 `4` 的受控批量加载（保持确定排序）；在配置层透出并限幅 `maxSearchCacheSessionBytes`（默认 `16 MiB`、合法范围 `1–128 MiB`）同步传入全部 3 处 `CompactionArchive` 构造点，并将 `history_search` 的 `timeoutMs` 放宽至 `45000`（`history_list` / `history_read` 维持 `15000`）。
- **修复独立摘要目标遇 HTTP `402` 或 DSH 归一化 `QUOTA` / `ACCOUNT_QUOTA` 时不切换下一健康目标（[#61](https://github.com/NightFrost42/dsh-compaction-weave/issues/61)，感谢 `@Alih-b` 反馈；[summary.js](lib/summary.js)、[summary-retry.js](lib/summary-retry.js)、[bili-conflict.js](lib/bili-conflict.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)、[summary-retry.mjs](test/summary-retry.mjs)）**：
  - 在 [`isUnavailableIndependentTarget`](lib/summary.js) 新增 HTTP `402` 与 `QUOTA` / `ACCOUNT_QUOTA` / `INSUFFICIENT_QUOTA` / `PAYMENT_REQUIRED` 识别（严格排除 `429` / `RATE_LIMIT`），并将 `402` 加入 [`EXPLICIT_HTTP_4XX_STATUSES`](lib/summary-retry.js)（保持不原地重试）；同步将 `402` 与上述额度码纳入 [`isNonSnippableCompactionError`](lib/bili-conflict.js) 不可裁剪红线防止预算墙附近误删消息，并在 [`failureExplanation`](lib/failure-diagnostics.js) 补充中文额度不足提示。
  - **更正（`v0.9.0`）**：这一版只加上了对 `402` 和额度错误的识别，还没有可切换的备用模型，实际不会自动换模型。从 `v0.9.0` 起，单独指定摘要模型并配置 `summarizationFallbacks` 后才会切换。
- **优化续传断点源变更指引与孤立 `continuationPending` 一键清理体验（[failure-diagnostics.js](lib/failure-diagnostics.js)、[state.js](lib/state.js)、[progress-tracker.js](lib/progress-tracker.js)、[index.js](lib/index.js)、[client.js](lib/client.js)、[w4-resume-concurrency.mjs](test/w4-resume-concurrency.mjs)、[client-progress.mjs](test/client-progress.mjs)）**：
  - 为 `CONTINUATION_PENDING_SOURCE_CHANGED` / `CONTINUATION_PENDING_RANGE` / `CONTINUATION_PENDING_INVALID` 补充明确中文指引，说明原对话历史完整保留未被破坏并指引通过 `/compact discard`、`/compact reset` 或界面「放弃断点」清理恢复；
  - 在 [`index.js`](lib/index.js) `status` RPC 通过 [`publicOrphanedPendingSummary`](lib/state.js) 与实时 `assertPendingSource` 检测覆盖仅有孤立 `continuationPending` 的场景并附带 `sourceChanged` / `orphanedPending` / `seqRange`；前端横幅在源变更或孤立断点下隐藏误导性「继续」按钮、提供一键「放弃断点」（复用 `discard-resume` 同时清零两类断点）。
- **体验与文案打磨（原 `c0c77bd`；[client.js](lib/client.js)、[command-compact.js](lib/command-compact.js)、[README.md](README.md)、[README.en.md](README.en.md)、[live-feedback-fixes.mjs](test/live-feedback-fixes.mjs)）**：
  - 在中英文 `billion-context` 兼容迁移确认提示与 README 迁移说明中补充转换及转完首轮建立全新前缀将触发一次全价无缓存输入（uncached input）的费用预期提醒；并将 `/compact backups` 列表中的备份体积格式化为人类可读 `B` / `KB` / `MB`、创建时间格式化为本地时间 `YYYY-MM-DD HH:mm:ss`（不可解析时平滑回退原值或 `unknown`）。
- **工程验证与本地宿主基线（`npm run check` / `npm test` / `npm run test:host` / `npm run pack:release`）**：
  - `npm run check`（`408` 源文件 / `94` 非客户端 ESM 模块 `0` 环 DAG / 单文件 bundle SHA-256 同步）、`npm test`（**`133` 套、`1,870` 项通过，0 失败**）、真实 DSH **`0.2.2-rc.5` 与 `0.2.3-alpha.4`** 两套本地宿主运行时 `npm run test:host`（均达成 **`142` 套、`2,006` 项通过，0 失败**）及 `npm run pack:release` 本地发版打包校验全部通过；DSH `0.2.2-rc.1` 因本机沙箱权限限制未在本地重跑，交由 GitHub Actions CI（[ci.yml](.github/workflows/ci.yml) / [release.yml](.github/workflows/release.yml)）在跨平台矩阵中自动覆盖。

## [0.8.12] - 2026-12-11

- **支持多段 Prompt `[section]` 作用域边界与分号短禁令提取并补严防误报守卫（PR [#59](https://github.com/NightFrost42/dsh-compaction-weave/pull/59)，感谢 `@a1286743184` 贡献基础方案；clauses.js、polarity.js、[memory-policy.js](lib/memory-policy.js)、[scoped-constraint-extraction.mjs](test/scoped-constraint-extraction.mjs)）**：
  - 保留分章节/分条目 Prompt 中按章节隔离的 `[section]` 作用域边界与分号分隔短禁令提取，避免跨节授权与「第一部分直接改、第三部分不要改」等混合指令触发假极性反转或自相矛盾阻断；
  - 合入三项巩固收紧：将 `extractConstraintLines` 与 `sourceConstraintEvidence` 的 `[section]` 前缀默认保持按需开启（仅 [`memoryRequirements`](lib/memory-policy.js) 等显式传参 `includeSectionScope: true` 时启用）；在 `summaryPreservesProhibition` 中要求用于认定保留禁令的否定子句本身在非空 `sectionTokens` 下命中对应章节词元；在 `hasExplicitShortProhibitionFlip` 中对携带 `GLOBAL_ESCALATION_RE` 全局放开措辞（如 `全局允许`、`一律`、`所有`、`globally`、`all sections` 等，并以前瞻排除 `全局分段控制器` 等界面名词）的肯定翻案保持拦截。
- **修复 `lib/disk-liveness.js` 检查误报（方案 A；[disk-liveness.js](lib/disk-liveness.js)、[disk-liveness-and-efficiency.mjs](test/disk-liveness-and-efficiency.mjs)、[file-reinject.mjs](test/file-reinject.mjs)）**：
  - 过滤含 `…`（`\u2026`）或 `...` 截断路径及边界字符（[`hasEllipsisBoundary`](lib/disk-liveness.js)、[`cleanCandidateToken`](lib/disk-liveness.js)），避免摘要省略片段被误判为真实工作区路径；
  - 过滤 `BACKTICK_REL_PATH_RE` 中含空白、引号或 shell 参数/命令操作符（如 `` `cmd.exe /c xxx.bat` ``、`` `node scripts/test.mjs --host` ``、`` `a/b.sh && c/d.bat` ``）的命令行字符串；
  - 补充 [`extractToolCallCandidates`](lib/disk-liveness.js) 按事件序列对齐 `working-directory/change` 根目录锚定工具调用路径参数，并限制未命中绝对路径、`archivedFiles`、`Archived files:` 或工具调用实录的摘要正文反引号相对路径在单根与多根工作区下均仅记入已存在/修改状态，不再误报为工作区缺失（同步更新 [`renderDiskLivenessNotice`](lib/disk-liveness.js) 作用域说明）。
- **工程验证与本地宿主基线（`npm run check` / `npm test` / `npm run test:host` / `npm run pack:release`）**：
  - `npm run check`（`408` 源文件 / `94` 非客户端 ESM 模块 `0` 环 DAG / 单文件 bundle SHA-256 同步）、`npm test`（**`133` 套、`1,859` 项通过，0 失败**）、真实 DSH **`0.2.2-rc.5` 与 `0.2.3-alpha.4`** 两套本地宿主运行时 `npm run test:host`（均达成 **`142` 套、`1,995` 项通过，0 失败**）及 `npm run pack:release` 本地发版打包校验全部通过；DSH `0.2.2-rc.1` 因本机沙箱目录访问权限限制未在本地重跑，交由 GitHub Actions CI（[ci.yml](.github/workflows/ci.yml) / [release.yml](.github/workflows/release.yml)）在跨平台矩阵中自动覆盖。

## [0.8.11] - 2026-12-10

- **仅在当前会话磁盘仍有可验证原文时恢复旧检查点引用中的空正文并加固读流与多模态块边界（PR [#57](https://github.com/NightFrost42/dsh-compaction-weave/pull/57)，感谢 `@qqGit-0528` 贡献基础恢复方案；[checkpoint-source.js](lib/checkpoint-source.js)、[checkpoint-source-recovery.mjs](test/checkpoint-source-recovery.mjs)）**：
  - 对首屏加速等宿主缓存仅保留空正文外壳但带 v2 原文哈希的正常用户消息，从宿主报告的当前标准 JSONL 日志只读回查并严格校验会话身份、事件元数据与既有 SHA-256（不改写原会话、不重算历史哈希，非空不匹配或被截断日志仍按原逻辑拒绝）；
  - 合入三项稳定性与兼容巩固：改用顺序 `handle.read(...)` 分段扫描（并在 `.zstd` 路径按 `decompressor.bytesWritten` 步进解码多帧拼接流且先 await `close` 再执行 `handle.close()`），彻底消除提前退出时的文件句柄关闭竞争与 Node 24 多帧 zstd 截断；将物理读取上限 `MAX_COMPRESSED_BYTES`（`64 MiB`）与解压扫描上限 `MAX_DECOMPRESSED_BYTES`（`256 MiB`）解耦；在 [`deriveCheckpointSourceMessage`](lib/checkpoint-source.js) 中仅按序替换 `type === 'text'` 槽位，原样保留 `image`/`file` 等非文本内容块。
- **第三方自带独立压缩引擎预设免于对话状态栏「压缩引擎未挂载」误报（[#58](https://github.com/NightFrost42/dsh-compaction-weave/issues/58) 方案 A，感谢 `@JudgeZhao` 反馈；[index.js](lib/index.js)、[client.js](lib/client.js)、[v070-compat-31-28-alpha2.mjs](test/v070-compat-31-28-alpha2.mjs)、[track-a-coverage-scope-and-ux.mjs](test/track-a-coverage-scope-and-ux.mjs)）**：
  - 在 [index.js](lib/index.js) 新增 [`hasNonOfficialCompactionEngine`](lib/index.js)，并在 `onInternalConfig` 短路 `matched === 0` 之前识别仅启用非官方、非 `billion-context` 自建压缩引擎的第三方预设（如 `dsh-claude-preset/compaction`），将其写入有界集合 `presetOwnedEngines`（并在重载切回官方引擎或启用 `billion-context` 时自动清除）；
  - 抽取共享 `resolveSessionPreset` 与 `presetMatches` 统一 `getEngineForSession` 与 `compactionStatus` 的预设归属解析，并在 `compactionStatus` 导出 `engineInactiveReason`（`null | 'preset-owns-engine' | 'not-mounted'`）；[client.js](lib/client.js) 仅在对话状态栏抑制 `'preset-owns-engine'` 误导重启横幅，继续严守 `'not-mounted'` 提示、设置页全局告警与 `billion-context` 冲突告警。
- **修复含图会话在非视觉路由 / DSH 本地校验下触发 `UNSUPPORTED_CONTENT` 失败（[summary-budget.js](lib/summary-budget.js)、[summary.js](lib/summary.js)、[image-budget.js](lib/image-budget.js)、[span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[continuation.js](lib/continuation.js)、[session-memory.js](lib/session-memory.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)、[multimodal-guard.mjs](test/multimodal-guard.mjs)）**：
  - 在 [`resolveSummaryCapacity`](lib/summary-budget.js) 与 [`summarizeWithTarget`](lib/summary.js) 读取 `resolveModelInfo` 返回的 `inputModalities` / `input` 提取 `supportsImageInput`（`true | false | null`）；当目标明确为纯文本路由（`supportsImageInput === false`）时前置传 `stripImagesForSummary: true`，仅在摘要请求内存副本中把 `image` 块替换为文本占位，做到 0 次无效失败尝试并原样保留原会话与归档原图；
  - 在 [`image-budget.js`](lib/image-budget.js) 新增 [`isUnsupportedImageInputError`](lib/image-budget.js)（严格排除 `meter.js` 的 `cannot contain image output` 输出违规红线与 `billion-context` `413` 红线），在 [`summarizeWithChain`](lib/summary.js) 为未知模态首次含图报错原地优先插队剥图重试 1 次（并在 `rescueOptions` 与 `if (retryable)` 两处 `attempts.push(...)` 粘性透传 `stripImagesForSummary: true` 防止后续 `EMPTY_SUMMARY`/`TRANSPORT` 重试退回含图请求），同步扩充 [`span-commit.js`](lib/engine/span-commit.js)、[`parallel-fold.js`](lib/engine/parallel-fold.js)、[`continuation.js`](lib/continuation.js) 与 [`session-memory.js`](lib/session-memory.js) 保护；
  - 在 [`failureExplanation`](lib/failure-diagnostics.js) 与 `SAFE_DETAIL_ERROR_CODES` 补齐 `UNSUPPORTED_CONTENT` 中文诊断说明，精准区分摘要模型违规输出图片（`cannot contain image output`）与摘要请求输入内容/图像模态不受支持两类故障。
- **工程验证与三版本宿主基线（`npm run check` / `npm test` / `npm run test:host`）**：
  - `npm run check`（`407` 源文件 / `94` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,846` 项通过，0 失败**）与真实 DSH **`0.2.2-rc.1`、`0.2.2-rc.5`、`0.2.3-alpha.4`** 三套宿主运行时 `npm run test:host`（均达成 **`140` 套、`1,982` 项通过，0 失败**）全部通过；打包与 npm / GitHub Release 分发由 [release.yml](.github/workflows/release.yml) 在 `v0.8.11` 标签自动执行校验与发布。

## [0.8.10] - 2026-12-10

- **区分 `partialCommit: true` 分段提交与彻底失败提示文案（[#56](https://github.com/NightFrost42/dsh-compaction-weave/issues/56)；[failure-diagnostics.js](lib/failure-diagnostics.js)）**：
  - 在 [`failureExplanation`](lib/failure-diagnostics.js) 的 `commit`/`persistence` 分支中，当非 `RECOVERY_REQUIRED` 且满足 `partialCommit === true && committedChunks > 0 && retryable !== false` 时，改为返回中性的分段完成进度提示（明确列出已安全提交段数、剩余条数、本次中断原因码，以及点击「继续压缩」、执行 `/compact resume` 或发送下一条消息自动续压）；命中 `RECOVERY_REQUIRED` 或 `committedChunks <= 0` 时继续保留严格报错 `压缩未能正常提交或保存（${code}）...`，与 `ManualCompactionError` / `command-compact.js` 契约完全兼容。
- **保留并脱敏 `ARCHIVE_FAILED` 底层原因与 `safeDetail`（[history.js](lib/history.js)、[shared.js](lib/engine/shared.js)、[span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[migration.js](lib/engine/migration.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)）**：
  - 在 [`CompactionArchive`](lib/history.js) 新增有界 `_lastWriteFailures`（上限 64 条）与 `consumeLastWriteFailure(sessionId, compactionId)`，保持 `writeSpan` 对非中止错误返回 `string | null` 契约不变，同时记录 `ARCHIVE_OVERSIZE`（`archiveFailureStage: 'oversize'`）以及 `preserveAttachments`（`'attachments'`）/ 写盘（`'write'`）原始错误，并通过 [`attachArchiveWriteFailure`](lib/engine/shared.js) 在三处 `ARCHIVE_FAILED` 抛错入口挂回 `cause` 与受控元数据（保留 `span-commit.js` 字面量 `error.code = 'ARCHIVE_FAILED'` 守卫）；
  - 在 [`sanitizeUnknownDetail`](lib/failure-diagnostics.js) 加固 Windows / UNC / POSIX 绝对路径（含非 ASCII 路径段）脱敏为 `[redacted-path]`，将 `ARCHIVE_FAILED` / `ARCHIVE_OVERSIZE` 纳入 `SAFE_DETAIL_ERROR_CODES` 并放行 `ARCHIVE_FAILED` 因果链下已脱敏文件系统错误 `safeDetail` 与 `archiveFailureStage` 枚举，升级 `failureExplanation` 清晰区分附件失败、单跨度超限与磁盘写入/校验错误；
  - 在 [v082-slots-and-issues-46-48.mjs](test/v082-slots-and-issues-46-48.mjs) 新增 3 项专项回归用例 `w010-partial-commit-explanation-is-neutral-and-preserves-strict-failures`、`w010-archive-failed-attachments-retains-redacted-safeDetail-and-stage` 与 `w010-archive-failed-oversize-retains-safeDetail-and-oversize-explanation`。
- **工程验证与三版本宿主基线（`npm run check` / `npm test` / `npm run test:host`）**：
  - `npm run check`（`405` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,810` 项通过，0 失败**）与真实 DSH **`0.2.2-rc.1`、`0.2.2-rc.5`、`0.2.3-alpha.4`** 三套宿主运行时 `npm run test:host`（均达成 **`140` 套、`1,945` 项通过，0 失败**）全部通过；打包与 npm / GitHub Release 分发由 [release.yml](.github/workflows/release.yml) 在 `v0.8.10` 标签自动执行校验与发布。

## [0.8.9] - 2026-12-10

- **修复真实 1M 窗口超大请求体遭遇传输层 `TRANSPORT`/`STREAM_ERROR` 秒断时原地重试死撞整包的问题（[#56](https://github.com/NightFrost42/dsh-compaction-weave/issues/56)；[routing-budget.js](lib/engine/routing-budget.js)、[span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.9/lib/engine/fallback-guards.js)）**：
  - 在 [`isTransportOrStreamFailure`](lib/engine/routing-budget.js) 与 [`isLargeTransportSpan`](lib/engine/routing-budget.js) 识别 `TRANSPORT` / `STREAM_ERROR` 及全员为此类的 `SUMMARY_ALL_FAILED`（即使 `summaryRetryExhausted === true`），并严格限定仅当待摘要区间 `shadowedCanonicalBytes >= 524288`（`512 KiB`）或 `shadowedTokenCount >= 150000` 时放行拆半，确保小包真实断网绝不盲拆重试；
  - 在 [`handleSpanCommitFailure`](lib/engine/span-commit.js) 引入独立有界的 `transportSplitAttempt`（允许经 `options.reselect` 对半缩容拆片最多 `3` 次，不受默认 `reactiveStep: 1` 与 `extraGenerationBudget` 消耗拦截，遇到 `reselect` 返回 `null` 或 `signal?.aborted` 立即中止抛出原错）；保持 `DEFAULT_CONFIG.summaryInputMaxBytes`（`2,097,152`）不变以保证 `<= 621K` `100%` KV 缓存命中与既有限额不变量零退化；
  - 在 [`runConcurrentChunkPool`](lib/engine/parallel-fold.js)、[`compactChunksConcurrent`](lib/engine/parallel-fold.js) 与 [`runManualSummaryBatchLoop`](lib/engine/parallel-fold.js) / [`runAutoSummaryBatchLoop`](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.9/lib/engine/fallback-guards.js) 联动大包并发分片降级与共享 `capacityContext.current` 收敛上界传递，确保后续分片与并发池继承已收敛的字节/Token 上限而不再回撞大包墙；
  - 在 [v082-slots-and-issues-46-48.mjs](test/v082-slots-and-issues-46-48.mjs) 新增专项正反回归用例 `w009-large-transport-manual-split-halves-and-converges-batch`、`w009-large-transport-allows-up-to-3-splits-despite-reactiveStep-1-and-stops-after-cap` 与 `w009-small-payload-transport-never-splits`。
- **补齐传输/请求失败诊断脱敏 `safeDetail` 与 `failure.status`/`code` 采集（[failure-diagnostics.js](lib/failure-diagnostics.js)）**：
  - 在 [`causes`](lib/failure-diagnostics.js) 中除 `UNKNOWN` 外，对 `TRANSPORT`、`STREAM_ERROR`、`EMPTY_RESPONSE`、`SERVER`、`OVERLOADED`、`RATE_LIMIT`、`INVALID_REQUEST` 保留经 `sanitizeUnknownDetail(e.message ?? e.failure?.message)` 脱敏的 `safeDetail`，并兼容读取 `e.failure?.status` 与 `e.failure?.code`，严守诊断零密钥、零路径、零对话正文泄露；新增专项单测 `w009-diagnostics-retains-redacted-safeDetail-and-failure-status`。
- **工程验证与三版本宿主基线（`npm run check` / `npm test` / `npm run test:host`）**：
  - `npm run check`（`405` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,807` 项通过，0 失败**）与真实 DSH **`0.2.2-rc.1`、`0.2.2-rc.5`、`0.2.3-alpha.4`** 三套宿主运行时 `npm run test:host`（均达成 **`140` 套、`1,942` 项通过，0 失败**）全部通过；打包与 npm / GitHub Release 分发由 [release.yml](.github/workflows/release.yml) 在 `v0.8.9` 标签自动执行校验与发布。

## [0.8.8] - 2026-12-09

- **修复自动压缩转入多波次续传 `runContinuationWaves` 时中间分波误按整场 `reductionTarget` 计差导致 `budget-arith-exhausted` 报错的问题（[parallel-fold.js](lib/engine/parallel-fold.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.8/lib/engine/fallback-guards.js)、[routing-budget.js](lib/engine/routing-budget.js)）**：
  - 在 [`runContinuationWaves`](lib/engine/parallel-fold.js) 计算完整可压区间 `fullRange = selectContinuationRange(session, hasBoundedEndSeq ? { endSeq } : undefined)` 并识别多波次中的中间分波（`isPartialWave`）；对中间分波先通过 `continuationBudgetFor(fullRange)` 守住整场降幅红线（如受保护 `system` 头本身超出 `reductionTarget` 则仍以 0 次续传请求快速抛出 `CONTINUATION_TOO_LARGE` / `throwSite=budget-arith-exhausted`），整场可行后再通过共享 [`measureEffectiveRangeTokens`](lib/engine/routing-budget.js) 按 `Math.min(fullAvailable, Math.max(1, waveTokens))` 约束单波局部 `continuationBudgetTokens`，末波与非分波保持原有整场终值门禁；
  - 在 [`tryAutoContinuationRegion`](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.8/lib/engine/fallback-guards.js) 调用 `continuationBudget` 前先执行 `assertPendingSource(session, pendingContinuation)` 校验 `pendingContinuation` 表面一致性，确保待续传源区间被替换/篡改时在进入预算算术门禁前即精准报出 `CONTINUATION_PENDING_SOURCE_CHANGED`；
  - 在 [v082-slots-and-issues-46-48.mjs](test/v082-slots-and-issues-46-48.mjs) 新增正反对照回归用例 `w008-partial-continuation-wave-checks-fullrange-feasibility-and-succeeds` 与 `w008-partial-wave-still-rejects-when-protected-system-exceeds-reduction-target`。
- **工程验证与三版本宿主基线（`npm run check` / `npm test` / `npm run test:host`）**：
  - `npm run check`（`405` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,803` 项通过，0 失败**）与真实 DSH **`0.2.2-rc.1`、`0.2.2-rc.5`、`0.2.3-alpha.4`** 三套宿主运行时 `npm run test:host`（均达成 **`140` 套、`1,938` 项通过，0 失败**）全部通过；打包与 npm / GitHub Release 分发由 [release.yml](.github/workflows/release.yml) 在 `v0.8.8` 标签自动执行校验与发布。

## [0.8.7] - 2026-12-09

- **适配 `DSH Go` Web 岛屿空闲状态显示与补齐插件详情页 `label`（[client.js](lib/client.js)）**：
  - 新增 [`isDshGoIslandContext`](lib/client.js) 检测 `/(?:^#|[#&])dsh-go-island=/`：仅在 `DSH Go` 聊天「插件」Web 岛屿上下文下，当 `CompactionProgressCard` 处于空闲无任务态时不再 `return null`，改为渲染一行简洁的双语就绪状态条（`data-weave-island-idle="true"`），避免 `DSH Go` 苦等 8 秒超时退回「在网页版打开」；桌面端 DSH 与完整网页端行为保持 100% 不变（空闲仍 `return null`）；
  - 在 `plugins.detail.section` 注册处补齐 `label: () => t('nav')`。
- **默认折叠设置页高阶参数与归档/长窗口运维区以减轻首屏视觉负担（[client.js](lib/client.js)）**：
  - 在 `renderSettingsSectionBody` 顶部默认展开保留标题、三档经验预设、告警横幅、`provider` / `model`、`thresholdRatio` 与 `minimumReductionRatio` 核心控件，并将高阶摘要/策略参数（`advancedSummaryPolicySummary`）与归档存储清理/长窗口继承面板（`archiveWindowGovernanceSummary`）收拢至两个默认折叠的原生 `<details>` 分组中；全部既有配置项、DOM ID、`policyControls` 与保存/重置语义保持 100% 原样。
- **补齐双语高频防踩坑排障文档（[README.md](README.md)、[README.en.md](README.en.md)、[troubleshooting.md](docs/troubleshooting.md)、[en/troubleshooting.md](docs/en/troubleshooting.md)）**：
  - 明确自带独立压缩引擎的第三方预设（如 `dsh-claude-preset`、`dsh-world`）会被自动跳过不硬抢，并警示切勿让 AI 直接修改预设目录（需先备份或等预设官方支持切回 DSH 官方压缩）；
  - 明确安装或升级 Weave 后**不会自动迁移** `billion-context` 历史会话，须先停用/卸载旧插件、恢复直连 `baseUrl` 并彻底重启 DSH 后再进会话点击「兼容转换为 Weave」或执行 `/compact migrate`（自带 SHA-256 备份与 `/compact restore`）；
  - 明确后台无界面子智能体（subagent）无法在主窗口点击转换横幅，须切入对应子会话界面后再执行 `/compact migrate`。
- **修复离线单测 30ms 定时竞态与补齐客户端回归用例（[w4-resume-concurrency.mjs](test/w4-resume-concurrency.mjs)、[client-progress.mjs](test/client-progress.mjs)）**：
  - 将 `w4-12(a)` 中不稳定的 `setTimeout(..., 30)` 改为基于 `streamStarted` Promise 的确定性信号同步后再触发 `ac.abort(...)`；
  - 在 [client-progress.mjs](test/client-progress.mjs) 新增 `dsh-go-island-idle-bar-and-plugins-detail-label` 与 `settings-ui-collapses-advanced-and-archive-groups-by-default-while-preserving-all-ids` 单测（含中英双语覆盖）。
- **工程验证与三版本宿主基线（`npm run check` / `npm test` / `npm run test:host`）**：
  - `npm run check`（`405` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,801` 项通过，0 失败**）与真实 DSH **`0.2.2-rc.1`、`0.2.2-rc.5`、`0.2.3-alpha.4`** 三套宿主运行时 `npm run test:host`（均达成 **`140` 套、`1,936` 项通过，0 失败**）全部通过；打包与 npm / GitHub Release 分发由 [release.yml](.github/workflows/release.yml) 在 `v0.8.7` 标签自动执行校验与发布。

## [0.8.6] - 2026-12-08

- **修复迁移、断点续传与失败重试路径遗漏诊断文件及补齐脱敏结构化 warn 日志与嵌套取消保护（[#54](https://github.com/NightFrost42/dsh-compaction-weave/issues/54)；[failure-diagnostics.js](lib/failure-diagnostics.js)、[shared.js](lib/engine/shared.js)、[migration.js](lib/engine/migration.js)、[resumable.js](lib/engine/resumable.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[progress-tracker.js](lib/progress-tracker.js)）**：
  - 将 `migrateBiliSession`、`resumeCompactionFor`（含 `asyncRollingWave: true` 后台波次）与 `retryCompactionFor` 统一接入 `engine.diagnostics.run(...)`，并通过 [`captureFailureDiagnostic`](lib/engine/shared.js) 实现嵌套异常仅落盘一次的去重保护，同时抑制用户取消（`ABORTED` / `cancelled` / `AbortError` / `userCancelled`）及 `busy` / `NOT_BILI_SESSION` 误记诊断；
  - 在 [`handleMigrationFailure`](lib/engine/migration.js) 与 [`handleResumeFailure`](lib/engine/resumable.js) 改为通过 [`shouldLogFailureWarning`](lib/engine/shared.js) 与 [`logStructuredFailureWarn`](lib/engine/shared.js)（底层调用 [`formatFailureWarnLog`](lib/failure-diagnostics.js)）输出含脱敏摘要、`operation`、`phase`、`diagnosticId`、HTTP 状态码与脱敏路由的紧凑结构化 warn 日志，并移除重复或暴露敏感信息的原始报错日志；
  - 加固嵌套取消信号联动：在 [`ProgressTracker`](lib/progress-tracker.js) 记录用户取消标记与回调，避免嵌套 `_runWithCancel` 或部分提交（`partialCommit`）回滚保护下外层控制器未中止或 `userCancelled` 未透传导致误写失败诊断（含 [bili-migration-e2e.mjs](test/bili-migration-e2e.mjs) 与 [w4-resume-concurrency.mjs](test/w4-resume-concurrency.mjs) 新增专项回归测试）。
- **将 `cachePreservePrefix` 接入热配置与设置页并完整保留 `cordis.patch.yml` 继承语义（[#38](https://github.com/NightFrost42/dsh-compaction-weave/issues/38) 方案 C；[settings-schema.js](lib/settings-schema.js)、[index.js](lib/index.js)、[client.js](lib/client.js)）**：
  - 在 [`STANDALONE_BOOLEAN_SPECS`](lib/settings-schema.js) 注册 `cachePreservePrefix`，使 `summary-config.json` 支持运行时热写入与 `{ cachePreservePrefix: null }` 清除覆盖并即刻生效；
  - 在 [`apply`](lib/index.js) 的 RPC 查询与保存/清除响应中透传 `inheritedPolicyConfig.cachePreservePrefix`（反映当前 `cordis.patch.yml` 继承值）；
  - 在客户端设置页 [`POLICY_SELECT_SPECS`](lib/client.js) 增加 `weave-cache-preserve-prefix` 布尔选择器、中英文说明文案与「清除前缀缓存覆盖（恢复继承 `cordis.patch.yml`）」一键重置按钮（`weave-cache-preserve-prefix-clear`），保持 `touched` 提交门控以避免无意覆写 `cordis.patch.yml` 继承值（含 [client-progress.mjs](test/client-progress.mjs) 与 [bili-migration-e2e.mjs](test/bili-migration-e2e.mjs) 热切换 E2E 回归测试）。
- **工程验证与多版本宿主基线（`npm run check` / `npm test` / `npm run test:host`）**：
  - `npm run check`（`405` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,799` 项通过，0 失败**）与真实 DSH **`0.2.2-rc.5`、`0.2.3-alpha.4`** 宿主运行时 `npm run test:host`（均达成 **`140` 套、`1,934` 项通过，0 失败**；`0.2.2-rc.1` 亦已在同源码基线 `9f5d7e4` 通过 **`140` 套、`1,934` 项**）全部通过；打包与 npm / GitHub Release 分发由 [release.yml](.github/workflows/release.yml) 在 `v0.8.6` 标签自动执行校验与发布。

## [0.8.5] - 2026-12-07

- **修复普通 `/compact` 触发续传波次兜底时越界吞并保护尾部及二次普通 `/compact` 滚转问题（[#38](https://github.com/NightFrost42/dsh-compaction-weave/issues/38)，感谢 `@MianBAIXP` 补充完整 `surfaceOp` 重放链；[continuation.js](lib/continuation.js)、[parallel-fold.js](lib/engine/parallel-fold.js)）**：
  - 在 [`selectContinuationRange`](lib/continuation.js) 支持可选 `options.endSeq` 上界截断与 `toolPairingBalancedAfter` 校验，并将 `endSeq` 经 [`runContinuationWaves`](lib/engine/parallel-fold.js) 与 [`selectContinuationWaveForSession`](lib/engine/parallel-fold.js) 透传至 `selectContinuationWave` 与异常兜底的 `selectContinuationRange`；多波次循环在 `endSeq` 已被折叠后立即终止，绝不回退 `nodes.at(-1)`；
  - 在 [`handleManualBatchError`](lib/engine/parallel-fold.js) 为带保留尾部的有界批次（普通 `/compact`、`explicitRange` / `resumableJob`、或 `baseRetain > 0`）限定仅当 `state.pending` 仍有活跃节点时才发起以 `endSeq = state.pending.at(-1)` 封顶的续传波次，同时保持 `/compact --all`（`fullFold: true`）的全表面续传语义不变；
  - 在 [`prepareManualCompactionSetup`](lib/engine/parallel-fold.js) 为普通手动 `/compact`（`isPlainManual && !fullFold`）排除自动 `hasContinuation(session)` 滚转分支，保证前次有界续传提交 `continuation: true` 检查点后再次执行普通 `/compact` 依然严格保留 `manualRetain` 尾部，且 `/compact resume` 续传兜底同步受 `remainingSeqs.at(-1)` 边界保护（含 [v081-w2b-manual-retain-and-index-order.mjs](test/v081-w2b-manual-retain-and-index-order.mjs) 新增 4 组 `#38` 回归用例）。
- **工程验证与三版本宿主基线（`npm run check` / `npm test` / `npm run test:host`）**：
  - `npm run check`（`405` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,791` 项通过，0 失败**）与真实 DSH **`0.2.2-rc.1`、`0.2.2-rc.5`、`0.2.3-alpha.4`** 三套宿主运行时 `npm run test:host`（均达成 **`140` 套、`1,926` 项通过，0 失败**）全部通过；打包与 npm / GitHub Release 分发由 [release.yml](.github/workflows/release.yml) 在 `v0.8.5` 标签自动执行校验与发布。

## [0.8.4] - 2026-12-07

- **UI 备份提示条持久化关闭与完成态 Token 展示优化（[client.js](lib/client.js)、[span-commit.js](lib/engine/span-commit.js)）**：
  - 按 `sessionId` 将已点击 `×` 关闭的「恢复备份」提示条 key 持久化写入 `localStorage`（key `dsh-compaction-weave:dismissed-backup-keys:v1`，上限 `128` 条且附带 `try/catch` 安全降级），重进同一会话不再重复弹出，新备份生成导致 key 变化后自动重新显示（不删除磁盘备份）；
  - 优化完成态 `tokenDelta` 展示：压缩前后数值相等时直接显示单值，发生微小降幅被整 `k` 四舍五入吞掉时自动提升显示精度（避免 `804k → 804k` 错觉）；
  - 在 [`finalizeCommittedSpan`](lib/engine/span-commit.js) 将 `_lastTotal` 与进度条 `currentTokens` 对齐 `_effectiveMeasurement` 有效容量视图（同时保留诊断原始 `gross` 与 `result.afterTokens`）。
- **DSH `0.2.2-rc.*` 与 `0.2.3-alpha.4` 全量双兼容适配（[transaction-host.js](lib/transaction-host.js)、[transaction.js](lib/transaction.js)、[index.js](lib/index.js)、[reference-policy.js](lib/reference-policy.js)）**：
  - 事务引擎（`StockTransactionAdapter`）同时支持 `0.2.2-rc.*`（`@deepseek-ai/dsh-session` / `Session.create`）与 `0.2.3-alpha.4` 拆分架构（`@deepseek-ai/dsh-session-store` / `Session.fromData` + `session.data`），并将 `HOST_FINGERPRINTS.session.commit` 与 `HOST_NORMALIZED_FINGERPRINTS.session.commit` 升级为双版本指纹数组，覆盖 `strictHostFingerprints: false/true`；
  - 兼容 Cordis `4.2.0-alpha.3` 可选 `['connection', 'connection.authentication']` 注入与收紧后的 `dsh-host-webserver` 鉴权：通过 `resolveSummaryRpcAuthPolicy` 拒绝 `cross-site`/`cross-origin` 请求，仅当有效 `x-weave-rpc-token` 与回环 `remoteAddress` 同时成立时才放行进入内层守卫；
  - 在 [`REFERENCE_CONTEXT_KINDS`](lib/reference-policy.js) 增补 `0.2.3-alpha.4` 已核验的一方非用户 `source.kind`（`'action-cards'`、`'plugin-reference'`、`'todo-reminder'`），同时严格保留真实人类 `'im'`、`'retry'` 与 `'user-question-reply'` 为用户消息；
  - 新增双版本测试垫片 [dsh-session-compat.mjs](test/helpers/dsh-session-compat.mjs) 并完成全部集成与回归测试双版本适配（含 [v070-compat-31-28-alpha2.mjs](test/v070-compat-31-28-alpha2.mjs) 新增 `dsh-0.2.3-alpha4-*` 回归用例）。
- **工程验证与三版本宿主基线（`npm run check` / `npm test` / `npm run test:host`）**：
  - `npm run check`（`405` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,787` 项通过，0 失败**）与真实 DSH **`0.2.2-rc.1`、`0.2.2-rc.5`、`0.2.3-alpha.4`** 三套宿主运行时 `npm run test:host`（均达成 **`140` 套、`1,922` 项通过，0 失败**）全部通过；打包与 npm / GitHub Release 分发由 [release.yml](.github/workflows/release.yml) 在 `v0.8.4` 标签自动执行校验与发布。

## [0.8.3] - 2026-12-07

- **修复压缩遮蔽宿主 `usage` 锚点后导致的预算/超限重试 Catch-22 死锁（[PR #50](https://github.com/NightFrost42/dsh-compaction-weave/pull/50)，感谢 `@a1286743184`；[routing-budget.js](lib/engine/routing-budget.js)、[engine.js](lib/engine.js)、[resumable.js](lib/engine/resumable.js)、[stage-trace.js](lib/stage-trace.js)）**：
  - 在 [`resolveEffectiveCapacityMeasurement`](lib/engine/routing-budget.js) 补入严格保守重锚：仅当 `baseline.kind === 'usage'`、`surfaceDeltaTokens < 0`（严格负值缩容）、锚点 `usageAnchorSeq` 已不在 `surfaceNodes` 且 `rebasedBaseTotal < grossTotalTokens` 时，才按实时 `surfaceTokens` + `estimateHeaderSystemTokens`（无 `system/message` 节点时兜底）+ `estimateToolDefinitionsTokens` 重新基线化 `effectiveTotalTokens`（仍保留活跃 BPE 漂移校准与前序推理扣减）；原始 `gross` 账本保持不变，新 `assistant/message` 落地后自动回归 `gross` 模式；
  - 在 [`WeaveCompactionEngine`](lib/engine.js) 的 `_effectiveMeasurement`（覆盖 `preMeasure`、`pressure-wall` 与 `context-overflow` 的 `tryOverflowSnip`/`afterMeasure` 重试判定）及 [`allowPausedBelowThreshold`](lib/engine/resumable.js) 统一接入有效容量视图，并在 [`stage-trace.js`](lib/stage-trace.js) `SAFE_COUNT_KEYS` 白名单补入 `staleAnchorRebasedTokens`（含 [v080-b2-reasoning-metering.mjs](test/v080-b2-reasoning-metering.mjs) `case-6`–`case-12` 回归用例）。
- **工程验证与发布收口（`npm run check` / `npm test` / `npm run test:host`）**：
  - `npm run check`（`404` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,779` 项通过，0 失败**）与 `npm run test:host`（实测 DSH `0.2.2-rc.1` 宿主运行时，**`140` 套、`1,914` 项通过，0 失败**）全部通过；打包与 npm / GitHub Release 分发由 [release.yml](.github/workflows/release.yml) 在 `v0.8.3` 标签自动执行校验与发布。

## [0.8.2] - 2026-12-06

- **v2 单次调用 ASCII 槽位填块协议（根治 `#48` / `#45` 弱模型标题漂移，[prompt.js](lib/prompt.js)、[validate.js](lib/validate.js)、[summary.js](lib/summary.js)；感谢 `@soberkeen` 与 `@MemoryComposer79461` 反馈与样本）**：
  - 将摘要模型输出协议升级为 `<weave_s1>...</weave_s1>`、`<weave_s2>...</weave_s2>`、`<weave_s3>...</weave_s3>` 3 个纯 ASCII 槽位标签，第 4 节（`Verbatim User Anchors` / `近期关键原话锚点`）不再要求模型生成而由引擎在 [`compileCheckpointSlots`](lib/validate.js) 中按请求语言确定性拼装标准 `## 1.`–`## 4.` v2 Markdown（下游检查点与二级压缩契约保持 100% 不变）；
  - 解析器 [`compileCheckpointSlots`](lib/validate.js) 支持围栏感知（代码围栏内标签不误切）、弱模型漏写 `</weave_s1>`/`</weave_s2>` 在下一槽起始标签处自动闭合及 `</weave_s3>` 截到 EOF 容错、槽内重复首行 `## 1..3` 去重与自动语言中英文判定；缺槽/重复/乱序/全空严格不拼装并透出识别到的槽位号，`detectForeignBiliSummaryOutput` 仍优先报错；
  - 完全保留旧 `## 1..4` Markdown 与单键 JSON 解析作为零开关兼容回退，并在 `V2_SECTION_TITLE_VARIANTS` 补入 `#48` 实测变体（`Active Constraints and Red Lines` / `Active Constraints and Hard Rules`、`决策、遗留问题与下一步` / `关键决策、遗留问题与下一步`、`逐字用户锚点`）。
- **修复 Issue `#48` `provenance` 口语授权虚词误报与提权动词支持（audit/provenance.js）**：
  - 在 `stripGrantBoilerplate` 剥离无实义前导口语连接词（`自己|自行|亲自|之后|后`）与句尾语气助词（`的|了|吧|呀|啊`），在 `approvalTargetsMatch` 对正例声明有条件剥离纯完成态后缀（`成功|完成|完毕`），解决 `"你可以自己提权的"` → `"用户授权后提权成功。"` / `"用户已授权提权。"` 误报；同步引入独立提权提议/显式祈使识别（排除`"发现提权漏洞"`等纯观察陈述避免绕过）与 `elevate` 动词族，强制要求声明动作族被授权覆盖并阻止具名对象退化宽化（如 `"你可以删除旧备份"` → `"用户已授权删除旧备份并提权成功。"`、`"可以发布插件 A"` → `"用户已同意发布。"` / `"用户已同意发布完成。"` 均保持 100% 强拦截）。
- **修复 Issue `#46` `CONTINUATION_TOO_LARGE` 算术预算不可行可观测与文案拆分（[engine/fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.2/lib/engine/fallback-guards.js)、[continuation.js](lib/continuation.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)；感谢 `@GarrisonDivision`）**：
  - 在 `budget-arith-exhausted` 抛错点挂载 `throwSite` 与 5 项预算数字 `{ retainedTokens, reductionTarget, available, thresholdTokens, archivedTokens }`（保留有符号负值 `available`，如 `-121667`），并在 `continuation-preflight-budget` 抛错点挂载 `throwSite`；
  - 将此类算术/预检拦截在顶层诊断字段与尝试行 `failureKind` 中均归类为 `local-storage-or-budget`（零模型调用同样生效，不再误标 `content-validation`），并在 `failureExplanation` 明确解释“受保留上下文与目标降幅的算术预算不足，尚未发起本块摘要请求”、部分已提交块保护提示及调小 `minimumReductionRatio` / `retainRatio` 引导。
- **完善 Issue `#47` 第三方通道示例与 `0.4.x → 0.8.x` 迁移文档（[configuration.md](docs/configuration.md)、[configuration.en.md](docs/en/configuration.md)、[ai-reference.md](docs/ai-reference.md)；感谢 `@qqGit-0528`）**：
  - 补充 `dsh-mnemon` 与 `plugin:hindsight` `extraReferenceSourceKinds` 示例及 `0.4.x → 0.8.x` 升级说明。
- **工程验证与发布收口（`npm run check` / `npm test` / `npm run test:host` / `npm run pack:release`）**：
  - `npm run check`（`404` 源文件 / `93` 非客户端 ESM 模块 `0` 环 DAG / bundle SHA-256 同步）、`npm test`（**`131` 套、`1,772` 项通过，0 失败**，含新增 [v082-slots-and-issues-46-48.mjs](test/v082-slots-and-issues-46-48.mjs)）、`npm run test:host`（**`140` 套、`1,907` 项通过，0 失败**）及 `npm run pack:release`（`215` 运行文件 / `404` 源文件）全部通过。

## [0.8.1] - 2026-12-05

- **同轮回查保护、`hardWallTokens` 倒挂修复与 `history_search` 时间序精度分层（[microcompact.js](lib/microcompact.js)、[history-search.js](lib/history-search.js)、[history.js](lib/history.js)、[routing-budget.js](lib/engine/routing-budget.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.1/lib/engine/fallback-guards.js)）**：
  - **Stage-1 本轮回查保护与 `hardWallTokens` 修正（[microcompact.js](lib/microcompact.js)）**：`estimateStage1Sweep` Pass 1 跳过当前活跃 `openTurn` 内回查结果（`history_list` / `history_search` / `history_read`）；修正 `hardWallTokens = floor(messageBudgetTokens * 0.92)` 在高阈值/大输出预留工况（如 `100K / 16384 / 0.80` 时 `76,926 < thresholdTokens 80,000`）倒挂问题，当 `hardWallTokens <= thresholdTokens` 时上移至阈值与 `messageBudgetTokens` 之间安全线（`81,808`），并当 Stage-2 存在实质可压前序历史时禁止 Pass 2 抢先掩码本轮唯一或最新未读回查结果；
  - **`history_search` 时间序排序与两档精度分层（[history-search.js](lib/history-search.js)、[history.js](lib/history.js)、[tools.js](lib/tools.js)、[client.js](lib/client.js)）**：`history_search` 新增 `order: 'chronological'`（按 `seq` 升序）与精确去重总命中数 `totalMatches`；主索引 `CompactBM25FIndex.search` 与流式路径 `prepareStreamingSpanCandidate` / `CompactionArchive.search` 实施精确命中与部分词噪声分层——存在精确命中时不混入低重叠 `bm25Candidates` 挤占前排 `seq` 槽位，无精确命中时施加多面覆盖/高分精度护栏，流式跨段淘汰优先保留含精确命中的段落；
  - **单向有界 BPE 漂移校准与小窗/不可切分突发收口（[routing-budget.js](lib/engine/routing-budget.js)、[cache-policy.js](lib/cache-policy.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.1/lib/engine/fallback-guards.js)、[validate.js](lib/validate.js)）**：按 `tokenMeter` 对齐工具定义与本地比较分母、扣除官方 DeepSeek 剥离前轮无签名思考占位、小窗门槛保底 `4,000` tokens 并防止包含式 OpenAI `usage.cacheReadTokens` 双重计数；过滤物理不可行的极小局部预算、低于阈值免无留尾 `continuation` 强切、超阈值放开 `protectOpenTurn` 前置锚点、不可切分并发 `openTurn` 工具组由 `tryOpenTurnToolRescue` 保新压旧救援，并接受标题末尾无害括号附注。
- **Issue #36 设置页窗口可视化治理（[client.js](lib/client.js)、[summary-config.js](lib/summary-config.js)、[index.js](lib/index.js)）**：
  - 设置页支持可视化查看锁定窗口与配置 `windowFallback`、`windowProviderMap`（含热保存与脱敏状态回传，严格保持 `client.js` 零顶层 ESM `import`/`export` 与零对话原文泄露）。
- **Issue #38（ADR-038）手动 `/compact` 留尾统一与 `/compact --all`（[command-compact.js](lib/command-compact.js)、[engine.js](lib/engine.js)、[history.js](lib/history.js)）**：
  - 统一普通手动 `/compact` 留尾语义并新增 `/compact --all` 全量压缩开关；归档 `index.jsonl` 补充记录 `firstSurfaceSeq` / `lastSurfaceSeq` 表面边界元数据。
- **L2 摘要调用契约治理：同模型大思考自愈、条件性工具隔离与局部预算遥测（ADR-039 / ADR-040，Issue #39 / Issue #40；感谢 [`@Klektic`](https://github.com/Klektic) 贡献思路与反馈）**：
  - **`SummaryAssembler` 精准计量与流失败遥测（[meter.js](lib/meter.js)、[summary.js](lib/summary.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)）**：合并 `block-end` 思考长度不再重复累计 delta、兼容 `type: 'usage'` 与 `finish.usage` 多别名字段；非取消/非 HTTP 4xx 全失败出口统一挂载 `{ zeroTextReasoning, textChars, reasoningChars, reasoningTokens, attemptedMaxTokens, effectiveReasoningEffort }`，`failure-diagnostics.js` 新增 `reasoningTokens` / `attemptedMaxTokens` 与 `attempts[].effort`，并在中文诊断文案中优先解释零正文长思考耗时问题；
  - **高置信 `reasoningExhausted` 同模型四步自愈 + 1 次单跨度减压兜底（[summary.js](lib/summary.js)、[summary-budget.js](lib/summary-budget.js)、[engine/span-commit.js](lib/engine/span-commit.js)）**：置前于通用重试（保留既有非零思考/普通截断 `8192→16384→32768` 不变），组合降思考、先定输出上限再按真实 `tokenRequestLimit` 派生请求级局部容量校验、活跃流放宽至 `Math.max(timeoutMs, Math.min(360000, timeoutMs * 2))` 并配 60 秒无进展僵死计时与尾部思考刹车提示；60 分钟限容 128 路由缓存仅在校验通过后写入；前台单跨度兜底至多 1 次 `stripUnsignedReasoning: true` `reselect`（不影响 `continuation` / 并发 / 后台记忆）；
  - **条件性轻量工具隔离与局部检查点预算参考（[region.js](lib/region.js)、[summary.js](lib/summary.js)、[summary-budget.js](lib/summary-budget.js)、[engine/span-commit.js](lib/engine/span-commit.js)）**：流完成前拦截未产正文的 `SUMMARY_TOOL_CALL` 并写入 30 分钟违纪路由缓存，按需触发 `rebuildIsolatedInput` 确定性文本化 `tool-call` / `tool/result` 且同步移除 `tools` 与 `toolHistory`，隔离重试不污染 `cacheHealth`；单跨度匹配时在请求尾部 `fixedText` 附加 `localCheckpointBudgetTokens`（不进入分块与 `continuation` 页）。
- **Wave 2D 全仓安全与故障恢复加固（[recovery.js](lib/engine/recovery.js)、[session-backup.js](lib/session-backup.js)、[disk-liveness.js](lib/disk-liveness.js)、audit/clauses.js、[memory-policy.js](lib/memory-policy.js)、[microcompact.js](lib/microcompact.js)、[file-reinject.js](lib/file-reinject.js)、[redact.js](lib/redact.js)）**：
  - 加固事务异常回滚恢复、正则 ReDoS 与 Unicode 边界、多模态历史回放校验与工作区重注入敏感路径隔离。
- **推送前零控制流缺陷收口（Issues [#41–#45](docs/architecture.md)，仅限审计/校验/存储重试/诊断/文档，0 控制流改动）**：
  - **`#42`（ADR-041）**：修复 audit/polarity.js 中文短禁令遇到引号（如 `别写「思」`）提前截断成裸动词及截断伪空靶的边界误判，并保持 `别删→可以删` 等真实极性翻转 `100%` 阻断；
  - **`#45`（ADR-042）**：放宽 [validate.js](lib/validate.js) v2 摘要标题受控同义词归一化（`活动约束和参数`、`已核实的状态和产物` 等），并在 `SUMMARY_STRUCTURE_INVALID` 报错透出实际检测到的 `detectedHeadings` 章节编号/计数；
  - **`#43`（ADR-043）**：[atomic-replace.js](lib/atomic-replace.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 将异步/同步原子替换退避分别强化为 7 步分层退避（`1130ms`）与有界同步退避（`<= 500ms`），补全 Windows `EBUSY` 归类，并在失败遥测透出脱敏相对 `storageTarget`；
  - **`#44`（ADR-044）**：[memory-policy.js](lib/memory-policy.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 为 `MEMORY_SOURCE_UNAVAILABLE` 透出脱敏坐标（`seq`、`sourceKind`、`blockTypes`），零散文泄漏且不弱化记忆完整性校验；
  - **`#41`（ADR-045）**：补充 `minimumReleaseAge=1440` 静默降级版本锁定提示、`surfaceOp: replace` 与原始 JSONL 记账插件契约、轮次间隙 `/compact` 直接 Stage-2 说明及 `reference` 通道/BPE 漂移校准边界说明；新增随包 AI 排障与接入契约文档 [docs/ai-reference.md](docs/ai-reference.md)（同步英文版）并将 [failure-diagnostics.js](lib/failure-diagnostics.js) 中原话锚点说明统一更新为「第 4 节（v2 近期原话锚点）」及 `cordis.patch.yml` / `extraReferencePrefixes` 3 条配置铁律。
- **同源全量双档基准验证与工程测试门禁**：
  - > 说明：以下真机双档基准数据于零控制流等价提交 `b469113` 上采集；其后仅合入上述离线验证的零控制流收口补丁（`#42–#45`）与文档说明（`#41`），未改动任何压缩选区、阈值、Stage-1/2 或检索控制流逻辑。
  - [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench)（同一作者 `NightFrost42` 独立维护的 MIT 开源评测台，运行时原样拉取 13 项 HuggingFace / GitHub 官方公开数据集 + 2 项内置合成校准器）双档严格窗口评测（`b469113` 封版基线）：[**`full` 极限小窗（7 臂 / `390` 自检全过）**](docs/benchmarks/v0.8.1-full-small-window/report.md) 双模型双夺 **#1 ★ Frontier (质量领先)**——GPT **`100.00%` 零失败 / 池化均分 `86.63%` / 保持率 `101.71%` / `R=2.52×` / 总费 `$13.84`（vs `dsh-basic` `ΔAcc +34.64 pp`、成本 `-20.8%`）**，DeepSeek **`99.52%` / 池化均分 `78.12%` / 保持率 `97.29%` / `R=2.95×` / 总费 `$2.14`（vs `dsh-basic` `ΔAcc +28.43 pp`、端到端 `-36.0%`）**；[**`long-100k` 100K 大窗（8 臂 / 70 长链 / `352` 自检全过）**](docs/benchmarks/v0.8.1-long-100k/report.md) 双模型 **`100.00%`（70/70 零失败）`★ Frontier (均衡)`**——GPT **`81.43%` / 保持率 `92.79%` / `R=5.12×` / E2E `406.9 s (-21.1%)` / 总费 `$29.98 (-3.4% vs 裸跑)`**，DeepSeek **`78.43%` / 保持率 `98.76%` / `R=5.23×` / E2E `288.3 s (-49.0%)` / 总费 `$3.72`**；
  - 通过静态拓扑校验（`93` 非客户端 ESM 模块 `0` 环 DAG）与 **130 套离线回归（`1,765` 项）+ 9 套真实 DSH 宿主集成（共 `1,900` 项 100% 通过）**（明细见 [测试记录](docs/testing.md)）。

## [0.8.0] - 2026-12-04

- **v2 紧凑四节检查点与统一编译基座（`A0`/`C`，[checkpoint-compile.js](lib/checkpoint-compile.js)、[prompt.js](lib/prompt.js)、[config.js](lib/config.js)）**：
  - 新增统一检查点编译管线 [checkpoint-compile.js](lib/checkpoint-compile.js) 汇聚全部四条摘要路径，将默认检查点模板由旧 9 节收敛为 **4 节结构化契约**（中文 `## 1. 活跃约束与参数` / `## 2. 已核实状态与产物` / `## 3. 关键决策与下一步` / `## 4. 近期关键原话锚点 [由引擎填充]`；英文对应 `## 1. Active Constraints and Parameters` / `## 2. Verified State and Artifacts` / `## 3. Decisions, Open Issues and Next` / `## 4. Verbatim User Anchors [filled by engine]`），并双向无缝读取/迁移存量 v1 9 节历史检查点；
  - 收紧默认第 4 节近期原话锚点预算（`preserveRecentMessages`: `32 → 4`，`preserveRecentUserTokens`: `4096 → 960`），新增字节硬顶 `DEFAULT_PRESERVE_RECENT_MAX_BYTES = 6144` 与 `DEFAULT_MAX_SINGLE_QUOTE_BYTES = 2304`，显著提升压缩后可用净空（同时兼容显式用户覆盖与 `archiveEnabled: false` 放宽规则）。
- **A1 审计内核瘦身（`-72%+`）、零散文误杀与瞬时原话固定兜底（audit/、audit.js、audit-fallback.js、[memory-policy.js](lib/memory-policy.js)、[tools.js](lib/tools.js)）**：
  - **彻底移除** `lib/audit-verifier.js` 与配置项 `auditSemanticVerifier`（告别多余 LLM 语义二审延迟与费用；旧配置保留兼容静默忽略），同时将自由散文正则启发式大瘦身并归档至 `test/archived-regex/`，仅保留高信噪比确定性机器红线（布尔 `key=val`、CLI `--flag`、精确标量/单位、简短硬禁止项极性、防虚假授权 `[seq N]` 溯源）；同步彻底消除 **Issue #37** 反馈的历史叙述与文件体积快照误报；
  - 引入可控瞬时 `<pinned-source-rules priority="verbatim-user-override">` 兜底直接通过首轮合格覆盖拦截、避免无意义重试，同时严守硬极性反转与未信任/已撤销来源零放行；
  - `history_search` 新增 `queries[]` 批量并行检索支持，配合连续回查防空转尾注；[memory-policy.js](lib/memory-policy.js) 恢复 $O(1)$ 倒排索引与 `./source-refs.js` 的 `sourcePartCoordinates` 真导入，[history.js](lib/history.js) / [snip.js](lib/snip.js) `writeSpan` 正确透传中止与超时异常。
- **`sessionMemoryMode` 默认转正 `'jit'`、滞回 Stage-1 与缓存/计量校准（[session-memory.js](lib/session-memory.js)、[settings-schema.js](lib/settings-schema.js)、[cache-health.js](lib/cache-health.js)、[meter.js](lib/meter.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.8.0/lib/engine/fallback-guards.js)、[summary-budget.js](lib/summary-budget.js)）**：
  - 全局默认与 `balanced` 体验预设同步启用 `sessionMemoryMode: 'jit'`（`sessionMemoryEnabled: true`），采用 **90% 高水位 + 步末只读预热** 并放宽 `DEFAULT_BG_MAX_TOKENS = 8192`（防 DeepSeek 思考吃满吐空）；经 `v080-jit-ab-gate` 配对门禁验证（GPT `B03` `+15.00 pp` / 费用 `-6.01%`、DeepSeek `B05` 同步压缩 `-21.15%`）；
  - Stage-1 升级为滞回清扫策略，支持 `microcompact` cwd 路径去重与独立摘要无签名推理投影；补齐双视图计量与缓存健康校准、`cacheDynamicFallback` 正确解包 `SUMMARY_ALL_FAILED`、`resolveWaveMaxChunkUserMessages` 精准限定 `48` 条用户消息封顶仅触发于 `thresholdTokens > 160000` 大窗迁移场景，并保留 `cache-policy.js` `+400` token 窄选区安全裕度；基于真实 DSH 宿主探针正式裁定 `B2-3`（live `assistant/message` surface 改写）NO-GO。
- **修复 Issue #36：未知窗口 `missing-window` 可观测性、`provider/*` 通配与主目标隔离（[config.js](lib/config.js)、[window.js](lib/window.js)、[summary-budget.js](lib/summary-budget.js)、[routing-budget.js](lib/engine/routing-budget.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)、[command-compact.js](lib/command-compact.js)）**：
  - `windowFallback = 200000` 保持 Fail-Safe 下限不变，`windowProviderMap` 新增严格校验的 **`provider/*` 显式前缀通配**（拒绝 `*`、`*/*`、局部 glob、裸 `provider`），抽出唯一共享 [`lookupProviderWindow`](lib/window.js) 按 **`provider/model` 精确键 > 适配器声明 > `provider/*` > `windowFallback`** 锁定并坚持 `Math.min` 保守安全取小；
  - 将适配器正常返回 `{}` 却缺失窗口字段升格为一等状态 `missing-window`（修正旧文案指向 `cordis.patch.yml`），新增同会话+路由有界去重首次回退日志与 `/compact` 仅回退轻附注，修复 `budgetOnly` 缓存漏传 `windowLookupFailure`，并隔离多目标探测时非主备选目标的诊断污染。
- **单文件自包含 HMR 与双工况 7 臂基准 + 工程测试验证**：
  - 合入 `0.7.2` 单文件 HMR 运行时入口（`bundle-index.mjs` / `bundle-engine.mjs` + `globalThis` 共享状态）与 `160k` 波次封顶；
  - [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) 双工况 `--strict-window` (`high`) 实测全胜：**极限小窗 `full`（15 题库）** 双模型居 **#1 ★ Frontier**，Pooled 保持率 `93.83%`（GPT） / `94.96%`（DeepSeek），较 `v0.7.1` 提升 `+11.2 pp` 且 GPT 压缩耗时 `-53.8%` / 费用 `-28.8%`；**100K 大窗 `long-100k`（12 题库 `70` 长链 / 完整 7 臂含 `billion-context`）** 双模型 **`100.00%` 零失败**，保持率 `98.43%`（GPT） / `98.84%`（DeepSeek Official-Only `99.14%` 全场唯一 ≥70%），端到端快于裸跑 `-4.1% / -5.0%`；
  - 通过全量静态拓扑校验（`93` 非客户端 ESM 模块 `0` 环 DAG）与 **122 套离线回归（`1,704` 项）+ 9 套真实 DSH 宿主集成（共 `1,839` 项 100% 通过）**。

## [0.7.2] - 2026-12-02

- **根治 Issue #35：单文件自包含运行时入口与跨重载共享态（[shared.js](lib/engine/shared.js)、[build-bundles.mjs](scripts/build-bundles.mjs)、[package.json](package.json)、[check.mjs](scripts/check.mjs)、[release.mjs](scripts/release.mjs)）**：
  - 使用仅用于构建期的 `devDependency`（`esbuild`，**零运行时 `dependencies`**）将 `lib/index.js` 与 `lib/engine-entry.js` 分别打包为自包含 ESM 单文件 [bundle-index.mjs](lib/bundle-index.mjs) 与 [bundle-engine.mjs](lib/bundle-engine.mjs)，`package.json` 的 `main` / `.` / `./engine` 指向单文件产物（彻底消除 DSH 插件管理器原地 HMR 升级时的 `./` 子模块新旧混载与 `SyntaxError`）；保留全部 `lib/*.js` 源码用于开发测试，并在 `scripts/check.mjs` 与 `scripts/release.mjs` 强制校验产物体积同步与零相对导入；
  - 将 `activeTransactions`（`Set`）与 `globalBusySessionCounts`（`Map`）托管至 `globalThis[Symbol.for('dsh-compaction-weave.sharedState.v1')]` 单例槽位，保障双入口产物及跨 HMR 重载共享事务锁与会话忙态。
- **修复 Issue #34（1M+ 窗口迁移单块语义封顶）：`planSummaryRange` 波次双上限（[summary-budget.js](lib/summary-budget.js)）**：
  - 导出 `DEFAULT_MAX_WAVE_CHUNK_TOKENS = 160000` 与 `DEFAULT_MAX_WAVE_CHUNK_USER_MESSAGES = 48`，仅当 `boundedWave: true`（并发切分与滚动波次折叠）或显式指定对应选项时生效：在保留至少 1 个完整平衡单元不阻塞（绝不误抛 `COMPACTION_CAPACITY_BLOCKED`）的前提下，将 `planningTokenLimit` 钳制至 `160k` 并以 `48` 条真实用户消息为上限提前切块，防止 `1,000,000` 窗口下 `~815k` 请求预算一口吞入近千条历史约束导致串轮与撞审计红线；普通单段压缩 `boundedWave !== true` 行为 100% 不变。
- **修复 Issue #34（多轮重建保护与大历史迁移文档）：`reconstructDisputedLines` 引用块防误删与多行引用修复（[reconstruct.js](lib/reconstruct.js)、[troubleshooting.md](docs/troubleshooting.md)、[configuration.md](docs/configuration.md)）**：
  - 扫描文本建立 `protectedVerbatimLines` 保护集并跟踪重建块状态，将紧随 `> User source (seq \d+), verbatim:` 之后的连续 `> ` 引用正文行排除在后续 repair pass 可替换候选之外，彻底杜绝后续轮次删掉正文仅剩孤儿标题；同步修复多行 `source.text` 每行补全 `> ` 前缀（剥离首尾空行）；
  - 补充 `README.md` / `README.en.md` 关于从 `0.7.0 / 0.7.1` 升级及单文件运行时入口的提示，并在故障排查/配置文档明确 `auditBlockOnLoss: false` 仅放宽 `coverage`、`> 5M tokens` 超大历史会话可临时关闭 `auditEnabled` 完成迁移后立即恢复 `true`。

## [0.7.1] - 2026-12-02

- **M1 历史回查批量与吞吐封顶（[tools.js](lib/tools.js)、[history.js](lib/history.js)、[history-search.js](lib/history-search.js)）**：
  - `history_read` 新增向后兼容批量参数 `seqs`（上限 8 条、去重保序、跨 span 自动分组并复用解压缓存），共享单份 `HISTORY_SNAPSHOT_WARNING` 头，并支持总字符预算截断与精确定位切片指引；兼容 GPT 严格 Schema 空数组 `seqs: []` 与 `charOffset: 0` / `charLimit: 16000|60000` / `pattern: ""` 默认值；
  - `history_search` 在预算内自动内联短条目（`<= 1200` 字符标注 `[complete entry; no follow-up history_read needed]`）、附带命中行号 `L<n>` 与批量读取提示，减少“先搜再读”二次往返；
  - 收紧 `history_read`（含 `full: true`）默认分页与硬顶：非 `raw` `limit` 默认 `10` / 上限 `40`，`RAW_PAGE_LIMIT = 10`、`RAW_CHAR_BUDGET = 24000`，`onlySeq` 无切片默认 `16000` / `full: true` 上限 `24000` 改为头尾预览+切片引导，杜绝单次倾倒触发二次压缩自爆；同步精简 4 个常驻工具 Schema 至 `2,073` 字符 / `519` DSH tokens。
- **M2 Stage-1 确定性减重与样板去重（[microcompact.js](lib/microcompact.js)、[memory-policy.js](lib/memory-policy.js)、[persisted-output.js](lib/persisted-output.js)）**：
  - `microcompact` Pass A 新增幂等只读查询命令（`git status`/`diff`、`ls`/`find`/`grep`/`rg` 等）安全去重，严格排除非零退出码/报错输出、`hotToolSeqs` 及写状态命令；
  - [memory-policy.js](lib/memory-policy.js) 对完全逐字重复的跨轮样板段落仅保留最新份，同时完整保护所有参数差异约束；
  - M2-1 `exp3` 在线复测完成（`auto/gpt-6.1-sol`，实付 `$0.2283`）：Pure-Flood 准确率 `6/6` vs `6/6`、对抗错例 `0` 误下盘、`0` 破缓存、Token `-69.98%`、费用 `-73.51%`，但 `p95TotalMsDeltaPct = +96.55%`（`33498ms → 65841ms`）未过 `<= 5%` 门禁，按实测门禁拍板为 **NO-GO**，维持 `DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS` 全分类 `32768`。
- **M3 重试 KV 断点保护、`cR=0` 自适应紧凑输入与轻量摘要模型提示（[prompt.js](lib/prompt.js)、[cache-health.js](lib/cache-health.js)、[summary.js](lib/summary.js)、[client.js](lib/client.js)）**：
  - 摘要重试与字数收缩提示改由末条 `user` 消息的独立第 2 个 `{ type: 'text' }` content block 追加，保持第 1 个固定指令块与首轮字节级一致，既保护 KV 前缀缓存断点，又避免连续 `role: 'user'` 触发上游 `400`；
  - 新增内存态带 TTL 的 `lib/cache-health.js` 缓存观测器，仅在同时满足“大输入 `>= 8192` tok + 明确返回数值 `cacheReadTokens`/`cachedInputTokens`（`undefined` 绝不误判）+ 连续 `>= 2` 次 `< 5%` 命中 + 不修改持久化配置”时自动退回紧凑输入；
  - 设置页处于“跟随当前会话模型（`provider === ''`）”时显示独立轻量 `summarizationModel` 推荐提示条。
- **M4 `sessionMemoryMode: 'jit'` 并发协调、双模型 A/B 验证与默认锁定（[session-memory.js](lib/session-memory.js)、[span-commit.js](lib/engine/span-commit.js)）**：
  - 打磨 `'jit'` 前台 `waitForWithin`、短会话零后台调用及前缀增量复用衔接；双模型有界 A/B 实测验证 `short-01` 零额外调用且 DeepSeek `B10`/`B01`/`B03` 均命中 `exact` 复用、延迟降 `97.4%–100%`，但 GPT `B03` 准确率回撤 `-12.50 pp`（`50.0%` vs `62.5%`）且 `B10` 未能在 30s 内复用、费用 `+6.28%`，判定 **NO-GO**，默认 `sessionMemoryMode` 维持 `'off'`。
- **M5 社区高频高价值项收口**：
  - **Issue #27**：新增工作区相对排除列表 `postCompactReinjectExcludeGlobs`（默认 `[]`，上限 `64` 条 / `256` 字符，严格线性 $O(N \cdot M)$ 无 ReDoS 段级通配符匹配）与精确工作区根路径覆写开关 `postCompactReinjectWorkspaceOverrides`（默认 `{}`，`Record<string, boolean>`，上限 `64` 条 / `512` 字符，支持 Windows 大小写不敏感、正反斜杠与 `realpath` 规范路径匹配，热生效并挂载至设置页文本框；[file-reinject.js](lib/file-reinject.js)、[settings-schema.js](lib/settings-schema.js)、[config.js](lib/config.js)、[summary-config.js](lib/summary-config.js)、[client.js](lib/client.js)）；
  - **Issue #30**：在 audit/compaction.js 新增严格词法护栏豁免同一消息内紧邻口语负向自修正残句（`isColloquialNegativeSelfCorrectionFragment`），经对抗单测验证绝不漏判 `别删`/`不要推送`/`别删除主库`/`不要修改密码` 等真实短动宾禁令；
  - **Issue #26（P2-4）**：[parallel-fold.js](lib/engine/parallel-fold.js) 针对无 `focus` 且无缩减空间的极简历史实现 0 模型调用快返 `NOTHING_TO_COMPACT`（不记入熔断计数）；
  - **Issue #28**：[failure-diagnostics.js](lib/failure-diagnostics.js) 在 `COMPACTION_CAPACITY_BLOCKED` 中追加 `retainedTailTokens > retainTokens * 1.5` 的偏差倍数与减重建议。
- **M6 超大会话稳定性、路径缓存与审计细项精修**：
  - [file-reinject.js](lib/file-reinject.js) 与 [disk-liveness.js](lib/disk-liveness.js) 引入单次调用局部路径解析缓存（保留真正读盘前的 `realpathSync` TOCTOU 逃逸复验）；
  - [storage-path.js](lib/storage-path.js)、[summary-budget.js](lib/summary-budget.js) 与 [span-commit.js](lib/engine/span-commit.js) 新增 `ARCHIVE_PLANNING_BYTES`（`24 MiB`）归档预切分及摘要前 `32 MiB` 预检失败保护（`ARCHIVE_FAILED`）；
  - [shared.js](lib/engine/shared.js)、[index.js](lib/index.js)、[migration.js](lib/engine/migration.js) 与 [resumable.js](lib/engine/resumable.js) 补齐跨引擎全局会话忙态守卫（`GlobalBackedBusySet`）、`runMaintenance` 占用意向归一化为 `busy`，以及长循环事件循环让渡；同步完成 audit/clauses.js、audit/numeric.js 与 audit/compaction.js 3 项审计细修。
- **M7 结构化零正文压缩遥测与回归门禁**：
  - [stage-trace.js](lib/stage-trace.js)、[span-commit.js](lib/engine/span-commit.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.7.1/lib/engine/fallback-guards.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[summary-budget.js](lib/summary-budget.js)、[failure-diagnostics.js](lib/failure-diagnostics.js)、[engine.js](lib/engine.js) 与 [command-compact.js](lib/command-compact.js) 记录并严格按白名单净化无正文遥测字段（`beforeTokens` / `afterTokens` / `compressionRatio`、`checkpointBreakdownBytes`、`stagePath`、`summaryInputMode`、`auditRejectCount`、`auditFallbackUsed`），同步写入内存态 `compactionTelemetry`、诊断包 JSON `measurements.telemetry` 以及 `/compact` / `/compact <focus>` 成功回执文本；新增 [v071-efficiency-and-tools.mjs](test/v071-efficiency-and-tools.mjs) 与 [v071-community-and-scale.mjs](test/v071-community-and-scale.mjs)（`112` 套 / `1,697` 项全通过）。
- **Issue #34 结构化审计减法与归因/入口修复**：
  - audit/numeric.js 与 audit/clauses.js 过滤 ISO 日期与明确日期区间、Markdown 状态表及首列序号，先去噪再匹配紧邻参数赋值键与括号内代码表达式，剔除无指令语义的纯文件名体积快照；
  - audit/compaction.js 为超集极性合并检查补齐 `isInstructionLine(line)` 守卫；
  - [summary.js](lib/summary.js)、[audit-reject.js](lib/audit-reject.js)、[failure-diagnostics.js](lib/failure-diagnostics.js) 与引擎/续传调用链拆出单次尝试 `attemptFallbackSkippedReason` 避免终局聚合原因回溯串台，并区分 `CONSTRAINT_LOST` 非 `coverage` 冲突（`value`/`condition` 等）的排查引导（明确 `auditBlockOnLoss: false` 仅放宽覆盖率漏写）；
  - [index.js](lib/index.js) 为 `readEntryName(listenerThis, raw, resolved)` 增加 7 路安全探测与清洗，消除运行期 `"entry": "unknown-entry"` 占位。
- **路线 A：4 项带护栏纯结构审计修复 + 严格 Fail-Closed Stage-B 冲突微裁判（audit/polarity.js、audit/compaction.js、audit/clauses.js、audit/numeric.js、[memory-policy.js](lib/memory-policy.js)、`lib/audit-verifier.js`）**：
  - **键空间确定性 Last-Write-Wins 覆盖**：在满足“无条件无例外、非问句非过去叙述、有效指令/显式赋值、严格 Scope 支配（局部/条件/过去时绝不覆盖全局）、单一无歧义新值” 5 条护栏时，仅精准忽略旧句被合法覆盖的布尔开关 / `--flag` 键（同句未覆盖兄弟键如 `forbidDropTable=true` 仍 100% 强制拦截），并在 [memory-policy.js](lib/memory-policy.js) `revises()` 同步独立单开关覆盖；
  - **极性 `enclosingSentence` 整句自洽**：为 `reason === 'polarity'` 补齐整句自洽复验，消除逗号切分丢否定词误杀，同时 100% 保留多句反转硬拦截；
  - **合并 bullet Peer 数字归属校验**：当本句全数字完整存活且无区间方向反转时，若多出数字均归属其他活跃同作用域且具实质非数字主题重叠（防串数）的约束句，判为合法合并；
  - **CLI Flag 极性精准双修**：在 `conflictForPair` 中将 CLI flag 冲突检查收拢至 `isInstructionLine` 护卫内、`extractCliFlags` 排除紧跟在 `--flag` 之后且无禁用声明的实测失败描述（如 `did not advance`），并在 `hasRequirementNumericCue` 弱能力/猜想情态下剥离行内反引号 `--flag=val`；
  - **Stage-B 轻量冲突微裁判**：新增 `lib/audit-verifier.js`（配置项 `auditSemanticVerifier`，默认 `true`，热生效），仅在 `reconstruct` 未产出合格摘要后对 `1–3` 条纯 `condition` / `value`（排除所有非百分号差别的硬数值篡改）冲突发起防注入 Fail-Closed JSON 复核（每次尝试至多 `1` 次、单次压缩至多 `2` 次、`maxTokens: 384`、独立短超时且不计入 `summaryAttempts`/`streamDispatches`），`hard_provenance`、极性、覆盖率、硬数值篡改、区间/关系/例外与进度/结构校验**永不进入微裁判**；新增 [v071-audit-architecture.mjs](test/v071-audit-architecture.mjs)。
- **回合级连续回查防死循环护栏与重复短路（[tools.js](lib/tools.js)、[region.js](lib/region.js)）**：
  - 在 `registerHistoryTools()` 接入纯内存 `256` 会话 LRU 追踪器 `createTurnRecallTracker()`（零落盘、零配置、零膨胀常驻 `HISTORY_TOOLS` Schema）：按 `turnKey` 与 `replaceGeneration` 归档版本做同回合完全重复调用即时短路；按**连续**无其他业务工具穿插的 `history_*` 连击计数（第 `1–2` 次静默，第 `3–4` 次附 `Recall budget note` 并隐藏翻页 `Tip`，第 `5+` 次首尾附软收敛护栏 `Recall loop guard` 保留最终精准 `history_read` 出口，绝不硬阻断）；无命中提示仅在全归档完整可读时引导直接作答，[region.js](lib/region.js) 检查点归档指针补充停止准则。
- **全量 4 臂双模型开放基准评测与收尾质量加固（[report.md](docs/benchmarks/v0.7.1-full-4arm/report.md)、[summary.json](docs/benchmarks/v0.7.1-full-4arm/summary.json)、[testing.md](docs/testing.md)）**：
  - 补齐 `B05` `INCOMPLETE: max-tokens` 思考饿死变参重试与 L6 可恢复衔接（[meter.js](lib/meter.js)、[summary.js](lib/summary.js)、[routing-budget.js](lib/engine/routing-budget.js)、[parallel-fold.js](lib/engine/parallel-fold.js)）、动词布尔开关 LWW 与复合句混合极性精确匹配护栏（audit/polarity.js、audit/normalize.js）、历史日期头与多轮回放日期锚定保护（[date-grounding.js](lib/date-grounding.js)）以及并发回查原子计数与工具描述止损引导（[tools.js](lib/tools.js)、[history.js](lib/history.js)）；
  - 在独立开源评测库 [**agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) 完成 `compaction-weave v0.7.1` vs `dsh-basic` vs `billion-context 0.1.218` vs `uncompressed` 全量 4 臂双模型基准评测（`12` 题库 `48` 道 `curated` 任务、`168` 项前置自检与只读 `replay-verify` 100% 一致）：双模型均居 **#1 ★ Frontier (质量领先)** 且保持 **`100.00%`** 零失败完成率（GPT-6.1 Sol Pooled 保持率 `100.37%` / Official-Only `100.39%`、`+3.99 pp` vs `dsh-basic`、`B05` 唯一救活 `1/3`；DeepSeek-V4.1-Flash Pooled 保持率 `109.37%` / Official-Only `110.00%`、`+11.17 pp` 与 `5W-6T-0L` vs `dsh-basic`、`B06` `2/2 = 100%` 救活），全量离线回归 `113` 套 / `1,719` 项通过（0 失败）。

## [0.7.0] - 2026-11-29

- **Phase 0：真实流级计费记账、原因码可观测性与按区间作用域失效**：
  - [summary.js](lib/summary.js) 将 `options.beforeRequest` 下沉对齐至真实 `ctx.llm.stream(stepOptions)` 分发循环层级（并精确传递 `requestStarted` / `streamStep`），封堵 `UNSUPPORTED_REASONING_EFFORT` 降级时仅记账 1 次却实际发出 2 次底层流的漏洞，确保任何推理强度回退均受单周期真实流次数硬上限约束；
  - [stage-trace.js](lib/stage-trace.js) 结合 [cache-policy.js](lib/cache-policy.js)、[session-memory.js](lib/session-memory.js)、[parallel-fold.js](lib/engine/parallel-fold.js) 与 [fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.7.0/lib/engine/fallback-guards.js)，复用内存态 `onEvent` 通道记录脱敏后的结构化原因码（如 `checkpoint-cap` / `insufficient-saving` / `retired-prefix` / `unbalanced` / `continuation-envelope`、`stage1-sufficient` / `below-high-water` / `jit-trigger-blocked` / `pending-input`、`full-active` / `shrunk-active` / `no-active` / `bare` 等），不新增落盘文件、不泄露正文；
  - 统一 [session-memory.js](lib/session-memory.js)（后台完成提交与前台 `waitForWithin`）及 [routing-budget.js](lib/engine/routing-budget.js) 尾部落盘触发点三条路径的按 `coveredSeqs` / `coveredThroughSeq` 作用域失效逻辑：严格不相交的纯尾部追加/下盘保留在途及已预热候选，碰触区间、`reset`/`restore` 或未知范围则立即失效，失效绝不重置当前周期计费计数 `callsUsed`，且消费前仍重验 `sourceHash`、区间连续性、工具配对、策略指纹与跨代 `retired` 约束。
- **Phase 1 & P0 收口：确定性体验核心升级与 `tools.js` 严格 Schema 兼容修复**：
  - 统一 [tool-preview.js](lib/tool-preview.js) 与 [tools.js](lib/tools.js) 的 1-based 物理 `[L#]` 行号坐标系（支持代码自带行号旁标注 `(src:N)` 及多文本块 `computeBlockLineOffsets` 对齐），并在 `history_read`（带 `seq`）中新增行切片（`lineStart`/`lineEnd`）与字面子串过滤（`pattern`，`toLowerCase().includes()` 无 ReDoS、`±2` 行上下文聚簇、超长单行/响应严格封顶），在进入 `JSON.stringify` 分块前直达可读片段，并在所有折叠存根中引导使用；
  - 修复 [tools.js](lib/tools.js) 对 GPT 严格 JSON Schema 自动填充默认可选字段（`charOffset: 0`、`charLimit: 60000`、`raw: false`、`pattern: ""`）的四处同源兼容边界（取消误报切片参数互斥、单 `seq <= 60 KiB` 防误切 JSON 分页、在切片/`attachmentId`/`compactionId` 翻页分支统一将 `pattern: ""` 视同省略，同时保留显式 `raw: true`/`charOffset > 0`/`charLimit < 60000` 冲突拦截）；
  - [tool-preview.js](lib/tool-preview.js) 新增 Tier-Test（jest/vitest/mocha/node:test/tap/pytest/go/cargo，支持保留 DSH `isError: false` 末尾 `[exit code: N]` 并优先护送异常诊断行，绝不将 `[exit code: 0]` 当作成功证明）与 Tier-Build（编译汇总 + 跳过 lockfile 仅按 `[L#]` 索引 diff）；
  - [proactive.js](lib/proactive.js) 收紧 `context_compact` 仅限安全增量区间（`strictIncremental`），无合法增量范围时清晰跳过且不静默升级为全历史重写或启动 `continuation`；
  - 经纯叶子 SSOT [settings-schema.js](lib/settings-schema.js) 在 [client.js](lib/client.js) 顶部提供 3 档热保存体验预设（`balanced` 推荐、`cost-control`、`fast-long`；绝不改写摘要路由与审计红线）及同步压缩超 `12s` 温和一次性临门预热提示；顺带修复 [span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js) 与 [session-memory.js](lib/session-memory.js) 缺失 `cachePreservePrefix !== false` 检查的细节。
- **Phase 2–3：按实证锁定默认配置与干净打包收口**：
  - **实验 1（单 span 动态 Checkpoint 估价）→ 转默认 `true`**：在 [cache-policy.js](lib/cache-policy.js) 与 [fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.7.0/lib/engine/fallback-guards.js) 为非 continuation 单段自动压缩引入动态估价（`DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE = true`）与局部预算校验/回退出口；80 条离线轨迹净保留前缀 `+368.03%`、净计费 token `-5.21%`、`0/32` 额外回退；`deepseek/deepseek-flash` × `auto/gpt-6.1-sol` 共 12 对实测命中 `12/12` 保前缀、`0/12` 额外回退、`48/48` 零准确率退化、含预热总费 `-3.57%`（压缩+续问净费 `-6.77%`）、p95 TTFT `-30.77%`、p95 总耗时 `-8.32%`；
  - **实验 2（Opt-In `sessionMemoryMode`）→ 默认锁定 `'off'`**（无损迁移 `false → 'off'`、`true → 'continuous'`）：`jit` 模式仅限 `idle`/`turn/end`、高水位 `>=85%`、Stage-1 短路零调用与严格每周期 `<=1` 次真实流派发上限，80 条离线连续工作流同步阻塞 p95 降 `89.89%`，供主动选用 `fast-long` 或 `jit` 的用户零浪费开启；
  - **实验 3（`persisted-output` 分类尾部溢出阈值）→ 保守维持全分类默认 `32768`**：在 [persisted-output.js](lib/persisted-output.js) 实现零误判分类器（`error-or-failure` 识别 DSH `isError: false` 非零 `[exit code: N]` 与异常特征，`code`、`unknown` 严守 `32768`）并保留 `categoryThresholds` 显式接口；因经 `tools.js` 修复后复测 6 组 GPT Pure-Flood 虽达成 `6/6` 准确率与 `-64.04%` 费用，但中段回查引发多轮工具往返使 p95 总耗时从 `3,147 ms` 升至 `14,326 ms`（`+355.23%`），按既定验收门槛不满足延迟约束，`v0.7.0` 将三类纯刷屏默认阈值继续锁定在 `32768` 并纳入 `v0.8.0` 观察池；
  - **工程与打包洁净**：[scripts/files.mjs](scripts/files.mjs) 与 [scripts/check.mjs](scripts/check.mjs) 收紧显式发布脚本白名单，严格排除 `scripts/phase2-v070-experiments.mjs`、`scripts/acon-prompt-eval.mjs`、`.local/` 与临时产物。
- **发布前 P0/P1 真实场景收口与小窗口适配**：
  - **5 项审计假阳性根治（零削弱安全红线）**：normalize.js 折叠 Markdown 转义下划线 `\_`、引入跨行大括号/缩进代码/注释屏蔽 `stripCodeAndCommentBlocks()`（保护顶格 YAML/`key: value`、`timeout: 30s` 及未闭合评论外规则）与单行代码语句跳过 `isSingleLineCodeStatement()`；numeric.js 剔除行首编号前缀 `0: `/`L10: `（不误伤 `1: 2` / `16: 9` / `12:30` / `port: 8080`）；clauses.js、polarity.js、compaction.js 与 [continuation.js](lib/continuation.js) 新增 `PROHIBIT_CUE_RE` 与 `禁用` 对齐、英文过去叙事 `when` 与让步 `even if`/`only if` 识别、有界中文数字阈值等价、多因子复合子句同区间对比及必要性条件替换匹配，同时严格保持 audit-fallback.js 与 provenance.js 红线不变；
  - **`EMPTY_SUMMARY` 重试推理强度自动降档**：[summary.js](lib/summary.js) 新增 `applyEmptySummaryEffortDowngrade`（`high/xhigh/max/medium -> low -> minimal -> none`）并严格经每步 `beforeRequest`/`afterRequest` 按真实 `ctx.llm.stream` 分发计账；
  - **小窗口自适应压缩率瘦身（R1/R2/R3，`200K` 大窗口与显式配置原样保留）**：[config.js](lib/config.js) 与 [memory-policy.js](lib/memory-policy.js) 按 `max(1536, floor(thresholdTokens * 0.10))` 自适应 `preserveRecentUserTokens` 并在超预算时按 `maxSingleQuoteTokens`（`max(1024, floor(budget * 0.65))`）整条驱逐超大粘贴体（`archiveEnabled: false` 不缩容）；[span-commit.js](lib/engine/span-commit.js) 为小窗口（`thresholdTokens < 65536`）非分片单 span 自适应缩窄 `targetChars` 至 `[2400, 4000]`（`round(shadowedTokens * 0.16)`）；[parallel-fold.js](lib/engine/parallel-fold.js) 与 [file-reinject.js](lib/file-reinject.js) 为小窗口启用 `netFreedBytes * 0.25` 联合尾巴封顶，超限时按整段省略 `workReport`（留归档指针）并逐级收敛 `active-workspace-files`；新增 [test/v070-p0-audit-realworld.mjs](test/v070-p0-audit-realworld.mjs)。
- **发版前二轮精修（清零 17 次容量/误杀阻断与 B02 延迟回退）**：
  - **覆盖窗口与 R1 驱逐统一对齐（Fix 1）**：在 [region.js](lib/region.js) 令 `recentWindow` 与 `directWindow` 传入统一的 `effectivePreserveTokens` 与 `maxSingleQuoteTokens`（剔除已被 R1 驱逐的超长单条粘贴 `evictedOversizedSeqs` 并修复空窗口兜底不强拉回超大消息，同时保留 `MIN_DIRECT_COVERAGE_TOKENS = 1536` 防显式极小原话配额造成直接跨度审计盲区），并同步贯通 [config.js](lib/config.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.7.0/lib/engine/fallback-guards.js)、[span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[session-memory.js](lib/session-memory.js)、[continuation.js](lib/continuation.js)、[cache-policy.js](lib/cache-policy.js) 与 [summary-budget.js](lib/summary-budget.js)，在保持全部 `active` 消息硬冲突全局强制生效的前提下消除 `reason=coverage` 死锁；
  - **带行号源码、线性控制流与多行诊断日志剥离（Fix 2）**：normalize.js 新增 `unwrapLineNumberGutter()`、`isJsSingleLineControlStatement()` 与 `isStructuredLogLine()`（全线性 $O(n)$ 扫描，无 ReDoS 嵌套回溯），剥离 `1: ...` / `L10| ` 代码行、单行无花括号控制流及连续 `>=3` 行测试/遥测日志块，并完整保留编号自然语言规则（`1: 严禁删除生产库`）与 `key: value`；
  - **未围栏多行 JSON 块剥离与行内反引号例外隔离（Fix 3）**：normalize.js 剥离多行未围栏 JSON 对象/数组（含去重后孤立缩进属性段，引号感知括号配平且不误伤单行 JSON 要求）；clauses.js 在 `exceptionTarget()` / `stripException()` 遮蔽反引号代码片段（消除 ``except: pass`` 误判，保留 ``except `.env` `` 真实例外）；
  - **`<local-command-caveat>` 剥离、`namespace:slug:` 作用域隔离与枚举号去噪（Fix 4）**：[instruction-source.js](lib/instruction-source.js) 过滤 `<local-command-caveat>`；clauses.js 为 `scopesCompatible()` 增加 `namespace:slug:` 隔离与 `conditionParts()` 裸限定词守卫（`EDIT ONLY: ... (only if ...)`）；numeric.js 在 `NON_QUANTITY_NUM_RE` 排除句首及冒号后的 `(1)`/`（1）` 枚举序号（保护 `(14/365)` 等数学计算）；
  - **尾项语义对齐、转义星号与结构重试加固（Fix 5）**：clauses.js 新增 `prohibit-absence`（`严禁出现 TODO` ↔ `无DRAFT_ONLY/待定/TODO`）及英文间接疑问 `isEnglishIndirectQuestionIf`（`wondering if ...`）；normalize.js、numeric.js 与 polarity.js 归一化 `\*` ↔ `*`；[prompt.js](lib/prompt.js) 在 `SUMMARY_STRUCTURE_INVALID` 重试中显式强约束 9 节结构输出；只读核查 `P0-smoke-04` 布尔覆写表述并出于零布尔反转安全考量延后至 `v0.7.1`。
- **发版前 Issue #26 精准收口补丁**：
  - **P1-2 目的状语主句覆盖支持**：compaction.js 接入 `stripPurposeAvoidClause()`（`resolveSafePurposeMain` 护栏确保仅在 `conflicts.length === 0` 且目的分句不含独立数值/缺失作用域或丢条件时放行精简主句，如 `为了避免冲突，请重启服务。` → `重启服务。`，极性反转与带数值目的分句仍严格拦截）；
  - **P1-1 显式作用域覆盖与作用域篡改校验**：compaction.js 在存在显式作用域时要求摘要（或 Section 6 原话）命中同作用域覆盖且不误杀合法并句（`测试环境和生产环境均禁止重启。`）与双条保留（同时校验合并句极性反转与仅排他限定扩域）；将 `测试+生产 → 仅生产` 等漏写场景以 `reason: 'coverage'` 拦截并支持重试耗尽按兜底规则补回，将 `测试 → 生产` / `staging → production` 无同域对等约束的篡改明确拦截为 `reason: 'scope'`；
  - **P0-1 / P1-3 / P2-1 多分块部分提交结构化契约与配置/提示补全**：[parallel-fold.js](lib/engine/parallel-fold.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.7.0/lib/engine/fallback-guards.js)、[engine.js](lib/engine.js)、[manual-error.js](lib/manual-error.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 在已有分块落盘后失败/取消时补齐只读字段 `partialCommit: true`、`committedChunks`、`remainingSeqsCount`、`retryable`、`causeCode`（保留 `cancelled` / `commit` 错误码与续压语义不变），在 [failure-diagnostics.js](lib/failure-diagnostics.js) 为 `CONTINUATION_REQUIREMENTS_TOO_LARGE` 补充可操作调参指引，在 [config.js](lib/config.js) / [index.js](lib/index.js) 启动加载时对越界被钳制的 `continuation*` 参数记录警告日志，并同步中英文 [配置指南](docs/configuration.md)、[原则说明](docs/principles.md) 与 [故障排查](docs/troubleshooting.md)；
  - **P2-5 离线测试去抖动**：放宽 [v060-hardening-regressions.mjs](test/v060-hardening-regressions.mjs) 并发高负载墙钟性能断言阈值（`3000ms` → `15000ms`），并调整 [issue15-hooks-diagnostics-reset.mjs](test/issue15-hooks-diagnostics-reset.mjs) `C3` 篡改字节长度以确定性触发 `STATE_INVALID`（规避 Windows NTFS 时间戳粒度与读缓存命中）。

- **发布前 Issue #31 / #28 治本收口、DSH `0.2.3-alpha.2` 兼容与多引擎互斥声明**：
  - **自带压缩引擎预设自动退让（Issue #31）**：[index.js](lib/index.js) 新增递归检测 `hasReplaceableEngine(rows)` 并限定 `countEngineRows`、`renameOfficialRows`（`replace`）与 `injectBesideOfficial`（`disable-and-inject`）仅在当前预设作用域内存在 `@deepseek-ai/dsh-compaction-basic`（或已改写后的 Weave 引擎）时才改写 `@deepseek-ai/dsh-command-compact`，对自带独立压缩引擎的第三方预设在两种模式下均完整保留原引擎与 `/compact` 命令（返回 `null`）；
  - **第三方 `source.kind` 拦截自引导（Issue #28 治本方案）**：保持 [reference-policy.js](lib/reference-policy.js) 内置白名单仅收 DSH 一方通道（严禁硬编码追加第三方私有 `source.kind` 如 `memory-surface`），改为在 compaction.js 透出非 `'user'` 的 `sourceKind`、在 [audit-reject.js](lib/audit-reject.js) 完整保留未登记 `sourceKind` 与 `audit.sourceKinds`、并经 [span-commit.js](lib/engine/span-commit.js) / [session-memory.js](lib/session-memory.js) / [summary.js](lib/summary.js) / [failure-diagnostics.js](lib/failure-diagnostics.js) 于 `CONSTRAINT_LOST` 与 `CONSTRAINT_POLARITY_LOST` 诊断及报错文案中直接点名触发的 `source.kind` 与 `extraReferenceSourceKinds` 自救配置，同步在中英文 [故障排查](docs/troubleshooting.md) 补充示例；
  - **DSH `0.2.3-alpha.2` 全量兼容**：[command-compact.js](lib/command-compact.js) `extractCompactArgs` 兼容无 `/compact` 前缀的参数型 `rawInput`（并避免误解析其他斜杠命令）；[index.js](lib/index.js) 路由处理器接收 `hostPeer` 并校验 `principal?.kind === 'owner'`（保持 `sec-fetch-site` 与同源 `Origin` 校验，放行缺 `Origin` 的本地已准入 `owner` 请求），同时 `getEngineForSession` 优先查询 `ctx.agentPresets.presetForSession(session)`（已切换到第三方无 Weave 预设时不错误回退至旧 `header.agentPreset` 绑定引擎）；[transaction-host.js](lib/transaction-host.js) 基于未修改 DSH `0.2.3-alpha.2` 源码实算并核验 `backend.open` 仅新增只读 `closeCompletion` 路径，补齐原始与归一化 SHA-256 双版本支持；[native-proactive.mjs](test/integration/native-proactive.mjs) 兼容从 `@deepseek-ai/dsh-tools/lib/index.js` 导入 `assertObjectJsonSchema`；
  - **多压缩插件混用自动让出与不受理硬声明**：同步在 [README.md](README.md)、[README.en.md](README.en.md)、[troubleshooting.md](docs/troubleshooting.md)、[en/troubleshooting.md](docs/en/troubleshooting.md) 与 [problem.zh-CN.md](.github/ISSUE_TEMPLATE/problem.zh-CN.md) / [problem.en.md](.github/ISSUE_TEMPLATE/problem.en.md) 明确写入“仅独立接管 `compaction-basic`、自带引擎预设自动退让、严禁多压缩插件混用且混用问题一律不予受理”声明与提交前确认项。
- **发版前终轮精修（`v0.7.0-r3`：B04 原子非散文保护、空壳提示词修复与精准审计收口）**：
  - **P0 非散文代码块/日志原子保留（清零 B04 误拆与误判退役）**：在 normalize.js 抽取导出 `nonProseBlockRanges(text)` 并强化无围栏/带行号/截断 JS 片段（含三元分支 `: 0;`、对象属性 `callsUsed: 0,`、链式调用 `addEventListener(...);` 与布尔赋值 `downgradeContinue = true;`）及多行日志/JSON/堆栈识别；[memory-policy.js](lib/memory-policy.js) 对 `revises()` 增加 `isSingleLineCodeStatement` 守卫，按精确 UTF-16 `[start, end)` 原子保留 `nonProseBlock`（不拆句、不去重挖洞、不进入 `superseded`/`cancelled` 或 `RETIRED_MEMORY_REINTRODUCED`，并保留历史整段 fenced 哈希向后兼容回放）及新增多键逗号赋值部分修订支持（含可选标签前缀、布尔/数字/带引号短值及 `key 改为 val` 精准取代）；
  - **P1 42 字符空壳摘要消除与提示词澄清**：[prompt.js](lib/prompt.js) 在中英文规则与近期原话清单尾注明确要求完整输出全部九节正文，仅在第六节保留 `[filled by engine]` / `[由引擎填充]` 占位符；
  - **P1 精准审计与语义对齐（零放宽红线）**：normalize.js、clauses.js、numeric.js、polarity.js 与 compaction.js 补齐 `whenever` 条件连词、括号尾 `, or <独立动作>` 截断及作用域受限条件拒绝识别（`Refuse prohibited actions` / `as policy requires` / `only allowed tool calls`）、分号链式否定继承（`B05/wal`，含显式模态极性中断）、第三人称过去式叙事 `When` 过滤、弱试探条件过滤、`<available_skills>` 与项目化技能目录列表剥离（保留显式 1–2 行用户指令）、英文缩写否定/展开（`doesn't`↔`does not`）与回指主语predicate覆盖、中文单字 `禁` 否定（排除 `禁用`/`紫禁城`/`不禁`/`禁忌`/`禁区`/`禁令`/`门禁`等）、中文相邻正负拆分（保留 `不能不`/`不得不` 双重否定）、纯 JS 递归下降算术等号右值求值、说话人编号（`角色0`/`Speaker 1`）剥离（不误伤 `保留 3 个角色`）及引用式提示词注入拒执行声明识别；新增 [v070-compat-31-28-alpha2.mjs](test/v070-compat-31-28-alpha2.mjs) 与 [v070-r3-prerelease-fixes.mjs](test/v070-r3-prerelease-fixes.mjs)。
  - **P0 `smoke-04` 审计误杀收口（分号括注防溢出与退役规则逐点语境核验）**：clauses.js `inheritSemicolonNegation()` 先剥离括号附注再判定主导极性与中文断链/赋值守卫（消除将肯定赋值括号内否定跨分号扩散至后置 `同时保持...` 的误写），并为 `normalizeConditionalInput()` 剥离非条件/非否定短引语标签（`其补充条件为：“如果...”`）；[memory-policy.js](lib/memory-policy.js) `fieldOrKeyAssign` 优先执行 `explicitKeyUpdate`（含非作用域/非条件短导语前缀）确保显式键更新正确退役旧值，并在 `retiredMemoryPresent()` 中对字面退役词条逐命中点/逐行核验同句及紧邻后句明确退役或禁恢复声明（一处标注已取代而另一处裸列、或句内现行重申与已取消动作复活仍严格拦截，绝不放宽 audit-fallback.js 红线）。
  - **发版前架构收口（Fix C / Fix B / Fix D）**：clauses.js 导出 `splitContrastClausesWithEnclosing()` 并接入 compaction.js（Fix C：仅在 `cNums < sNums`、子句数字全保真且所属完整摘要句满足 `numericFactsEquivalent` 且无同主语错配时，豁免合法逗号分片的 `value` 假冲突，漏数或改数仍硬拦）；在 compaction.js 与 audit-fallback.js 落地 A/B 分层 Fail-Closed 受控泄压阀（Fix B：`polarity`/`hard_provenance`/`unit`/`range`/`relation`/`exception`/`scope`/所有 `sNums.length === 1` 单数字及同长度/同主语硬数值篡改/`unless`·时序·数值·方向翻转或无条件化及未打标裸项继续 100% 硬阻断；仅保留显式条件线索且无硬篡改的条件歧义，以及 `sNums.length >= 2` 且源数字全保真无篡改的扩展数值歧义，在耗尽重试且总数 `<= 3` 时由审计器显式标记 `heuristicFallbackEligible: true` 走 `<pinned-source-rules priority="verbatim-user-override">` 兜底）；在 [memory-policy.js](lib/memory-policy.js) 收口 `RETIRED_MEMORY`（Fix D：保持逐命中点核验与 `RETIRED_MEMORY_REINTRODUCED` 永不走 fallback，并在 `memoryPolicyInstruction` 中引导仅输出最新生效值、不复述被取代旧值；同步修复 fenced 块内纯散文与 `<system-reminder>` 共存拆分边界）。

## [0.6.0] - 2026-11-28

- **6 层无环审计拆分与 8 域引擎模块化（Phase 4–6）**：
  - 将 audit.js 拆分为 6 层无环子模块（lib/audit/normalize.js → numeric.js → clauses.js → polarity.js / provenance.js → compaction.js），将 [engine.js](lib/engine.js) 拆分为 8 个领域模块（[lib/engine/](lib/engine/shared.js)），并将设置元表抽为单一事实来源 [settings-schema.js](lib/settings-schema.js) 驱动声明式 [client.js](lib/client.js) WebUI；在 [scripts/check.mjs](scripts/check.mjs) 中对全部 `91` 个非客户端 ESM 模块强制执行 **`0` 环 DAG** 拓扑校验。
- **覆盖率范围开关、`audit-reject` 可观测性与冲突提示（Track A，回应 Issue #11 后续）**：
  - 新增可热配置 `auditCoverageScope`（默认 `'recent'`，可选 `'span-new'` / `'all'`），将纯词面覆盖率检查收敛在近期原话保留窗口与本跨度新增原始 `user/message`（避免超长旧会话迁移因数百条早期历史导致数学死锁），同时所有硬冲突红线（`polarity` / `value` / `unit` / `condition` / `range` / `relation` / `exception` / `reference` / `provenance`）在三档下始终全局强制执行；
  - [audit-reject.js](lib/audit-reject.js) 落盘记录新增 `summaryChars`、`trigger`、`audit.coverageThreshold`、`audit.softCoverageCount`、`audit.auditFallbackSkippedReason`、`audit.lostCount` 与 `audit.lost` 诊断字段；
  - 设置页与对话 Dock 新增 `engineActive` 接管冲突横幅与 `ReactDOM.createPortal` 兼容转换/接管确认弹窗。
- **纯 JS BM25F 归档检索、相对日期锚定与 Tier-4 预览（Phase 2–3 & Track B）**：
  - 新增零外部依赖 BM25F 多字段检索引擎 [history-search.js](lib/history-search.js)（CJK 双字切分 + 英文词干提取、子模 Top-K 去冗余排序、2-hop 工具调用关联与按 span 局部失效及单会话字节封顶的有界 LRU 缓存）；
  - 新增 [date-grounding.js](lib/date-grounding.js) 确定性相对日期日历锚定（跳过 `tool/result`、`runtime-context` 与 `<system-reminder>`/`<untrusted_reference>` 并限幅 `tzOffsetMinutes`）、[tool-preview.js](lib/tool-preview.js) Tier-4 关键散文与显式失败绕过预览，以及摘要输入非对称助手消息瘦身；
  - 修复 [tools.js](lib/tools.js) 在 OpenAI 严格工具模式下传入 `attachmentId: ""` / `null`、`seq: null` / `""`、`compactionId: " "` 与 `charOffset`/`charLimit: null` 导致 `history_read` 误报缺 `compactionId` 或强制切入 raw 分块的问题（[tools-image-meta.mjs](test/tools-image-meta.mjs) 补入回归）。
- **合入 Issue #19 桌面端 RPC Token 与全链路安全 / 并发 / 审计加固（Phase 1 & 双方发版门禁闭环）**：
  - 合入 `v0.5.3-hotfix.1` 的 [index.js](lib/index.js) `webserver/index-inject` 进程级随机 `x-weave-rpc-token`（`timingSafeEqual`）与同源兜底，补齐 `conn.admit()` 非 `owner` 角色（如 `share-viewer`）`403` 拦截、未知非空 `connection` 默认拒绝、`401` 回环宿主/Socket 校验、已鉴权 `owner` 忽略过期旧 Token、`413` 超限状态码、`gate-receipts.jsonl` 剥离 sibling 配置仅落盘计数摘要与 `0o700`/`0o600` 滚动上限；
  - 统一 [redact.js](lib/redact.js) 线性防 ReDoS 私钥/凭据脱敏（覆盖未闭合/错标签/缩进引号 PEM、`PGP PRIVATE KEY BLOCK`、`github_pat_`、裸三段 JWT、带密码 URL 及显式键名右侧 40 位 AWS Secret，误杀零容忍保留 40 位 SHA-1），[file-reinject.js](lib/file-reinject.js) 对正常代码文件启用 `+4 KiB` 有界预读并在敏感路径拦截新增 `.envrc`、`*.tfvars`/`*.tfvars.json`、`auth.json`、`service-account*.json`、`.aws/config`、`*.p8`、`*.ppk`；
  - 加固 [state.js](lib/state.js) / [continuation-progress.js](lib/continuation-progress.js) / [session-memory.js](lib/session-memory.js) 跨进程与 `worker_threads` 共享排他锁回收（`threadId`、`(dev, ino)`、老化 `.lock` 回收与独立 `finally` 清理）、`runConcurrentPool` 分离排空 `inFlightCommits`、[summary.js](lib/summary.js) / [routing-budget.js](lib/engine/routing-budget.js) `resolveModelInfo` 超时竞赛、[config.js](lib/config.js) 全窗口单调 `headroomTokens` 分段上限，以及 [engine.js](lib/engine.js) / [recovery.js](lib/engine/recovery.js) `_overflowRetries` 按 `agent` 精准清理与 [migration.js](lib/engine/migration.js) 二次提交前严格/原子日志复核；
  - lib/audit/ 修复 `[seq N]` 复合声明拆分与实体/数值验源、窄化 `NEGATED_OR_PENDING_APPROVAL_RE` 并于 `instruction-source.js` `textRanges` 跳过代码块引用标签；修复 `clauseMatchesSingle` 传入 `{ negated }`、布尔箭头 `->` 前置保真、英文缩写否定（`cannot`/`shouldn't`/`mustn't`）与局部 `and` 切分、轻量开闭严格不等式（`<`/`>`/`小于`/`大于`）及自动兜底 / `/compact <focus>` 仅柔化纯 `coverage`（保留 `auditBlockOnLoss: false` 手动逃生阀）；同步修复 [reconstruct.js](lib/reconstruct.js) 围栏代码块隔离、[history.js](lib/history.js) 带属性标签剥离、[audit-reject.js](lib/audit-reject.js) 截断超长 `audit.lost` 与 [client.js](lib/client.js) `summaryTimeout` 精度、`loadError` 文案及 `sessionMemory` 状态同步；新增 [v060-audit-hardening.mjs](test/v060-audit-hardening.mjs) 含第 6 节原生 V4 检查点端到端回归。
- **独立审计全链路加固（`aff2666` 后置加固收口）**：
  - audit/polarity.js、audit/clauses.js 与 audit/provenance.js 修复 CLI Flag/布尔开关跨动作否定短路、反向无授权 Lookahead 豁免、`passesTrailingCompanionGuards` 缺动作/目标/数值校验与非翻转分句对称覆盖率（同时保持 `零报错`/`error-free` 等价改写）；[config.js](lib/config.js)、[source-provenance.js](lib/source-provenance.js) 与 [reference-input.js](lib/reference-input.js) 对 `extraReferenceSourceKinds` 校验与 XML 属性转义；[region.js](lib/region.js)、audit/compaction.js、[constraint-scope.js](lib/constraint-scope.js) 与核心引擎打通跨代撤销 `provenanceRetiredDecisions` 传输，[memory-policy.js](lib/memory-policy.js) 与 [reconstruct.js](lib/reconstruct.js) 修复条件规则前缀误注销、词边界/保留规则回放、分桶线性消重及列表前缀保留；
  - [index.js](lib/index.js) 为 `enginePresetOf` 补齐 `ctx?.get?.('agentPreset')`/`agentPresets` 与 Cordis fiber 谱系查找并为旧版 `conn.requestRejection` 加 `try/catch` 隔离；[summary-config.js](lib/summary-config.js) 与 [client.js](lib/client.js) 修复单字段损坏擦除全盘、独立数值键 `clear`、非字符串强转、未修改字段覆盖写盘及 `config: null` 重载残留；[file-reinject.js](lib/file-reinject.js)、[redact.js](lib/redact.js) 与 [history.js](lib/history.js) 加固截断凭据收尾与 PEM 错标/短尾边界、计入 `CompactBM25FIndex` 真实堆估算，并在引擎验证/提交路径增加单周期 I/O 缓存、防重复遥测及 `auditFallbackSkippedReason` 回填（[v060-audit-hardening.mjs](test/v060-audit-hardening.mjs) 补入回归）。
- **安全边界、RPC 鉴权、会话记忆压缩与 UI 竞态加固（`8c05d59` 复核收口）**：
  - [redact.js](lib/redact.js)、[file-reinject.js](lib/file-reinject.js) 与引擎错误通道（[span-commit.js](lib/engine/span-commit.js)、[migration.js](lib/engine/migration.js)、[engine.js](lib/engine.js)）补齐行首引用/diff 前缀剥离、密码含 `@` 的 URL 凭据脱敏、`rk_`/`npm_`/`pypi-` 前缀、`O_NONBLOCK` 非常规文件防护与敏感凭据路径拦截、紧凑重注入上限（`retainTokens × 2.0`）、Base64 块脱敏，以及 `compaction/end.error` 凭据 scrubbing（`redactErrorText`）；
  - [index.js](lib/index.js) 在无 `connection` 或缺失 `socket.remoteAddress` 时按 `401`/`403` fail-closed，收紧 `getEngineForSession` 跨 preset 匹配返回 `null`，并将真实 `failureThreshold` 贯通 [state.js](lib/state.js) / [transaction.js](lib/transaction.js) 的可恢复摘要；
  - 修复 [fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.6.0/lib/engine/fallback-guards.js) 降级结果合并、[shared.js](lib/engine/shared.js) / 提交与折叠路径的未提交归档清理（`cleanupUncommittedArchive`）、[transaction.js](lib/transaction.js) 熔断清零顺序与 [parallel-fold.js](lib/engine/parallel-fold.js) 并发中止态对账；[session-memory.js](lib/session-memory.js) 落盘剥离第 6 节原话并加 `_oversizedRuns` 退避，[client.js](lib/client.js) 移除未改动表单默认参数注入、支持 `.5` 并拦截科学计数法输入、修复卸载/竞态保护与 Dock 完成态遥测，全部本地状态目录补齐 `0o700` 权限。
- **授权溯源撤销、长摘要极性索引、凭据拦截与引擎异常收口（`1da260d` 复核加固）**：
  - audit/provenance.js 在处理 `retiredDecisions` 取消记录与孤立口语取消语（`Never mind`、`算了`、`不用了`、`取消上一条`）时同步从 `activeGrants` 移除被撤销序号与同目标早期授权，audit/polarity.js 为 `DISABLE_ENABLE_CUE_RE` 补全屈折变形（`disabling`/`enabling`/`allowing`/`permitting`），audit/clauses.js 将否定上限（`must not exceed N`）等价映射为含界上界 `at most`/`<=`；
  - [file-reinject.js](lib/file-reinject.js) 新增 `.ssh/config`、`serviceAccountKey.json`（驼峰）及 `appsettings.*.json` 路径拦截，[redact.js](lib/redact.js) 补齐 `whsec_`、`GOCSPX-`、Slack Webhook、`Authorization: Token`、`client_secret` 与 JS `+`/`\` 多行未闭合 PEM 块脱敏；
  - [engine/fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.6.0/lib/engine/fallback-guards.js) 为 `prepareAutoCompaction` / `compactIfNeededInner` 外层异常路径补全 `_busy` `try/finally` 释放，[engine/resumable.js](lib/engine/resumable.js) 与 [engine.js](lib/engine.js) 修复 `paused_failure` 同步熔断防 `pressure` 覆盖、确保 `agent/pre-step` 自动续传正常触发 `weave/pre-compact`（取消仅优雅跳过当前续传）与 `weave/post-compact`，[history.js](lib/history.js) 在 `writeSpan` 写入前执行 `maxDecompressedBytes`（`32 MiB`）预检，[session-memory.js](lib/session-memory.js) 对 `_oversizedRuns` 限定 `512` 条有界容量并在 `session/disposed` 清理。
- **Issue #22 / #23 / #20 诊断精度、窗口兜底可观测性与 `beforeRequest` 超时闭环**：
  - 修复 [failure-diagnostics.js](lib/failure-diagnostics.js) 在零失败、`errors` 为空且无 `auditFallback` 时因 `auditReports` 非空而误写 `outcome: "recovered"` 的问题（Issue #22），保留真实失败后恢复（含多轮重试后 `accepted-after-reconstruction` 及 `auditFallback`）写入 `recovered` 的语义；
  - 在 [summary-budget.js](lib/summary-budget.js)（`resolveSummaryCapacity` / `assertSummaryCapacity`）与 [routing-budget.js](lib/engine/routing-budget.js)（`resolveSpec`）中记录 `windowLookupFailure`（区分 `missing-resolver` 与经显式白名单及凭据拦截收紧脱敏的 `code`/`name` `lookup-error`，保持 `windowFallback` 与 `CAP11` 契约不变），并在 [failure-diagnostics.js](lib/failure-diagnostics.js)、[engine.js](lib/engine.js) 与 [session-memory.js](lib/session-memory.js) 后台规划/摘要失败路径中透出至 `context`、`errors` 及 `CONTEXT_WINDOW_EXCEEDED` / `SUMMARY_GROUP_TOO_LARGE` 报错说明（正常成功刷新不落盘无关诊断，Issue #23 / PR #24，致谢 @hehe15855）；
  - 在 [summary.js](lib/summary.js) 将 `options.beforeRequest` 纳入与 `abortPromise` 的 `Promise.race`（Issue #20 补齐），防止阻塞型回调绕过 `summaryTimeoutMs` 或触发未捕获拒绝；同步在 [failure-diagnostics.mjs](test/failure-diagnostics.mjs)、[session-memory.mjs](test/session-memory.mjs) 与 [summary-timeout.mjs](test/summary-timeout.mjs) 补齐回归用例。
- **全量盲审后置安全、并发、容量与审计回归加固（`577e0de` 收口）**：
  - [redact.js](lib/redact.js) 与 [file-reinject.js](lib/file-reinject.js) 补齐带行号 PEM / PGP 块与单行 JSON 未闭合 PEM 脱敏、`*_API_KEY`/`WEBHOOK_SECRET` 通用键名脱敏消歧（消除 `[redacted]]` 二次命中残留），以及 `.ssh/`、`terraform.tfstate`、`.gnupg/secring.gpg`、`.vault-token`、`.s3cfg`、`.boto`、`.htpasswd` 重注入拦截（保留 `.ssh/authorized_keys`/`known_hosts`/`*.pub`）；
  - audit-fallback.js、[span-commit.js](lib/engine/span-commit.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.6.0/lib/engine/fallback-guards.js) 与 [continuation.js](lib/continuation.js) 收紧 `auditBlockOnLoss: false` 仅放行纯 `coverage`、全局强制拦截 `value`/`range`/`condition` 等硬冲突；补齐 audit/clauses.js、audit/numeric.js、audit/normalize.js、audit/compaction.js 与 audit/provenance.js 的中文否定比较界限归类、位置 `loc:` 身份匹配、`hasAlternativeCoverage` 索引参数修复、孤立口语取消不毒化后续授权、作用域限定否定撤销与显式全球/无 `all` 撤回生效；
  - [engine.js](lib/engine.js)、[span-commit.js](lib/engine/span-commit.js)、[fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.6.0/lib/engine/fallback-guards.js)、[parallel-fold.js](lib/engine/parallel-fold.js)、[continuation.js](lib/continuation.js)、[command-compact.js](lib/command-compact.js)、[progress-tracker.js](lib/progress-tracker.js) 与 [client.js](lib/client.js) 修复手动 `/compact` 先对账崩溃 `'running'` 断点再续传并继承 `originalBackupId`、`compactRegionInner` / `runIdleMicrocompactPasses` 同步 `_busy` 互斥、阈值 `failureThreshold: 1` 下可恢复 `reselect` 优先于终止记账、`continuation` 分页/保留预算双口徑字节+CJK Token 换算、`compactChunksConcurrent` 切片 0 同路由与 `fitsCapacity` 前缀缓存守卫、裸 `/compact` 心跳保留、有效重注入上限追踪及设置页卸载竞态防护（新增 [v060-hardening-regressions.mjs](test/v060-hardening-regressions.mjs)）。
- **工程可靠性收尾、流式归档检索与有界防线契约（`ed90719` 复核收口）**：
  - [engine/resumable.js](lib/engine/resumable.js)、[engine/fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.6.0/lib/engine/fallback-guards.js)、[engine/routing-budget.js](lib/engine/routing-budget.js)、[engine/parallel-fold.js](lib/engine/parallel-fold.js)、[proactive.js](lib/proactive.js)、[transaction.js](lib/transaction.js)、[summary-config.js](lib/summary-config.js)、[history.js](lib/history.js) 与 [history-search.js](lib/history-search.js) 修复溢出裁剪重选预算校验、续传 `remainingSeqs` 尾部节点保留、异步滚波 signal/锁隔离、`busy` 免计熔断、`proactive` 损坏状态与 `modelPolicies` 保护、共享框架 $O(N^2)$ 审计索引、字节/Token 口径分离与自适应默认 `24576` 重注入上限、RPC `admission.rejection != null` 与异步 stat 配置缓存，以及超 `8 MiB` 流式归档检索保留跨 span 最新更新锚点与 2-hop 召回；
  - [redact.js](lib/redact.js)、[instruction-source.js](lib/instruction-source.js)、audit/ 与 [file-reinject.js](lib/file-reinject.js) 补齐 `1→` 行号 PEM、4 空行 PGP、`Basic`/`Token`/`x-api-key`/`db_password`/显式密钥 40 位 hex 及未闭合引号凭据、`1.2.3.` 版本号切分、`<reference>` 内闭合代码块隔离及 `to avoid` 禁令极性边界，并在 [README](README.md)、[README.en.md](README.en.md) 与中英文架构文档明确正则与启发式防线的有界防御契约。
- **工程红线与 UI/遥测闭环加固（`504e01a` 后 3 P1 + 7 P2 + 6Astra 复核封板）**：
  - [summary-config.js](lib/summary-config.js) 与 [client.js](lib/client.js) 修复跟随会话模型时单独保存 `maxTokens` 被误清并在前端同步回填服务端返回值；[routing-budget.js](lib/engine/routing-budget.js) 透传 `preferRequestHeader` 并纳入 `_preStepCache` 全键校验；[history.js](lib/history.js) 与 [redact.js](lib/redact.js) 补齐 `arguments` / `tool-result` / `spanEntries` 深层对象子树与结构化标量凭据完整脱敏；
  - 同步对齐 [client.js](lib/client.js) `401`/`403` 缺 Token 提示与 `messageParams`/节点/流式计时遥测、[engine/resumable.js](lib/engine/resumable.js) `retryCompactionFor` 同步 `_busy` 锁边界、[transaction.js](lib/transaction.js) & [engine/recovery.js](lib/engine/recovery.js) `weave-snip-*` 孤立起始恢复及 `flush` 失败阻断保留、[continuation.js](lib/continuation.js) 重注入遥测与 [reference-input.js](lib/reference-input.js) 二次投影陈旧辅助标签剥离。
- **终审纯工程红线闭环加固（`1f52fba` 后 5 项工程/安全 P1 + 6Astra 二审收口）**：
  - [engine/fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.6.0/lib/engine/fallback-guards.js)、[engine/span-commit.js](lib/engine/span-commit.js) 与 [progress-tracker.js](lib/progress-tracker.js) 补齐 `prepareAutoCompaction` / `runContextCollapse` / `emergencySnip` / `compactRegionInner` 跨 `await` 并发锁重检与 `withRun` 并发抑制隔离作用域；[engine/resumable.js](lib/engine/resumable.js) 排除 `retainedOriginalSeqs` 避免不可缩减尾部无限续传；
  - [disk-liveness.js](lib/disk-liveness.js) 与 [file-reinject.js](lib/file-reinject.js) 修复多工作区根路径回退泄漏宿主机绝对路径；[history.js](lib/history.js) 将 `sanitizeArchiveEntry` 升级为结构化模式状态机（默认全量脱敏非信封负载并保留 `tool/call` 与 `tool/result` 配对标识）；[attachments.js](lib/attachments.js)、[history.js](lib/history.js) 与 [tools.js](lib/tools.js) 收敛 `fs` 异常并清理含空格/反引号/非 ASCII/超长截断边界路径避免泄漏 `<DSH_HOME>`。
- **性能与表面隔离闭环加固（`3ea14b2` 后 Round-1 工程红线与 6Astra 复审收口）**：
  - [proactive.js](lib/proactive.js) 将 `weave-compaction-status` 失败回执（含 `_restoreState` 失败路径）收紧为显式 `ALLOWED_SURFACE_ERROR_CODES` 白名单与静态分类模板，完全消除向模型表面泄漏宿主机路径、`diagnosticText`、Cookie/Token 与 provenance/hook 摘录的风险（完整信息仅保留于本地诊断文件与 `warn` 日志）；
  - [continuation.js](lib/continuation.js) 在 `selectContinuationWave` 提取 `createSessionMemorySelector`/`createProgressSelector` 与共用 `renderSourceItem`、预计算 `prefixMinBytes` 无损 $O(1)$ 下界剪枝与无分配分页计数 `countRenderedPages`，保持严格倒序求值以兼容非单调 `workReport` 信封；[memory-policy.js](lib/memory-policy.js) 移除 `byShape` 有损驱逐、允许无约束更新命中受约束旧规则并对受安全门禁保护的纯整数同形模板采用等价签名分组；[instruction-source.js](lib/instruction-source.js) 将 `codeSpanRanges` 重写为单遍线性扫描。
- **工程红线 Round-2 与 6Astra 二审深度加固（`d24e4d2` 后 4 项工程 P1 + 多组 Reduce 续传/表面索引收口）**：
  - [engine/shared.js](lib/engine/shared.js)、[engine/span-commit.js](lib/engine/span-commit.js)、[engine/parallel-fold.js](lib/engine/parallel-fold.js) 与 [engine/fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.6.0/lib/engine/fallback-guards.js) 统一接入 `resolveParallelContinuation(policy)`，打通默认并发下的 Map-Reduce 续传自动/手动断点恢复；[continuation.js](lib/continuation.js) 同步补齐多组 Reduce 每组游标与组哈希逐组落盘校验及已完成态一致性校验（`reduceNext` / `reduceMemory` / `reduceGroupHashes`）；
  - [continuation.js](lib/continuation.js) 在 `selectContinuationWave` 中补齐单遍前向 `workReport`、`WeakMap` 按消息约束缓存、`approxTokens` 缓存、`maxFullMemIdx` 分段容量上限二分、`checkpointBudgetTokens` 不可能预算 O(1) 拒载、`pScopeKey` 自定义计量缓存键与基于表面索引 `nodeIndexBySeq` 的重排检查点重复读取界限校验；
  - [memory-policy.js](lib/memory-policy.js) 基于审计数字与覆盖令牌特征实现通用数字形同模无损等价分组，结合高频令牌子签名索引（`heavyTokens` / `byHeavySig`）与公差边界回退消除跨月/百分数/小数等非纯整数桶 $O(N^2)$ 退化并提升 `memoryPolicyInstruction` 惰性/缓存性能；audit/provenance.js 按分句及并列授权独立分片（`cancelledClausesBySeq` / `isCompoundPart`）精准吊销被取消子句，保留同句 surviving 兄弟授权；遗留顺序调用计数测试夹具同步显式固定为 `summaryConcurrency: 1`。
- **工程红线 Round-3 与 6Astra 深度验证加固（`77be6f9` 后 3 项工程 P1 + 多轮 6Astra 二审收口）**：
  - [continuation-budget.js](lib/continuation-budget.js) 与 [continuation.js](lib/continuation.js) 为并行 Map-Reduce 接入实时在途并发数扣减（`inFlightCount` / `inFlightMapCalls`）、乱序完成页即时持久化缓冲（`completedMapPages`）与连续前缀排空校验、退出池后置保护（`poolExited`）、`ledgerVersion: 2` / `receipt.callCount` 唯一页账本校验与 `grant` 前置边界先验校验，并在 `migrateLegacyReceiptCallCounts` 按各页历史接受区间 `[lowerCalls, upperCalls)` 反向匹配终态成功调用以支持旧版顺序与 `HEAD` `map-reduce` 检查点无损升级与防篡改 fail-closed；
  - [redact.js](lib/redact.js) 将显式 key 前缀收敛为零回溯断言 `(?:\b|(?<=_))` 消除点号/下划线前缀二次回溯，新增线性扫描器 `scanExplicitSecretValue` / `replaceExplicitClientSecrets` 以支持 1–3 层 JSON 转义引号（`\"` / `\\"` / `\\\"`）及单引号包裹、不截断多级转义内置引号且扩展 `Authorization` / AWS Secret 脱敏；
  - audit/provenance.js 隔离并列子句授权 `isCompoundPart`（仅继承前置作用域与外层限定词并新增 `pruneGrantsWithCompoundParents` 同组联锁失效）、支持复合/分号撤回拆分与双向精确实体匹配（`revocationNamedEntitiesMatched`），将 `stripNonQualifyingParens` 与 `stripRevocationCommentParens` 彻底改写为零递归迭代 $O(N)$/$O(N\log N)$ 栈与二分裁切以抵御超深嵌套括号栈溢出与指数退化，保留内部点号标识符、`production/checks` / `` `production.checks` `` / `production.checks` 原子边界、`extractLeadingScopePrefix` 嵌套括号前缀继承及 `dev`/`test`/`local` 对称作用域校验。
- **终版 3 项确定性工程 P1 封板修复（`6d369c1` Pro 四路独立复核收口）**：
  - [engine/recovery.js](lib/engine/recovery.js)、[index.js](lib/index.js) 与 [session-backup.js](lib/session-backup.js) 为 `restoreSessionBackupFor` 与 `backup-restore` RPC 补齐 `activeTransactions`、`progressTracker.hasActiveRun` 及 `_busy` 同步互斥，并对 `syncWeaveAuxStateOnRestore` 的 `weave-state.json` 写/删接入 `withExclusiveFileLock` 排他锁与缓存失效；
  - [engine.js](lib/engine.js) 与 [engine/resumable.js](lib/engine/resumable.js) 在 `agent/pre-step` 自动续传强制传入 `allowPolicyRestart: false` 并仅对显式手动/授权重启开放策略重算，消除策略变更后自动跳过 `CONTINUATION_PENDING_POLICY_CHANGED` 并重置调用预算的风险；
  - [image-budget.js](lib/image-budget.js) 与 [engine.js](lib/engine.js) 修复 `commitVisibleImageOffload` 在 `session.append('image/offload', ...)` 修改内存后吞掉 `flushSession` 持久化异常并错误放行 `isMultimodal400` 降级的问题，统一标记 `surfaceMutated = true` 抛出（[v060-hardening-regressions.mjs](test/v060-hardening-regressions.mjs) 增至 `104` 项通过）。
- **Issue #25 `COMPACTION_CAPACITY_BLOCKED` 可观测性与 CI 稳定化收尾**：
  - [engine/fallback-guards.js](https://github.com/NightFrost42/dsh-compaction-weave/blob/v0.6.0/lib/engine/fallback-guards.js)（`finishAutoBatch`）在两处 `COMPACTION_CAPACITY_BLOCKED` 抛出点挂载结构化容量字段（`measuredTokens`、`targetTokens`、`messageBudgetTokens`、`thresholdTokens`、`retainTokens`、`retainedTailTokens`、`minimumReductionRatio`、`committedChunks`、`capacityReason`）并保留 `cause` 链；
  - [failure-diagnostics.js](lib/failure-diagnostics.js) 将上述字段纳入白名单并在 `failureExplanation` 补齐 `COMPACTION_CAPACITY_BLOCKED` 专属中文解释与自救建议（优先展示 `PI_AI_ERROR` 等底层根因错误，纯容量超限场景给出 `/compact`、`retainRatio` / `retainTokens`、`minimumReductionRatio` 与新会话提示，不误改 `preserveRecentMessages` 语义；同步在 [failure-diagnostics.mjs](test/failure-diagnostics.mjs) 增补 2 组回归测试并稳定化 [w3-concurrency-config.mjs](test/w3-concurrency-config.mjs) 与 [v060-hardening-regressions.mjs](test/v060-hardening-regressions.mjs) CI 夹具）。
- **发布验证与对比基准**：全量通过 `npm run check`（`289` 发布源文件、`91` 模块 `0` 环 DAG）、`npm test`（`104` 套 / `1,605` 项用例，`0` 失败）与 DSH `0.2.2-rc.1` / `0.2.2-rc.3` 双宿主集成测试（各 `112` 套 / `1,737` 项用例，`0` 失败），并在最新实盘网关完成 `Weave 0.6.0` vs `dsh-basic` vs `billion-context@0.0.1328-master.ced22b1` 三方对照评测（详见 [docs/benchmarks/v0.6.0-live-three-way.json](docs/benchmarks/v0.6.0-live-three-way.json)）。
- **社区致谢**：特别感谢 [@hehe15855](https://github.com/hehe15855) 提交 PR #24 与 Issue #23 / #25 的根因复盘与收口思路（窗口查询降级可观测性、白名单脱敏落盘、`session-memory` 后台路径诊断补齐及 `COMPACTION_CAPACITY_BLOCKED` 解释分支），同时感谢 [@MianBAIXP](https://github.com/MianBAIXP)（#22）、[@TTtheresaA](https://github.com/TTtheresaA)（#20）、[@xwspretty](https://github.com/xwspretty)（#21）、[@tkj233](https://github.com/tkj233)（#19）与 [@Tim1122-oss](https://github.com/Tim1122-oss)（#11）的高质量实测反馈。

## [0.5.3-hotfix.1] - 2026-11-25

- **DSH Desktop `0.2.3-alpha.2` 设置页与进度轮询 `403 missing origin refused` 紧急热修（Issue #19，基于 `v0.5.2` 单点热修，npm 仅发 `hotfix` dist-tag，`latest` 仍保持 `0.5.2`）**：
  - **真机根因定位**：在升级后的 DSH Desktop `0.2.3-alpha.2` 上确认主进程 `forwardWebRequest()` 在将 `dsh-app://app/` 请求转发至本机 Host（`127.0.0.1:<port>`）时会主动剥离 `host`、`origin`、`cookie`、`sec-fetch-site` 请求头（同时 `dsh-client-connection` 自 `v0.2.2-rc.2` 起已移除旧 `requestRejection()`，改为 `webserver/authorize` / `admit()`），导致 `0.5.2` 下的设置页 RPC 与进度条轮询全部因空 `Origin` 返回 `403 missing origin refused`。
  - **三层兼容与安全守卫（[index.js](lib/index.js)、[client.js](lib/client.js)）**：
    1. 保留第一优先级宿主 `connection.requestRejection`（拒绝码不可被 Token 绕过）；
    2. 新增第二优先级主通道：通过宿主 `webserver/index-inject` 惰性生成进程级随机 Token（`randomBytes(32).toString('base64url')`）注入 `globalThis.__WEAVE_RPC_TOKEN__`（跨插件重载存活，卸载 `try/finally` 清理防泄漏），`lib/client.js` 的 `rpc()` 与 `status` 轮询统一经 `buildRpcHeaders()` 附带 `x-weave-rpc-token`，服务端先按 UTF-8 字节长度对齐再用 `timingSafeEqual` 校验；
    3. 新增第三优先级同源头兜底：在无 `connection` 且无有效 Token 时，仅在无跨头矛盾下对单一 `Sec-Fetch-Site: same-origin` 或无 userinfo 且按协议归一化端口匹配 `Host` 的 `http:`/`https:` 同源 `Referer` 放行，并对既无鉴权又无同源头信号的裸空 `Origin` 请求继续拦截（`403 missing origin refused`）；
    4. 同步加固重复/数组/大小写重复安全头、逗号拼接 `Sec-Fetch-Site`、非 `http(s):`/含 userinfo/含路径 `Origin` 及 `:80` vs `https :443` 端口混淆绕过防护（携带跨站 `Origin`/`Sec-Fetch-Site` 即使附带正确 Token 仍拒为 `403`）。
  - **验证结果**：通过 [wave3-audit-hardening.mjs](test/wave3-audit-hardening.mjs)（`16/16`）、`npm run check`、`npm test`（`96` 套 / `1,417` 用例）、DSH `0.2.2-rc.3` 宿主集成测试（`104` 套 / `1,548` 用例）与本地 DSH Desktop `0.2.3-alpha.2` Electron 真机 CDP 实测。

## [0.5.2] - 2026-11-24

- **审计与溯源假阳修复（Issue #11 收口）**：
  - audit.js 在覆盖率（`extractConstraintLines` / `isPureQuestion`）与溯源两侧统一跳过无结尾标点中文疑问句（如 `see-now不能做到同样的事吗`、`storyboard能不能做到`、`端口是不是改成8080`），并拒绝疑问语气非授权句；
  - action-state.js 修复尾缀剥离顺序（`现在提前开始任务吧`），audit.js 在 `ACTION_DIRECTIVE_RE` 与 `VERB_FAMILY_RES` 补全 `开始 / 开工 / 开跑 / 启动 / 继续 / exec`、支持加粗/空括号剥离与「时间状语/动作 + `吧`」口语执行授权，并补齐受严密动词族/作用域/括号防夹带守卫保护的括号外标签与验证 `seq N` 引用溯源（覆盖 `Round4 于 22:00 提前开跑（用户批准提前）`、`**round4 提前开跑**（用户 seq 35367 批准）`、`**Round4（用户 seq 35367 批准）**：新房测试提前开跑` 等摘要归因写法，同时继续严防借 `seq` 洗白跨动词/跨环境或未授权动作）；
  - 修复围栏代码块内误拆行、`ownedByPeer` 跨条目吞并丢失数字/文件名（`lineFactsPreservedIn`）、`规则1：` 等条目序号误作标量（保护 `0.58` / `1.5s` / `0.5GB` 等小数），以及跨段 `seq=35577` 条件句（含 `只要`）混合极性等价改写放行与全部否定子句覆盖校验。
- **通用确定性审计规则增强**：
  - audit.js 收齐中文并列否定作用域（`随后 / 然后 / 接着 / 继而` 及含情态覆写的 `或允许 / 以及仍然需要` 等连接词）并消除纯摘要独立模式下顿号/逗号并列否定（如 `不得覆盖、删除已有文件或修改生产环境`）的误报；
  - audit.js 与 action-state.js 补齐英文规范情态词 `shall`、`shall not`、`may not`（严格排除裸 `may`）、`required to`、`prohibited from`、`ought to`、`ought not to`；
  - audit.js 增加无歧义同族单位精确换算等价放行（`1000ms == 1s`、`60s == 1min`、`60min == 1h`、`24h == 1d`、`1024KB == 1MB`、`1024MB == 1GB` 等，继续拒绝 `1 month == 30d` 与不等数值）及通用 CLI Flag（`--flag` / `--no-flag`）与布尔开关（`key: false/true`、`key=false/true`）极性一致性校验；引入有界缓存与倒排候选预过滤（`subQueriesForLine` / `lineIdsByFeat`），消除多规则共享词元时的 $O(N^3)$ 主线程卡顿。
- **路由自适应推理强度、`observationMaskingEnabled` 设置页与独立 `maxTokens`**：
  - [config.js](lib/config.js)、[summary.js](lib/summary.js) 与 [client.js](lib/client.js) 将 `summaryReasoningEffort` 默认值改为路由自适应 `'auto'`（Anthropic/Claude 同路由继承主会话思考强度以复用提示词缓存，非 Anthropic 路由有思考时收敛为 `'low'`，主会话未开思考时不强行开启；用户手动选择始终优先）并完善模型级与跨路由回退逻辑；
  - 新增可热配置与设置页调节的 `summaryCjkTokensPerChar`（默认 `0.75`，支持调至 `1.0`）与 `observationMaskingEnabled` 开关，并在 [summary-config.js](lib/summary-config.js) 支持未覆盖摘要模型时独立保存 `maxTokens` 及显式 `clear` RPC；[meter.js](lib/meter.js) 对齐 Stage-1 与规划阶段估算口径。
- **安全边界、契约一致性与生命周期可靠性加固**：
  - [index.js](lib/index.js) 为 HTTP RPC 接入 `ctx.connection?.requestRejection(req)` 并加强回环/`Host`/`Origin`/`sec-fetch-site`/`Content-Type: application/json` 校验，修复 `compaction/end` 遗留 `activeCompactions` 竞态并移除不兼容 `agent/request` 监听（改以 `AsyncLocalStorage` 在 `agent/pre-step` 透传 `modelSelection`）；
  - [engine.js](lib/engine.js) 与 [session-memory.js](lib/session-memory.js) 避免跨模型切换首轮沿用旧路由 `header.config.maxTokens`、`MAX_TOKENS` 误进内容重试阻断缩跨度，限制 `lastRunAt` LRU（512 上限）并清理 `_disposed` 状态；[transaction-host.js](lib/transaction-host.js) 与 [atomic-replace.js](lib/atomic-replace.js) 加固 `committed` 恢复幂等、Windows 原子替换与 DSH `0.2.2-rc.1` 归一化指纹。
- **常驻工具 Schema 精简与文档对齐**：
  - 精简 [history.js](lib/history.js) `HISTORY_TOOLS`（尤其 `history_read`）与 `HISTORY_SNAPSHOT_WARNING` 描述，并在 [README.md](README.md)、[README.en.md](README.en.md)、[配置说明](docs/configuration.md)、[Configuration](docs/en/configuration.md) 及设置页补齐启发式 Token 估算口径与 4 工具常驻 Schema 体积说明；新增 [wave1-security-hardening.mjs](test/wave1-security-hardening.mjs)–[wave4-audit-hardening.mjs](test/wave4-audit-hardening.mjs) 等回归套件。

## [0.5.1] - 2026-11-24

- **高熵工具预览与 `history_read` 图片元数据防爆**：新增 [tool-preview.js](lib/tool-preview.js)，在 [observation-mask.js](lib/observation-mask.js) 与 [reference-input.js](lib/reference-input.js) 启用 3 级高熵预览（中段异常聚簇 `[L<n>]` 窗口、白名单扩展名零 AST 声明骨架、160 KiB 内 2 层浅 JSON 摘要）及双缩小门禁（`history_search`/`history_read` 默认放宽至 500 chars）；[history.js](lib/history.js) 与 [tools.js](lib/tools.js) 在 `history_read` 读取图片时默认返回 SHA-256 校验元数据（保留 `rawBase64: true` 兼容）。
- **多模态防线闭环（`IMAGE_OFFLOAD_REQUIRED` 协同、`stripImagesForSummary` 降级与双水位批量图片卸载）**：[image-budget.js](lib/image-budget.js)、[meter.js](lib/meter.js)、[summary-budget.js](lib/summary-budget.js)、[summary.js](lib/summary.js)、[region.js](lib/region.js)、[continuation.js](lib/continuation.js) 与 [engine.js](lib/engine.js) 打通模型拒绝图片输入时的本地原生 `image/offload` 重试（最多 2 轮）与纯内存剥图降级；新增热点配置项 `maxVisibleAttachmentBytes`（默认 16 MiB）与 `maxVisibleImages`（默认 24）并在 [config.js](lib/config.js)、[summary-config.js](lib/summary-config.js)、[client.js](lib/client.js) 与中英文 [配置说明](docs/configuration.md) / [English Configuration](docs/en/configuration.md) 暴露界面开关。
- **Cordis 严格代理事件总线隔离、`UNKNOWN` 脱敏诊断与 `/compact reset`（Issue #15）**：[index.js](lib/index.js) 通过顶层安全适配器向 [engine-entry.js](lib/engine-entry.js) 与 [engine.js](lib/engine.js) 桥接 `hookBus`，[hooks.js](lib/hooks.js) 与 [manual-error.js](lib/manual-error.js) 彻底消除未保护 `ctx?.root` / `ctx?.logger` 代理访问抛错；[failure-diagnostics.js](lib/failure-diagnostics.js) 将代理/非激活上下文报错分类为 `CORDIS_CONTEXT_ERROR` 并为 `UNKNOWN` 补充限域脱敏栈顶帧与 `safeDetail`；[command-compact.js](lib/command-compact.js) 与 [state.js](lib/state.js) 新增 `/compact reset` 安全清除熔断与失败计数（含无未决恢复事务时 `STATE_INVALID` 原子重建）。
- **审计误判收窄、明确时长单位与持久化权限/`fsync` 加固（Issue #11 后续 / #14 / #16 / #17）**：audit.js 在 `ACTION_DIRECTIVE_RE` 补齐 `改为/改成/设为/设置为`、消除 `auditInstructionProvenance` 空核通配 Bug、在 `isBareShortVerbSource` 豁免无对象无否定孤立情态词（`需要`/`must` 等，保留 `别重启`/`需要重启这个模块` 严检）、补全受限 `避免/杜绝/免于` 并显式排除双重否定与目的状语（`为了避免死锁，必须加锁`）、补齐 `年/years?/yrs?`·`个月/months?`·`周/星期/weeks?` 明确时长单位并排除中文日期/时间序数；[audit-reject.js](lib/audit-reject.js) 与 [journal.js](lib/journal.js) 对齐 POSIX `0o700` / `0o600` 权限，[history.js](lib/history.js) 在原子提交后追加 POSIX 父目录 best-effort `fsync` 并在中英文 [故障排查](docs/troubleshooting.md) / [Troubleshooting](docs/en/troubleshooting.md) 说明 Windows 与 POSIX 权限差异；[index.js](lib/index.js)、[region.js](lib/region.js)、[summary-budget.js](lib/summary-budget.js) 与 [continuation.js](lib/continuation.js) 统一 `compaction-basic` 共存提示并透传 `microcompactRepeatedReadMinChars`。
- **兜底被拒诊断、纯 `coverage` `CONSTRAINT_LOST` 引导与多候选顺延（Issue #18 & #11 遗留）**：audit-fallback.js、[summary.js](lib/summary.js)、[engine.js](lib/engine.js)、[continuation.js](lib/continuation.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 过滤不可兜底硬拦截、按实际阻断冲突数排序多候选并在耗尽后顺延尝试，失败或被拒时输出结构化 `warn` 日志与脱敏 `auditFallback: { used: false, skippedReason, blockingCount, maxConflicts }` 诊断字段；[failure-diagnostics.js](lib/failure-diagnostics.js) 为纯 `CONSTRAINT_LOST` 补充可操作中文热关闭 `auditBlockOnLoss: false` 引导，同时继续守住极性/溯源/进度/Section 6 强红线。
- **记忆策略重放门控与并发中止排空加固**：[memory-policy.js](lib/memory-policy.js) 重排 `restoreRetiredDecisionsBatch` 优先走当前 `byMap` O(1) 升级并门控 `getLegacyByMap()`，补充 `legacyLastSeq` 覆盖上界追踪并在会话末尾纯追加轮次安全复用历史重放缓存；[concurrency.js](lib/concurrency.js)、[history.js](lib/history.js) 与 [engine.js](lib/engine.js) 为 `runConcurrentPool` 补齐 `AbortSignal` 受限排空等待（`DEFAULT_ABORT_DRAIN_TIMEOUT_MS`）及 `CompactionArchive.writeSpan` / `atomicArchiveWrite` 中止短路，消除并发提前达标终止时滞后写盘导致的竞争。
- **发布验证**：全量通过 `npm run check`、`npm run pack:release` 与真实 DSH 宿主测试矩阵（`100` 套 / `1,497` 项用例，`0` 失败）。

## [0.5.0] - 2026-11-23

- **归档无损 `zstd` 瘦身与存储治理**：[history.js](lib/history.js)、[storage-path.js](lib/storage-path.js) 与 [attachments.js](lib/attachments.js) 默认使用 Node.js 24 原生 `zstd` 无损压缩新建/迁移归档并设置最小权限（目录 `0o700`、文件 `0o600`），同时向下兼容明文与 `.zst` 双读；新增 `archiveWarnBytes` 软告警阈值、[index.js](lib/index.js) / [client.js](lib/client.js) 设置页只读存储统计面板（总归档字节、历史会话与附件数量、可回收占用）、按需手动无损压缩历史归档与保守 fail-closed 孤儿归档清理。
- **启发式审计受控分层兜底与重建增强**：[reconstruct.js](lib/reconstruct.js) 扩展处理引号/冒号规则、数值纠偏与局部极性冲突重构；新增 audit-fallback.js 与配置项 `auditExhaustionPolicy`（默认 `'fallback'`，可选 `'block'`），仅当主/备模型链穷尽且至少完成 1 次真实纠偏重试后，对剩余启发式争议规则启用确定性 `<pinned-source-rules>` 外置拼装兜底（继续严格拦截结构损坏、非可信注入/已撤回授权伪造、进度事实冲突与截断），并将降级状态通过 [summary.js](lib/summary.js)、[continuation.js](lib/continuation.js)、[engine.js](lib/engine.js)、[progress-tracker.js](lib/progress-tracker.js) 与 [failure-diagnostics.js](lib/failure-diagnostics.js) 透传至诊断与进度快照。
- **后台会话记忆短限时复用、按周期重置配额上限与设置页消歧**：[session-memory.js](lib/session-memory.js) 新增 `waitForWithin`，在压缩触发时短限时等待并复用已在运行中的后台记忆（零重复 LLM 请求）；[engine.js](lib/engine.js) 将 `sessionMemoryMaxCallsPerSession` 语义改为按压缩周期计费并在成功提交 Weave 压缩或采用 `bili` 迁移后重置当前周期计数（同时保留单调累计 `totalCallsUsed`）；设置页（[client.js](lib/client.js)）与中英文 [配置说明](docs/configuration.md) / [English Configuration](docs/en/configuration.md) 明确区分“后台会话记忆”与“长时闲置自动压缩”。
- **跨版本检查点重放 `MEMORY_SOURCE_UNAVAILABLE` 兼容与脱敏子原因（Issue #13）**：audit.js 导出 `v0.4.4` 前引号切分器 `sourceEvidenceSentencesLegacyQuoteSplit`，[memory-policy.js](lib/memory-policy.js) 在不削弱缺失事件、SHA-256 篡改与非用户来源 fail-closed 护栏的前提下兼容历史 `。」`/`。”`/`."` 引号切句检查点并升级新版坐标、兼容参考通道白名单（如 `wechat` / 内置裸记忆块）与历史规则漂移；[source-refs.js](lib/source-refs.js) 兼容 `sourceLayout` 剥离行首列表符间隙；[failure-diagnostics.js](lib/failure-diagnostics.js) 为 `MEMORY_SOURCE_UNAVAILABLE` 输出白名单脱敏 `subReason`（`missing_event` / `sha_mismatch` / `fragment_mismatch` / `source_part_mismatch` / `non_user_source` 等），严禁泄露正文。
- **中文极性误判收窄（Issue #11）**：audit.js 对无对象、无否定、无条件、无数量约束的孤立裸短动词（如 `重启` vs `不用重启`、`restart`）跳过极性误判；将 `hasPolarityConflict` 混合极性逐段比对入口阈值从 `0.9` 放宽至 `Math.max(limit, 0.7)` 并在 `CN_MODAL` / `NEGATION` / `STRONG_DIRECTIVE_RE` / `GOVERNING_NEG_BEFORE_BRACKET_RE` 补齐 `不许`（漏留或翻转禁止半句及 `别重启` / `重启服务` / `do not restart` 仍严格拦截）。
- **发布验证**：全量通过 `npm run check` 与真实 DSH 宿主测试矩阵（`93` 套 / `1,455` 项测试，`0` 失败）。

## [0.4.5] - 2026-11-23

- **`billion-context` 并存 / 本地代理残留多信号探测、前台弹窗告警与服务端早停（Issue #11 跟进）**：新增 [bili-conflict.js](lib/bili-conflict.js)，在不误报纯历史 `<bili-snapshot>` 会话及 Ollama 等合法本地服务（`127.0.0.1:11434`）的前提下，结合同进程标志（`__BILI_DSH_COMPACTION_VERDICT__`、`__BILI_DSH_COMPACTION_GATE_TELEMETRY__`、`biliBasicCompactionPolicy`、启用配置行）与运行时代理残留信号（`SUMMARY_FOREIGN_BILI_FORMAT`、`413 preflight_compress_failed`、`payload core text alone is`、`bili` 回环供应商 URL）汇总脱敏 `biliConflict`；通过 [index.js](lib/index.js) `status` / `get` RPC 透传给 [client.js](lib/client.js)，在输入框上方（`conversation.input.dock`）弹出可暂关闭并保留常驻警告条/重开按钮的前台 `alertdialog` 弹窗及设置页提示条（明确告知停用 `billion-context`、还原 `baseUrl` 并彻底重启 DSH），同时在 [engine.js](lib/engine.js) 于触发压缩/迁移/续传/重试前直接抛出 `BILI_COEXISTENCE_CONFLICT` 避免空烧摘要重试额度。
- **Snip 零副作用防呆与自适应高收益裁剪**：[engine.js](lib/engine.js) 在 `agent/pre-step` 与 `agent/request-error` 对非上下文溢出类或无法通过裁剪自救的失败（`SUMMARY_FOREIGN_BILI_FORMAT`、`BILI_PROXY_CONFLICT`、`BILI_COEXISTENCE_CONFLICT`、`401/403`、`RECOVERY_REQUIRED`、配置/状态/归档异常等）跳过 `_emergencySnip`，且在真正写入 `commitSnip` 前先基于 `plan.projectedRemainingTokens` 校验能否实际压回 `messageBudgetTokens` 以内，救不回时以 0 归档写入、0 surface 改写直接中止，并对同一 `(openTurn, replaceGeneration, nodes.length)` 状态去重；[snip.js](lib/snip.js) 新增 `allowAdaptiveMaxSpans`（默认保守 `maxSpansPerRescue=4` 不变，不足时按高收益跨度自适应放宽至 `24` 并保持时间正序交付）与 `canMeetTarget`。
- **统一 HTTP `413` / 非标准窗口溢出识别与 `bili` 代理分流**：将 `CONTEXT_WINDOW_EXCEEDED`、`httpStatus/status/statusCode === 413`、`model window` / `payload too large` / `oversized content` 统一至 [bili-conflict.js](lib/bili-conflict.js)，打通 [summary.js](lib/summary.js)、[progress-tracker.js](lib/progress-tracker.js) 与 [engine.js](lib/engine.js)（`agent/request-error` 与 `_isRecoverable`），使真实上游 `413` 进入溢出压缩或有效 Snip 自救后 `{ kind: 'retry' }`；同时严格分流 `bili` 本地代理预检拒回（`preflight_compress_failed` 等），直接记为 `BILI_PROXY_CONFLICT` 并抛出可读排障引导，绝不空转重试或触发无效 Snip。
- **诊断明细与 README 安装互斥重启指引补齐**：[audit-reject.js](lib/audit-reject.js)、[continuation.js](lib/continuation.js) 与 [engine.js](lib/engine.js) 在 `audit-reject/` 记录中补全脱敏 `trigger` 字段，并在 `_persistResumableInterrupted` 因错误或超时中断时同步顶层 `sessionState` 的 `failures`、`stopped` 与 `lastFailureCode`；在双语 [README](README.md) / [README.en.md](README.en.md) 安装区顶部新增面向 AI 安装助手的冲突检查、先询问用户及“彻底重启 DSH”提示，同步补充中英文 [故障排查](docs/troubleshooting.md) 与 [Issue #11 回归测试](test/issue11-v045-bili-snip-413.mjs)。

## [0.4.4] - 2026-11-23

- **压缩后确定性工作区重注入、聚焦压缩与程序化钩子（Phase A）**：在 [file-reinject.js](lib/file-reinject.js) 新增零 LLM 费用的压缩后本地最近活跃工作区文件重读与重注入（`postCompactReinjectEnabled` 默认开启，最多 5 个文件 / 24 KiB，远程或合成会话自动跳过并严格防路径逃逸/敏感文件泄漏）；[command-compact.js](lib/command-compact.js) 与引擎新增一次性 `/compact <focus>`（及 `/compact -- <focus>` 消歧）聚焦指令（严格保持 6 个内置子命令不变）；支持同进程 Cordis 事件 `weave/pre-compact` 与 `weave/post-compact`（零 `child_process` Shell 钩子）。
- **工具输出分级外置与时间触发 Microcompact / 后台会话记忆与 TTL 折叠（Phase B / C）**：新增持久化工具输出摘要存根与 `idleCompactionMinutes` 超缓存 TTL 回合优先执行零模型或局部清理（[microcompact.js](lib/microcompact.js)、[context-collapse.js](lib/context-collapse.js)），热缓存期内绝不破坏前序缓存前缀；新增默认关闭的试验性后台会话记忆（[session-memory.js](lib/session-memory.js)，`sessionMemoryEnabled: false`，严格按单会话调用上限计费防误触与源码 SHA-256 防篡改）。
- **紧急兜底 Snip 剪枝（Phase D，默认开启）**：新增 [snip.js](lib/snip.js)（`snipEnabled: true`），仅在硬预算壁垒、`>= 95%` 压力壁垒常规压缩失败或 HTTP `413` `CONTEXT_WINDOW_EXCEEDED` 时作为最后保命手段触发（绝不绕过 `_stopped` 熔断）；严格执行先归档（支持 `history_read` 回查）后在开放回合且无并发压缩锁状态下同步写入 DSH V4 规范四段式信封（`compaction/start` → `compaction/summary` → `user/message` `replace` → `compaction/end`），保护首条系统提示、近期用户原话与有效要求；设置页新增 5 项热生效配置与 `#weave-snip` 开关。
- **进度条脱敏重试原因展示（`retryReasonCode`）**：在 [progress-tracker.js](lib/progress-tracker.js)、[continuation.js](lib/continuation.js)、[engine.js](lib/engine.js) 与 [client.js](lib/client.js) 贯通 `onAttemptError` 安全错误码归一化（严格通过 `SAFE_CODE_RE` 白名单且过滤密钥/正文/泛化错误，分块提交成功或新 run 启动时清零），在 Dock 进度条 `第 {attempt}/{max} 次尝试` 旁紧凑展示中英文重试原因标签。
- **Issue #8 后续结构性边界收窄**：在 audit.js 中保留 5 道硬护栏与可见性冲突，仅在源侧剥离非限定括号备注后改用守卫式正向包含（`>= 0.75`）并阻止把具体对象授权缩成孤立裸动词；对中文逗号长句逐子句扫描防整句误杀；补入 `私密` 与仓库语境 `不公开` 识别（不放松 `COMPOUND_CLAIM_SPLIT_RE`）。
- **Issue #9 二次压缩大日志防冻死与阶段打点**：在 [memory-policy.js](lib/memory-policy.js)、[region.js](lib/region.js)、[progress-facts.js](lib/progress-facts.js) 与 [summary-budget.js](lib/summary-budget.js) 消除多检查点 `0..max(by)` 重复全历史重放并引入四索引 $O(1)$ 消重、按 `(session, seq)` 缓存索引、安全跳过 `local-script` / `date-fold` / 反转区间等外部检查点、给 `planSummaryRange` 增加有界探查与 `secondaryPrecheck` 前置早退；新增按需开启的隐私安全同步阶段追踪（[stage-trace.js](lib/stage-trace.js)，`WEAVE_TRACE_STAGES=1` 或 `debug: true`）。
- **Issue #10 预算死区修复与预检错误码落地**：消除 [config.js](lib/config.js) 中 `messageBudgetTokens` 位于 `33,001..39,285` 时 `headroomTokens` 不收敛导致新会话首条消息 5ms 预检阻断的死区（`128k` / `200k` / `1M` 基线数值零变化），并为 `resolveCompactSpec` 与 [state.js](lib/state.js) 补齐 `COMPACTION_INVALID_BUDGET`、`COMPACTION_RETAIN_EXCEEDS_THRESHOLD`、`STATE_INVALID`、`STATE_UNAVAILABLE` 及 [failure-diagnostics.js](lib/failure-diagnostics.js) 中文排障引导。
- **Issue #11 全组修复**：收紧 audit.js `不可` 排除 `不可逆`/`不可或缺`/`不可避免` 等复合形容词、保护引号内名词性纪律引用（如 `维持「上正主前门表」纪律`）、提升无关跨段低重合 `polarity` 防误判门槛并保留完整条件句上下文以严拦条件极性反转、支持 `420（不是 386）` 显式数值更正且严拦旧值回退；[engine.js](lib/engine.js) 幂等记录迁移/续传/崩溃恢复失败，在 `recoverPending` 接管残留 `running` 记录时递增 `consecutiveFailures` 与 `state.failures`（记录 `INTERRUPTED_CRASH`）并在达阈值后转入 `paused_failure` 终止无限自动重试循环；[foreign-fold.js](lib/foreign-fold.js) / [validate.js](lib/validate.js) / [prompt.js](lib/prompt.js) 检出 `<bili-snapshot>` / `[Compressed conversation section]`（`SUMMARY_FOREIGN_BILI_FORMAT`）、注入定向纠偏并在诊断建议提示排查残留 `bili` 本地代理；[audit-reject.js](lib/audit-reject.js) 增加 `256 KB` 单文件渐进截断与 `4 MiB` 总目录滚动清理上限。
- **Issue #12 条件句前缀规范化、时间状语与近重复规则防串味**：audit.js 修复句末标点与收引号（`。」`）被拆断问题，`conditionParts()` 在识别前统一规范化剥离 `>`、列表符、首尾 `seq` 引用、单对成对引号及 `**`/`__` 加粗标记（同时保持多引号并列片段独立切分）；补齐 `在…(之后|以后|之前|以前|完毕后|完成后|结束后|时|的时候)`、`每当`、`一旦`、`等(到)…(时|的时候|后|之后|以后)` 触发词并拦截 `之前`/`之后` 方向反转，防止 `昨天`/`刚才`/`上次` 等过去叙事误报条件丢失；`ownedByPeer` 保留 `peer` 的 `seq` 归属、消除 `lineCov + 0.05 > 1.0` 悬崖并结合本规则独立有效支撑消除近重复规则互相串味（真漏删近重复要求仍严格拦截）。
- **发布验证**：全量通过 `npm run check`（`239` 个发布源文件）与真实 DSH 宿主测试矩阵（`88` 套 / `1,402` 项测试，`0` 失败）。

## [0.4.3] - 2026-11-22

- **裸非用户记忆注入隔离与 `extraReferencePrefixes`（Issue #7A）**：在 `lib/instruction-source.js` 与 `lib/source-provenance.js` 中自动识别多行独立记忆注入头（如 `===== 长期记忆 =====`、`===== Long-Term Memory =====`、`【记忆导引】` 等且严格要求换行后含正文，避免单行普通用户提问误判），并新增可配置前缀数组 `extraReferencePrefixes`（2–200 字符、最多 64 项，经 `AsyncLocalStorage` 按引擎/策略并发隔离并自动失效 `instructionRanges` 边界缓存）；隔离内容在压缩投影时封装为 `<untrusted_reference kind="reference-prefix">`，全链路排除出 Section 6 `preserved` 与用户要求/极性/闲置输入判定。
- **修复 `repairFeedback` 触发本地 `CONTEXT_WINDOW_EXCEEDED`（Issue #7B）**：`renderRepairFeedback` 严格遵守 `maxBytes` UTF-8 字节上限；`planSummaryRange` 默认预留受控修正反馈余量（`DEFAULT_REPAIR_FEEDBACK_HEADROOM_BYTES = 8704`，按窗口上限 `25%` 封顶并在单组过大时自动回落至完整 `limit` 避免误报 `SUMMARY_GROUP_TOO_LARGE`）；新增 `buildFittedSummaryRequest` 在重试拟合超限时按序裁剪 `issues`、压缩 `repairFeedbackMaxBytes` / `SUMMARY_NOT_SMALLER` 提示并在必要时省略历史反馈（同时保持 `requestLimit` / `capacityLimit` / `assertSummaryCapacity` 契约不变）。
- **来源审计（Provenance）增强、词序无关、`auditProvenanceBlock` 与精准诊断（Issue #8A/8B/8C）**：扩充中英文否定/待批/前置条件授权模式（如`除非`/`前置条件`/`未经`/`之?前不得`/`后才可`与 `prerequisite`/`before`/`only after`）；剔除 `seq #N` 位置引用后再匹配授权词组以实现词序无关；仅在可信用户原文中识别常见口语同意与同条行动指令、严格跳过纯疑问句与 `注意`/`先问我` 警告句、支持口语撤回（`revokedGrants`）、复合授权拆分（防夹带未授权动作）与动词族强校验 + 仓库收尾同义改写；新增 `auditProvenanceBlock`（默认 `true`，仅警告模式仍对命中 `untrusted-source`/`revoked` 保持强拦截），并在报错、`failureExplanation` 与 `FailureDiagnostics` 中直接透出触发摘要原句、`reason=provenance` 与 `kind`。
- **自动压缩熔断分级放行、闲置免阻断与反馈交互面板**：
  - 闲置压缩 `_compactBeforeResume` 遇激活熔断器时记录告警并跳过而不抛出 `COMPACTION_STOPPED`，不阻断日常对话（仍受硬请求预算红线保护）。
  - 新增 `pressureBreakerAction` 配置与热生效设置项（`'confirm'` 默认确认放行 / `'degrade'` 预算内告警放行 / `'block'` 严格阻断）；持久化 `breakerBypassed`、`lastFailureCode`、`lastDiagnosticId`、`lastDiagnosticPath`，并在成功压缩、手动重试、还原备份及恢复后通过 `clearBreakerState` 一键清理。
  - 新增 `retry-compaction` 与 `bypass-breaker`（需两步确认）RPC；输入框上方进度卡片在熔断时展示错误码、诊断 ID、高成本计费提示、「手动重试压缩」、「继续对话（两步确认）」/「恢复拦截」、脱敏诊断复制与反馈问题入口（`RECOVERY_REQUIRED`、待续传与 `total >= messageBudgetTokens` 红线永不放行）。

## [0.4.2] - 2026-11-22

- **修复 Section 6 占位符写进标题导致结构校验误拒（PR #3 by `@qqGit-0528` 与跟进完善）**：采纳 `@qqGit-0528` 在 PR #3 中的修复并在 `lib/prompt.js` 与 `lib/validate.js` 中补全双语对称逻辑：英文提示词同步明确保留 `## 6. All User Messages` 标题并将 `[filled by engine]` 写在正文；`ZH_SECTION_TITLE_VARIANTS[5]` 补齐 `[engine-filled]` / `engine-filled` 与 `ENGINE_PLACEHOLDER_RE` 对称匹配；`materializeUserMessageSection` 仅在标题命中占位符正则时才规范化第六节标题（结合 `language` 与标题/第 7 节 CJK 语境输出 `## 6. 全部用户消息` 或 `## 6. All User Messages`），确保 `## 6. 所有用户消息` 等合法自然中文标题不再被 `language='en'` 误改。
- **直接选择摘要推理强度与阶梯向下回退（Issue #5）**：`summaryReasoningEffort` 新增直接档位 `minimal`、`medium`、`high`、`xhigh`、`max`（共 8 项配置，默认仍为 `low`），设置页下拉框同步更新并支持跨路由直接下发；新增 `resolveModelInfo` 能力预检、按 `ctx.llm` 隔离的有界拒绝缓存（`max → xhigh → high → medium → low → minimal → none → 省略`）以及流抛错/结束块 `UNSUPPORTED_REASONING_EFFORT` 单计费边界内运行时逐级降档与诊断指引。
- **第三方桥接通道隔离与 `CONSTRAINT_POLARITY_LOST` 诊断升级（Issue #6）**：内置将 `wechat`、`qq`、`wechat-bridge`、`qq-bridge`、`im-bridge` 纳入 `REFERENCE_CONTEXT_KINDS` 非用户参考通道，新增 `extraReferenceSourceKinds` 配置项（通过 `AsyncLocalStorage` 按引擎/策略并发隔离，严禁传入 `'user'` 与 `'compact-checkpoint'`）；在全部 `CONSTRAINT_POLARITY_LOST` 报错与 `failureExplanation` 中携带脱敏的 `seq` 与 `source` 元数据，并说明即便关闭 `auditBlockOnLoss` 极性拦截仍严格生效及对应排查路径。
- **`dsh-world` 共存与桥接排查文档（Issue #4）**：在双语 `README` 与 `troubleshooting` 中补充与 `dsh-world`（`compactionSwapped` / `dsh-world/compaction`）共存方案（通过 World Console 还原 DSH 预设或设置 `replaceCompaction: false`，保留日记/`memory_find`/记忆注入）及第三方桥接通道隔离配置说明。
- **回归测试**：新增 `test/hotfix-v042.mjs` 专项回归套件并同步更新 `test/w3-concurrency-config.mjs` 与 `test/client-progress.mjs`。

## [0.4.1] - 2026-11-22

- **修复多块自动压缩过早触发接续死锁（`compactIfNeeded`）**：在 `compactIfNeeded` 串行与并发多块压缩路径中，只有当上下文降至 `<= reductionTarget`（或剩余可压分块耗尽 / 未能继续缩减）时才结束批处理，并将 `_compactChunksConcurrent` 的 `stopBelowTokens` 设为 `reductionTarget + 1`；避免第 0 块刚跌破 `thresholdTokens` 但仍高于 `reductionTarget` 时提前退出批处理并误触发分页接续。
- **修复零进度 `continuationPending` 锁死普通 `/compact`**：新增 `_readPendingContinuationAcceptedPages` 读取磁盘 `continuation-progress` 已接受页数（损坏或校验异常时严格 fail-closed 不清理）；当普通手动 `/compact`（非接续/闲置/主动/显式范围且非既有接续会话）遇到 `acceptedPages === 0` 的残留锁时自动解除内存状态锁（保留磁盘账本）并按普通分块压缩完成；当自动压缩已提交分块后可选接续在 Page 0（`acceptedPages === 0`）失败且上下文低于 `thresholdTokens` 时同步清理零进度锁。
- **修复已暂停/耗尽接续状态低于阈值时误阻断日常对话（`agent/pre-step`）**：当 `resumableCompaction` 处于 `paused_budget`/`paused_failure` 或遭遇零新请求耗尽的 `CONTINUATION_CALL_BUDGET` / `COMPACTION_STOPPED` 时，只要当前上下文低于 `thresholdTokens` 即记录告警并放行用户消息正常对话（零额外模型调用），同时严格保持 `>= thresholdTokens` 与直接调用 `compactIfNeeded('pressure')` 的阻断与预算校验不变。
- **回归测试**：新增 `test/hotfix-continuation-trap.mjs`，离线与宿主集成测试扩展至 **64 套**。

## 0.4.0 — 2026-11-22

- **实时压缩进度卡片与统一中断续压（方案 A）**：在对话输入框上方（`conversation.input.dock`）新增与输入框等宽、适配 DSH 主题变量的实时进度卡片，支持单调总进度、块号/Token 实时刷新与主动 `[暂停]`；手动、自动、闲置压缩或迁移中断后均持久化断点，打开会话即见进度与 `[继续压缩]/[继续转换]`/`[放弃]`，继续发消息自动从断点接续（严格遵守分页预算与失败熔断红线）；新增 `/compact resume`、`/compact cancel`、`/compact discard`。
- **`billion-context` 一键备份迁移与原子还原**：仅在检测到 `billion-context` 折叠块的会话显示「兼容转换为 Weave」入口；转换前自动建立不可变基线 SHA-256 完整备份并支持多波次滚雪球压缩；支持本地时区备份选择、路径一键复制与在线/离线安全还原（缺 `stockAdapter` 时拒绝假成功并明确提示）。
- **可控并发提速与推理降档**：新增热生效 `summaryConcurrency`（1–6 并发，默认 2，受控并发生成审计 + 按块序串行原子提交，遇 HTTP 429 自动降回并发 1 冷却，暂停或鉴权失败联动中止在途槽位）、`summaryReasoningEffort`（默认 `low`，避免继承主会话高推理档位）、重复大文件读取投影去重以及多页接续并行 Map-Reduce。
- **保留审计治理与 Issue #2 修复**：设置页新增热生效 `auditBlockOnLoss` 开关（设置入口更名为「上下文压缩」）；修复 `<system-reminder>` / `AGENTS.md` 被误当成用户约束导致 `CONSTRAINT_LOST`（[#2](https://github.com/NightFrost42/dsh-compaction-weave/issues/2)）并免疫反引号/代码块字面量；修复中文多子句极性误判（`CONSTRAINT_POLARITY_LOST`）及双语九段标题与体积缩减重试反馈。
- **P0/P1 崩溃自愈与并发安全加固**：冷启动在宿主写入 `session/end-seed` 前自动闭合 `phase: 'started'` 及无日志尾随孤儿 `weave-` 压缩锁，`agent/status` 与 `latestEndSeedSeq` 对齐解除旧死锁；冷会话迁移期间拦截并发新回合（`keepInbox: true`）；`weave-state.json.lock` 增加死进程 PID 自动回收；可选层级折叠 `_tryHierarchicalFold` 异常平滑跳过不熔断；细化 4 类忙碌诊断并补齐多 preset 路由与空闲轮询缓存优化。
- **验收基线**：离线与真实 DSH 宿主测试扩展至 **63 套 / 1,211 项检查全部通过（0 失败）**。

## 0.3.4 — 2026-11-21

- **npm `latest` 分发渠道与双语文档更新**：在 `README.md` 与 `README.en.md` 顶部加入绑定 `latest` 标签的 npm 徽章，将推荐安装与升级方式调整为直接安装 npm 包 `dsh-compaction-weave`（`dsh plugin --profile web add dsh-compaction-weave`，自动接收更新提示并免 `allowBuilds`），保留离线 `.tgz` 方案并同步更新 `docs/troubleshooting.md`、`docs/en/troubleshooting.md` 升级命令示例。
- **自动发版工作流（`.github/workflows/release.yml`）**：推送与 `package.json` 匹配的 `v<version>` 标签后自动运行 Windows / Linux 校验与 DSH 宿主兼容矩阵，并通过 npm OIDC Trusted Publishing（自动生成 Provenance 溯源证明，免长期 `NPM_TOKEN`）发布到 `latest`（或预发布 `next`），同时创建或更新 GitHub Release（`--latest` + 全部 5 个产物含无版本号 `dsh-compaction-weave.tgz`）；支持 `workflow_dispatch` 的 `dry_run` 预演。
- **发布文档路径修正**：更新 `docs/development.md` 与 `docs/en/development.md` 中的手动发布命令示例为 `./dist/...` 相对路径前缀（适配 npm 11+），并补充 Trusted Publishing 配置说明。

## 0.3.3 — 2026-11-21

- **修复技术术语被误判为数值约束（[#1](https://github.com/NightFrost42/dsh-compaction-weave/issues/1)）**：在 `lib/audit.js` 中为 `numericFacts` 与 `scalarRequirement` 增加 `isNonQuantityTechTerm` 校验：紧贴数字的大写单字母时长符号（如 `3D`、`2D`、`3M`、`6S`、`2H`）不再被当作时长单位（小写 `3d`/`30s`/`5m`/`2h` 与 `3 days`/`3天` 保持不变）；缺少存储/内存/配额类上下文的独立 `5G` 不再被当作 `5gb`（`备份上限 5G`、`5GB` 及 `25G`/`8GB` 等真实容量约束不受影响）。
- **回归测试**：在 `test/constraint-scope.mjs` 新增 14 项针对 `3D`/`2D`/`5G` 等术语与真实容量/时长边界的回归用例，离线全量测试 **955 项 0 失败**。

## 0.3.2 — 2026-11-19

- **正式稳定版发布与渠道调整**：将包版本升级为 `0.3.2` 正式版，将 `publishConfig.tag` 调整为 `latest`；同时更新发布脚本 `scripts/release.mjs`，每次打包同步输出无版本号副本 `dsh-compaction-weave.tgz` 与带版本号 `dsh-compaction-weave-0.3.2.tgz`，支持 `releases/latest/download/dsh-compaction-weave.tgz` 固定升级入口。
- **宿主兼容放宽与公开接口平滑降级（`strictHostFingerprints: false`）**：将 `engines.dsh` 从 `>=0.2.2-rc.1 <0.3.0-0` 放宽至 `>=0.2.2-rc.1 <1.0.0-0`（覆盖 `0.2.x–0.x`）；新增 `strictHostFingerprints` 配置（默认 `false`）：在无条件阻断未恢复 `.rollback`/`.tail` 原子日志与保留前置归档的前提下，当 DSH 小版本更新调整私有持久化方法时发出一次兼容提示并自动降级为公开 `Session.append(..., { surfaceOp: { op: 'replace' } })` + `sessions.flush()`，避免无关宿主小更新造成插件停机（设为 `true` 时保留严格方法指纹白名单拦截）。
- **第一级零模型调用工具输出折叠（`observationMaskingEnabled`）**：在压力触发下先把尾部外超过 `4000` 字的非报错工具结果归档并折叠为首尾预览与 `history_read` 指针，重新实测达标则直接结束、免去一次摘要模型调用（实测重工具输入压力压缩由 `1 → 0` 次调用、`7329 ms → 19.36 ms`）；不足达标时不污染可见前缀以保 KV 缓存，同时严格限制溯源链深度上限（`< 63`）、单批引用配额（`<= 3840`）及写盘错误 `surfaceMutated` 传播。
- **同模型路由原样前缀复用（`preservePrefixCache`）**：当摘要路由与主会话持久路由一致且预算允许时，保持前缀消息逐字节不变（配对实测从 `60%` / `654 B` 提升至 `100%` / `12,215 B`）；遇到溢出时按原文上限折半并平滑退回外部坐标投影；标准检查点自动附带 `History archive: <compactionId>` 指针与涉及文件列表，超出体积限制时依次精简文件列表或指针行。
- **结构化通道隔离与通用审计（正则大减法）**：用宿主原生事件通道与显式 XML 标签（`<untrusted_reference>`、`<quoted_text>` 等，支持同类嵌套与闭合防逃逸、内部边界转义及 `<channel-provenance>` 清单）替代猜测性自然语言引用正则；要求审计支持按用户原始消息时序重放逐条授权与撤回出处、双侧条件比对、正反同义极性识别、词集查表 + 双字切片与通用争议句修复；进度事实收敛为与业务名词无关的显式 `key: value` 结构化校验（45 轮校验由 `1.08 ms` 降至 `0.01 ms`）。
- **闲置后先压缩与热生效设置**：保留 `0.3.2-rc.4` 引入的“闲置后先压缩”（`idleCompactionMinutes` / `idleCompactionMinTokens` / `idleRetainTokens`，1–43200 分钟自定义、供应商缓存参考说明及设置保存/恢复免重启 DSH）。
- **摘要结构解包与标量审计加固**：`unwrapJsonSectionMap` 新增对单键 JSON 包装（如 `{"handoff": "## 1. ..."}`）与围栏感知四节续传标题的安全解包，并修正 `lib/audit.js` 中“判别”复合词否定边界、行内反引号/加粗剥离（保留 `8080**2` 幂运算）及 ``基线：`listenPort 9443` `` 等空格分隔标量识别，消除切换测试中首轮结构或标量误拒重试。
- **事务备份、检索优化与全套验证**：`.rollback` 改为单趟流式复制兼 SHA-256（`2.1 MB` 提交提速 `14.2%`），归档检索支持多词并查与附件 stat 快检；新增 `test/release-billing-safety.mjs`（9 项资金/额度熔断与入口校验）、`test/astra-review-fixes.mjs`（20 项专项回归）及宿主兼容降级集成校验，全量实测 **51 套活动套件、1059 项断言 0 失败**（44 套离线 941 项 + 7 套 DSH `0.2.2-rc.3` 宿主 118 项）。完成无失真三组真实 Magpie 网关评测（**Gemini 4 Argon / GLM-5.3-Flash / DeepSeek-V4.1-Flash / GPT-6.1 Sol**，其中 `auto/gpt-6-astra` 在官方 Codex CLI 下深度参与代码与基准审计，因网关仅限 Codex 客户端直接访问 `auto/gpt-6-astra`，DSH HTTP 对标槽位依不伪造请求头原则分别采用 `2-2/gpt-6.1-sol` 与 `auto/gpt-6.1-sol`）：32 分支单模型独立对标（Weave `8/8`、**175/176 = 99.43%**，`w2` 零调用均耗时 `35.8 ms`）、5 轮连续压缩 `C1–C5` × `R1–R6` 缓存恢复与速度对标（`R2–R6` 稳态命中 `97%–99%`，GLM 压缩总耗时比 `dsh-basic` 快 `4.01×`），以及 19 次跨模型连续切换（Weave **4/4** 一次过审、`226/226 = 100%`），详见 [测试记录](docs/testing.md)、[docs/benchmarks/v0.3.2-tests.json](docs/benchmarks/v0.3.2-tests.json) 与 [docs/benchmarks/v0.3.2-live-four-way.json](docs/benchmarks/v0.3.2-live-four-way.json)。

## 0.3.2-rc.4 — 2026-11-17

- 作为候选基线提交（`a41b41a`），引入“闲置后先压缩”（`idleCompactionMinutes`）预设与 1–43200 分钟自定义设置、设置损坏保护与运行期并发配置快照隔离、历史锚点/约束/状态修正，归档前通过 67 套 / 2064 项基线测试（留存于 `docs/benchmarks/rc4-tests.json`）。

## 0.3.2-rc.3 — 2026-11-14

### 宿主兼容与接口适配

- 将 `engines.dsh` 兼容范围扩宽为 `>=0.2.2-rc.1 <0.3.0-0`（覆盖 `0.2.2-rc.1` 起的 `0.2` 系列含预发布版，不含 `0.3.0` 预发布版）。
- 核验并纳入 DSH `0.2.2-rc.2` / `0.2.2-rc.3` 新增批量输入与单事件快照校验辅助函数后的 `Session.append` 实现指纹（保留 `0.2.2-rc.1` 指纹）；`Session.commit`、`Session.publicationEntry`、`SurfaceManager.validateNext`、`SurfaceManager._processDelta`、JSONL 后端与句柄受检方法、官方 `/compact` 命令及 `token-meter` 实现保持不变。
- 诊断元数据中的 `supportedDshVersion` 现记录兼容范围字符串 `>=0.2.2-rc.1 <0.3.0-0`，`actualDshVersion` 保持 `null`（可在反馈时手动补充实际宿主版本）。
- 未知宿主写入实现仍会在发起摘要请求或执行事务性历史替换前拒绝压缩，并保留已有恢复材料；本次不改动压缩、冷读、预热或重生成策略。

### 测试与 CI

- 新增真实宿主事务与版本范围测试套件（8 项检查）：覆盖 `rc.1` / `rc.2` / `rc.3` 及后续 `0.2` 范围准入、旧版与 `0.3` 预发布版拒绝、原生持久化提交与本地归档回读及重开、提交前失败回滚、提交后发布异常保留持久化结果并在冷启动时清理决策、物理尾部中断从已校验备份恢复并关闭生命周期后重开、未知 `append` 在摘要请求前拒绝，以及批量/单条 `append` 后的完整压缩与回读（不调用付费模型）。
- 实测通过全部离线（50 套、1597 项）与真实宿主集成（6 套、101 项）共 **56 套、1698 项**测试（0 失败）：Windows（Node.js 24.21.0）分别完成 DSH `0.2.2-rc.1` 与 `0.2.2-rc.3` 实测，Linux（Node.js 24.9.0）分别完成 DSH `0.2.2-rc.2` 与 `0.2.2-rc.3` 实测；明细记录于 `docs/benchmarks/rc3-host-compatibility.json`。
- GitHub Actions 保留原有离线矩阵，并新增 Windows / Linux × DSH `0.2.2-rc.1` / `0.2.2-rc.3` 隔离宿主测试矩阵。

## 0.3.2-rc.2 — 2026-11-14

### 修复

- 修正已复现的要求与进度审计误拒：明确关联来源序号和被最新进度取代的旧快照，区分历史转述、当前状态、缺少证据与未来动作，减少合格摘要的重复生成。
- 保留参数修订、独立禁止事项及协调动作列表中的否定范围；转折后的新相反动作、错误当前值和错误下一步仍会被拦截。
- 将产物完成谓语与第一步动作绑定到所属工作项，避免报告、图表和扫描状态串扰；已有原始来源 ID、哈希与存储格式保持兼容。
- 摘要服务未返回 `usage` 或失败时适配器合成全零用量时，传入 `null` 并将尝试记录标记为 `usageKnown: false`（不写入虚构零用量字段）；成功响应返回的真实零用量、正数与缓存用量仍正常保留。
- 补齐真实失败摘要重放与否定范围、旧快照边界回归；“并非……”“不是……而是已被取代”等复杂中文间接否定仍为已知识别边界。
- 移除旧版独立的 `/context-continue` 手动接续命令注册及提示；常规 `/compact` 与后台分页接续机制继续保留，支持已完成页面恢复及有限重试预算。
- 失败诊断采用白名单字段补充运行环境、会话与摘要配置路由、有效设置、输入估算、重试等待与失败分类（`failureKind`）；确定性重建成功后保留关联的 `auditReports` 审计记录索引。

### 策略与验证

- 保持既有增量压缩与必要时完整合并策略，压缩后首答保持正常冷读、不额外预热；后半段检查点局部合并实验未获得跨模型一致收益，未设为默认。
- 配对费用实验计入内容、格式、语义及审计误拒导致的重生成（含未完成的内容失败分支）与压缩后 6 次接续回答，排除网络、供应商、限流、超时与断流请求失败。DeepSeek、GPT、Gemini 按返回 `usage` 与记录的网关单价估算；GLM 测试使用免费额度，未核查适用结算单价和实际账单，仅将真实返回的 `usage` 套入 DeepSeek 网关单价做情景估算。
- 最终代码在 Windows（Node.js 24.21.0、DSH 0.2.2-rc.1）通过 55 套、1690 项回归（含宿主集成），在 Linux（Node.js 24.9.0）通过 50 套、1597 项离线回归，均 0 失败。在移除独立 `/context-continue` 命令及调整诊断元数据前，基于内部 `rc.1` 打包构建完成的 **Gemini 4 Argon → GLM → DeepSeek → GPT** 联网验收共执行 4 次压缩（各 1 次摘要请求，无重生成）、24 次模型切换与 60 次 HTTP 请求，728 / 728 个状态字段和 77 / 77 项流程结构检查通过。

### 文档与发布

- 修订中英文 README 与原理、测试、排障、反馈文档，集中说明适用边界、诊断字段含义与隐私注意事项。
- 增补双语工作原理讲解与三组静态 SVG 示意图，核对窗口预算公式、第六节近期原话预算、单目标路由、双重严格缩小检查与四类故障恢复边界。
- 整理测试记录中的条件总览表、四模型配对费用主表（逐次 token 明细收归 JSON 产物）、GLM 代理单价情景估算说明及 `0.3.1-review.35` 历史测试记录。
- 优化中英文 Issue 模板与脱敏指南：明确日志附件完全可选、保留云端 AI 分享与人工复查隐私提醒，内置跨文件一致的“信息类型＋编号”脱敏提示词。
- 提供安装包、源码包、逐文件清单和 SHA-256 校验值。

## 0.3.2-rc.1

### 修复

- 修正“进度报告：扫描已完成”被误认为报告产物完成的情况。
- 区分缺少完成证据、禁止声称完成与真正的完成声明。
- 区分是否要求生成产物与产物当前是否完成。
- 识别“生成后再更新字段”的未来动作，以及最新来源之后的假设性变化。
- 将字段未知判断限制在对应字段，避免跨批次问题覆盖已知文件数量。
- 正确识别“不允许修改”“不实际修改”等否定要求。
- 保持转折后的当前状态、错误数量和相反要求检查；原始事实身份与来源记录保持兼容。

### 发布整理

- 新增完整中英文 README、五组双语文档、项目徽章及下载入口。
- 配置 Windows / Linux GitHub Actions，执行测试、项目检查与打包验证；文件占用回归分别检查平台的重试与原错误保留行为。
- 整理并在文档中引用 `0.3.1-review.35` 历史实测的平均输入缩减 68.50% 口径、逐次 token 数据和复算公式。
- 增加中英文 Issue 模板，收集报错、回答质量下降和压缩后遗忘反馈。
- 建立源码、测试、脚本与文档的标准目录。
- 重写 README，补充配置、架构、故障排查和开发文档。
- 提供统一离线测试与可选 DSH 宿主集成测试入口。
- 添加发布内容检查、运行包、源码包与 SHA-256 清单。
- 诊断版本从包元数据读取，减少手动版本同步。

## 0.3.1-review.35

- 增量保留已有检查点和稳定前缀，在需要时合并摘要。
- 支持用户要求的修订、取消、去重与近期原话预算。
- 保存工作报告与进度来源，支持完整历史和附件回查。
- 支持大段历史的分页接续、持久化进度及恢复。
- 增加摘要失败重试、等待上限、错误提示和诊断。
- 提供摘要模型、触发比例、最小压缩幅度及重试参数设置页。

官方接口实测记录及后续修复见 [测试记录](docs/testing.md)。
