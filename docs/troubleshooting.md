# 故障排查

[简体中文](troubleshooting.md) · [English](en/troubleshooting.md)

## 摘要失败时会发生什么

当单次摘要请求超时或未通过审计校验时，插件会按配置自动重试。默认在首次请求后最多追加 2 次重试，校验失败原因会作为修正反馈一并传给摘要模型。

若重试次数耗尽仍未通过，对话界面会显示失败原因与诊断文件路径。尚未提交替换的原始上下文保持不变；后台分页接续中已完成校验的页面会保存在本地，供后续继续处理。

**部分完成后中断**　先看已提交段数和待处理消息数。遇到额度不足请核对计费，限流时等待后再试。出现 `RECOVERY_REQUIRED` 时保留记录并重启 DSH，重新打开原会话后等待恢复。若续压没有推进（`RESUME_NO_PROGRESS`），检查断点和会话状态，避免连续重试。收到暂停请求不等于工作已经停止。仅在存在可用任务断点时使用 `/compact resume`，单独的分页记录可能需要用 `/compact` 重新核验并产生摘要费用。

`MEMORY_SOURCE_UNAVAILABLE` / `sha_mismatch` 不属于摘要模型重试。有些首屏加速插件会让运行中的旧事件只剩空文本。Weave 仅在当前会话的标准 JSONL 日志仍能提供与旧检查点哈希一致的原始用户消息时回读；非空正文不匹配、磁盘也缺原文或未获支持的存储仍会停止压缩。若报错持续，请先保留日志备份，关闭相关瘦身插件并冷重开会话，勿手改哈希。`command.list` / `session/not-found` 则发生在 DSH 激活会话时，压缩还没有开始。

| 提示类型 | 处理方式 |
| --- | --- |
| 自动压力压缩失败或长工具链在空摘要后中断 | 自动压力压缩失败会**先拦下本次发送**并给出原因说明；想先继续对话，可运行 `/compact skip-once`，再重新发送消息，这条消息处理完之前不会触发自动压缩；仅事务未提交完需恢复（`RECOVERY_REQUIRED`）或超出硬预算时仍会拦截。压缩分两轮时，如果第一轮已经把上下文压到触发线以下，第二轮失败会自动警告放行并保留断点与已提交分片，且不会立刻自动重压（等再次涨过触发线或手动续传时再继续）。消息仍能放下时，Weave 可推迟可恢复问题并限制后续尝试。若持续失败，请检查摘要模型与额度；有未完成断点时使用 `/compact resume`，查状态用 `/compact status` / `/weave-status`，清窗口锁用 `/compact reset-window`，查帮助用 `/compact help` / `?`。若会话已熔断，排除原因后再执行 `/compact reset`。 |
| 摘要超时或断流 | 检查模型供应商连接状态，或在设置页适当调高等待上限与重试次数；已提交的分片与断点会自动保留（报错对象暴露结构化字段 `partialCommit: true`、`committedChunks`、`compactionIds`、`remainingSeqsCount`、`retryable` 与 `causeCode`，无需解析报错文本），下一条消息、进度卡片“继续”或 `/compact resume` 会从断点续传 |
| 压缩中途暂停、崩退或想放弃未完成断点 | 进行中可点进度卡片“暂停”或执行 `/compact cancel`（用户取消保持 `error.code === 'cancelled'`），已提交分片不会回滚（若已有分块提交，同样携带 `partialCommit: true`、`committedChunks`、`compactionIds`、`remainingSeqsCount` 与 `retryable: true`）；进程崩溃重开会话时插件会在加载前自动闭合残留锁并转为可续传断点。普通中断在下一条消息前自动续传，也可点“继续”或执行 `/compact resume`；若中断后摘要或压缩策略发生变化，自动前置续传会主动暂停（`CONTINUATION_PENDING_POLICY_CHANGED`）而不会静默丢弃已付费页面或重置调用预算，等待显式点击“继续”/执行 `/compact` 或 `/compact discard`；若因额度耗尽（`paused_budget`）或连续失败（`paused_failure`）暂停，不会阻塞正常对话，排查后可点“继续”/`/compact` 恢复，或点“放弃进度”/`/compact discard` 清除断点（完整备份不受影响） |
| 摘要并发触发 429 限流、耗时偏慢或 `UNSUPPORTED_REASONING_EFFORT` | 默认并发 `summaryConcurrency: 2` 且推理力度为 `auto`（非 Anthropic 路由有思考时压到 `low`，Anthropic 同路由跟随主会话以复用缓存，主会话未开思考时不强行开启），遇 HTTP 429 时会自动将并发降至 1 并冷却重试；直接选择 `low` / `minimal` / `medium` / `high` / `xhigh` / `max` 时若模型不支持也会自动沿阶梯向下回退并省略。若仍被拒，请在 **设置 → 上下文压缩（Weave） → 摘要执行与保留保护** 中将 `summaryReasoningEffort` 设为 `none` 或该模型支持的档位 |
| 摘要结构不完整或输出截断 | 调高摘要输出上限（`maxTokens`），或更换更适合长文本归纳的摘要模型 |
| 摘要报错 `CONTENT_FILTER` / `invalid_prompt` / 安全拒绝 | 上游拒绝了本次摘要请求。Weave 会立即失败返回（0 次重试、0 次 `omit-effort` 重发、0 次 `verbatim → compact` 降级、并发池不重入队、串行路径也不缩段重发，且不会自动切换备用摘要模型），确保被拒绝的提示不会被重复发送。**处理方式**：在 **设置 → 上下文压缩（Weave）** 中手动更换摘要模型或调整供应商路由后，点击「手动重试压缩」或执行 `/compact`；如仅需先发送当前消息，可执行 `/compact skip-once` 临时跳过一次自动压缩 |
| 日志或 `audit-reject/` 里出现 `CONSTRAINT_LOST` / `CONSTRAINT_POLARITY_LOST` / `reason=provenance` | `0.9.2` 起已停用对摘要正文的语义正则检查（不再因此告警、附加引文或写入 `audit-reject/`）；旧记录中的此类条目仅作参考。结构、近期原话逐字一致、来源通道隔离与预算检查仍继续生效。如果第三方插件注入的内容混入了近期原话，添加 `extraReferenceSourceKinds: ["memory-surface"]`（或 `extraReferencePrefixes`）做来源隔离。 |
| 自动压缩连续失败触发熔断（`COMPACTION_STOPPED`） | 失败后输入框上方卡片会显示最近根因错误码、诊断 ID 与高成本大上下文计费提示：排查设置或切换模型后点击「手动重试压缩」（成功后清除熔断计数与放行标记）；如需在预算安全线内先继续对话，可通过设置页「自动压缩熔断后策略」（`confirm` / `degrade` / `block`，默认 `confirm`）或在卡片中二次确认放行，也可随时「恢复拦截」或复制脱敏诊断摘要反馈问题；注意 `RECOVERY_REQUIRED`、待续传与超出 `messageBudgetTokens` 红线永远不会放行 |
| 同时安装 `dsh-world` 后 Weave 静默未挂载 | 若 `dsh-world` 开启了压缩接管（`compactionSwapped` / `dsh-world/compaction`），会覆盖官方 `@deepseek-ai/dsh-compaction-basic` 行导致 Weave 无法挂载。预设模式请在 World Console 点击 **概览 → 会话预设 → 还原 DSH 预设**；非预设模式设置 `replaceCompaction: false`（`dsh-world` 的日记、`memory_find` 与记忆注入均完整保留），也可搭配 `extraReferenceSourceKinds` / `extraReferencePrefixes` 隔离自定义注入，详见 [配置指南](configuration.md) |
| 闲置低水位或非真人消息唤醒疑虑 | 当上下文低于 `idleCompactionMinTokens`（闲置低水位）时，插件直接放行本次消息而不发起压缩。`idleNonHumanWakeupEnabled` 默认关闭，开启后也仅允许非真人消息触发 0-LLM 轻压缩且不授予指令权限。 |
| 发消息或执行 `/compact` 报 `COMPACTION_INVALID_BUDGET` 或 `COMPACTION_REQUEST_BUDGET_EXCEEDED` | 先核对插件版本、适配器上报的真实窗口、实际命中的 `windowProviderMap` 和主回答 `maxTokens`（可先运行 `/compact status` 查看工作窗口与触发线，或用 `/compact reset-window` 清锁重探）。从 `0.9.2` 起，宿主上报 1M、封顶 `196608`、预留 `256000` 时，按平滑比例缩放后仍有 `148608` 个消息 token。真实窗口未知时先检查宿主模型信息；若适配器偏小且您明确知晓真实容量，仅可在精确 `provider/model` 键下开启 `allowWindowMapAboveAdapter`。参见[窗口设置](configuration.md)。 |
| `missing-window` 未知窗口回退、1M 大窗口波次分块或单组工具消息过大 | 若适配器返回空对象 `{}` 且未命中映射，引擎按 Fail-Safe 回退到 `windowFallback`（`200000`），仅在**同会话+路由首次回退时**记录去重日志、`/compact` 回执附简短回退提示，并在 `CONTEXT_WINDOW_EXCEEDED` / `SUMMARY_GROUP_TOO_LARGE` 报错与诊断里显式标出 `missing-window` 与配置指引（非主摘要目标仅作诊断隔离，不污染主容量）。自 `v0.8.1`（Issue `#36` Tier 3）起，除了在 `cordis.patch.yml` 中配置外，也可直接在 **设置 → 上下文压缩（Weave） → 上下文窗口与回退** 表单热编辑 `windowFallback` 与 `windowProviderMap` 精准键或显式 `provider/*` 通配（不支持 `*` / `*/*` / 局部 glob）：<br>`windowProviderMap:`<br>`  "anthropic/*": 200000`<br>`  "anthropic/claude-opus-4": 1000000`<br>注：1M 级超大窗口（`thresholdTokens > 160000`）按波次限制每块最多 `160k` tokens 与 `48` 条用户消息属于正常防单块爆炸保护（普通 `≤ 160k` 窗口已取消 `48` 条误切） |
| 后台分页调用额度耗尽 | 排查提示原因后，输入 `/compact` 为剩余未完成页面续批一轮调用额度 |
| 从 `billion-context` 切到 Weave 后无法自动压缩，或遇到旧折叠块 | 旧会话不会自动转换，按[从 `billion-context` 迁移](#从-billion-context-迁移)的步骤处理 |
| 弹出 `billion-context` 并存/代理残留警告或 `413` `preflight_compress_failed`（`BILI_COEXISTENCE_CONFLICT` / `BILI_PROXY_CONFLICT`） | 请在插件管理页停用或卸载 `billion-context`（含 `billion-context-dsh`），检查模型供应商 `baseUrl` 是否仍指向 bili 的 `127.0.0.1` / `localhost` 本地代理并还原为直连上游地址，然后**彻底重启一次 DSH**（即使刚才已在界面里关闭过 `billion-context` 也必须彻底重启以清理内存钩子与代理端口）；普通上游 HTTP `413` / `model window` 窗口溢出由 Weave 接管重试与合法 Snip 兜底 |
| 会话恢复或写隔离提示 | 保留存储目录中的事务日志与 `.rollback` 备份，重启宿主后查看恢复结果 |
| 宿主兼容或私有方法校验提示 | 核对当前 DSH 版本是否处于 `>=0.2.2-rc.1 <1.0.0-0` 范围（正式原子事务实测覆盖 `0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3` 及 `0.2.3-alpha.2`）；在默认 `strictHostFingerprints: false` 下，若宿主小更新调整私有持久化方法，插件会在确认无未恢复 `.rollback`/`.tail` 原子日志后发出一次兼容提示并自动改走公开 `Session.append(replace)` + `sessions.flush()`；仅当设为 `strictHostFingerprints: true` 或存在未恢复原子日志时才会阻止压缩并保留恢复材料 |
| DSH Desktop `0.2.3-alpha.2+` 设置页 RPC `403 missing origin refused` / `403 owner role required` | 请升级至 `0.7.0` 并彻底重启 DSH（支持 `hostPeer` 准入与 `x-weave-rpc-token` 兜底，修复桌面端剥离 `Origin`/`Sec-Fetch-Site` 导致的 `403`）；若重装或重启后旧窗口页面 Token 已轮换，前端会提示重新加载 DSH 窗口；若在共享只读视图（如 `share-viewer`）下访问设置接口，服务端会按最小权限原则拒绝写/读配置并提示 `owner role required` |
| 设置页或对话 Dock 显示其它压缩引擎正在接管（`engineActive` 警告横幅）或第三方预设自带压缩引擎 | Weave 仅设计用于独立接管 `@deepseek-ai/dsh-compaction-basic`：**严禁**与其他压缩插件／本地压缩代理（如 `billion-context`）混用；对自带独立压缩引擎的第三方预设（如 `dsh-claude-preset`、`dsh-world` 等不含 `@deepseek-ai/dsh-compaction-basic` 的预设），Weave 会**自动跳过不硬抢**并原样保留该预设的引擎与 `/compact` 命令（相当于自动关闭 Weave）。**切勿让 AI 直接修改预设目录**（容易改坏预设配置导致原模式/对话入口失效）；如确需切换，务必先备份预设配置，或仅在预设官方支持切换回 DSH 官方压缩时再启用 Weave。**因多压缩插件混用、停用后未彻底重启 DSH、盲改预设目录或第三方自带压缩引擎预设混用导致的任何异常，本项目一律不予受理** |

## 从 `billion-context` 迁移

安装或升级 Weave 后，旧会话**不会自动转换**。按下面的顺序做：

1. 停用或卸载 `billion-context` / `billion-context-dsh`。
2. 检查模型供应商的 `baseUrl`，确认已经改回直连地址，不再指向本机代理。
3. **彻底重启一次 DSH**，清掉残留的内存钩子和代理端口。
4. 打开要转换的会话，点进度卡片上的“兼容转换为 Weave”，或执行 `/compact migrate`。

需要知道的几点：

- **转换前会自动备份**，并校验 SHA-256。用 `/compact backups` 查看备份位置。
- **还原**：JSONL 备份可以用“还原备份”或 `/compact restore [backupId]` 还原。会话正开着时，会先锁定写入，等重开会话或重载 DSH 后再还原；重复点还原会返回 `busy` / `STATE_LOCKED`，不会重复执行。SQLite 会话只导出快照，不支持原地还原。
- **会多一次全价输入**：转换后的上下文开头是全新的，第一次请求用不上之前的提示词缓存，之后恢复正常。
- **后台子智能体（subagent）的会话**没有界面，不能在主窗口里点转换。先切换到那个子会话，再执行 `/compact migrate`。
- **自动压缩没有恢复**：Weave 接管时会自动清除残留的 `disabled: true`。如果日志提示继承了 `auto: false`，请在 profile patch 里删掉它，或明确写成 `engine.auto: true`。

## 审计误拒与自然语言边界

从 `0.9.2` 起，本节不再对摘要正文运行自然语言语义正则检查（`0.9.0–0.9.1` 曾为仅提醒不拦截），结构、近期原话逐字一致、来源通道隔离与预算检查仍继续生效。

`PROGRESS_FACT_CONFLICT` 表示候选摘要中的显式 `key: value` 结构化进度字段（如 `*Count`、`*Completed`、`*Generated`、`*Passed`、`*Failed`、`*Path`、`*State`、`*Status` 与 `nextAction`）与来源消息里同一工作作用域的最新记录相矛盾（例如把已知数量写成 `null`，或把历史 `seq` 数值误写为当前进度）。常规诊断文件仅记录错误码、阶段、尝试状态、有效设置、估算值与 `auditReports` 索引，不保存来源事件序号、用户原话或候选摘要正文；`audit-reject/` 快照则直接记录 `summaryChars`、`trigger`、`audit.coverageThreshold`、`audit.softCoverageCount`、`audit.auditFallbackSkippedReason`、`audit.lostCount` 与 `audit.lost`，对照其中的来源事件序号、源消息片段与候选摘要表述即可快速定位。

来源隔离直接基于宿主事件通道与显式标签边界（工具结果及系统上下文参照不再被当成用户命令；若你在自己的用户消息里粘贴了包含要求句式的大段第三方材料，建议用 `<quoted_text>...</quoted_text>` 或代码块包起来以明确区分）；默认 `auditCoverageScope: 'recent'` 只检查近期原话和本次压缩范围内新增的要求。

这些检查靠文字规则判断，自然语言写法太多，一定会有误报，例如把“修好后 `status=200`”当成改错了你说过的 `status=500`。所以有怀疑时只附上原话，由后续模型结合上下文判断，不会改写摘要正文。

### 第三方记忆 / 外部桥接插件自查

若 `audit-reject/` 显示触发拦截的源消息并非用户输入，而是第三方记忆插件或外部桥接通道注入的上下文（详细决策树与内置白名单见 [AI 助手与记忆插件集成速查](ai-reference.md)）：

| `audit-reject` 现场特征 | 处置方式 | 注意事项 |
| --- | --- | --- |
| 源事件带有第三方 `source.kind`（如 `memory-surface`） | 配置 `extraReferenceSourceKinds` | 严禁填入 `'user'` 或 `'compact-checkpoint'` |
| `source.kind` 为空/`'user'` 且注入内容**独占整个文本块** | 配置 `extraReferencePrefixes` | 字面 `trimmed.startsWith`（非正则/通配，2–200 字，禁止短词） |
| 注入内容与用户原话**混拼在同一文本块内** | **禁用 `extraReferencePrefixes`** | 让注入插件改用 `<untrusted_reference>...</untrusted_reference>`、拆独立块或设独立 `source.kind` |

在 profile 的 `cordis.patch.yml` 中配置（不在设置 UI 中展示）：

```yaml
- id: compaction-weave-gate
  name: dsh-compaction-weave
  config:
    mode: replace
    engine:
      extraReferenceSourceKinds:
        - memory-surface
      extraReferencePrefixes:
        - "【MemX 检索上下文】"
```

## 诊断文件位置与内容

插件默认存储在以下独立目录：

```text
<DSH_HOME>/storages/dsh-compaction-weave/
```

- `diagnostics/`：采用白名单字段记录失败阶段、错误码、每次尝试状态、耗时、返回用量、有效配置、输入估算、脱敏 `windowLookupFailure`（含后台 `session-memory` 失败路径查窗降级观测，且零失败直接重建成功不再误写 `outcome: "recovered"`）、分页进度及关联的 `auditReports` 索引，不包含来源事件序号、会话原话或候选摘要正文。其中 `context` 下的模型路由反映会话与摘要配置路由，不代表供应商最终实际响应的模型名；`actualDshVersion` 记为 `null` 表示未可靠采集到实际运行的宿主版本（排查或反馈时可手动补充实际版本），`supportedDshVersion` 则记录插件声明的宿主兼容范围字符串（`">=0.2.2-rc.1 <1.0.0-0"`）。
- `audit-reject/`：保存未通过要求或进度校验的候选摘要、实际审计文本、`summaryChars` / `trigger`、`audit` 字段（`coverageThreshold`、`softCoverageCount`、`auditFallbackSkippedReason`、`lostCount`、`lost`）、来源事件序号及对应源片段，可由诊断文件中的 `auditReports` 字段定位。
- `sessions/`：按会话保存已归档的原始历史事件与附件。
- `backups/` 保存经校验的 JSONL 原始备份、`pending-restore.json` 标记与还原前安全副本。SQLite 仅导出单会话 `session-snapshot.jsonl.zstd`，界面隐藏还原按钮，执行还原命令会返回 `SQLITE_RESTORE_UNSUPPORTED`。
- `state/`：按会话持久化熔断计数、安全窗口观测值与可恢复状态（带 SHA-256 校验和及工作线程锁保护）。
- `journal/`：保存替换提交期间的事务进度账本、并发锁与恢复状态记录。
- `continuation-progress/`：保存后台容量分页接续及分块中断的已接受页面、源哈希与调用账本，支持暂停或崩退后恢复。
- `session-memory/`：在默认 `sessionMemoryMode: 'jit'`（达 `90%` 高水位且一级掩码不足时）或 `'continuous'` 下创建，保存后台预热滚动记忆及每周期调用熔断计数；显式设为 `'off'` 或切换 `cost-control` 预设时不写入。
- `gate-receipts.jsonl`：有界滚动（最大 256 KiB）记录压缩入口接管与禁用清理回执，仅保存计数摘要 `{ rewritten, strippedDisabled, inheritedAutoFalse }`，不落盘同宿兄弟插件配置树。
- `summary-config.json`：保存设置页全部热生效配置（摘要供应商与模型、输出上限、触发/缩减比例、重试与并发、推理力度、CJK 权重、闲置阈值、审计范围、自动压缩熔断策略、分层压缩开关、重注入、图片/归档阈值及自定义参考前缀）。

对话提示中给出的诊断路径对应当次操作，排查时优先查看该文件。若公开分享排查资料，请注意 `audit-reject/` 与会话片段包含用户原话与候选摘要正文，上传前请先检查并脱敏。`sessions/`、`audit-reject/`、`journal/` 等持久化目录与文件默认以 `0700` / `0600` 权限创建；该权限保护适用于 POSIX（macOS/Linux），Windows 下受 Node.js 文件权限语义限制（不引入外部 ACL 工具修改）。

## 常见摘要调用异常（零正文长思考 / 误发工具调用）

- **零正文思考超时或空摘要（`SUMMARY_TIMEOUT` / `EMPTY_SUMMARY` / `PI_AI_ERROR`、`textChars = 0`）**：当摘要模型在内部推理耗尽时间或输出额度而未输出正文时，插件会尝试一轮同模型组合自愈（降低 `reasoningEffort`、上调本轮 `maxTokens` 并在 60 秒无内容进展僵死保护下放宽活跃流总超时、尾部附加思考刹车提示），仅当通过内容校验后才记入 60 分钟路由缓存；若前台单跨度仍复现，还会自动做一次无签名推理剥离与 `reselect`。在诊断文件 `attempts[].effort`、`usage.reasoningTokens` 与中文解释中可直接定位根因，建议将设置页的 `summaryReasoningEffort` 调整为 `none` 或 `low` 后重试。
- **摘要模型误触发工具调用（`SUMMARY_TOOL_CALL`）**：若摘要模型在未输出正文的情况下发起 `tool-call` / `tool_use`，插件会在流终态校验前拦截并写入 30 分钟路由级隔离缓存，同时使用条件性工具隔离重试（将历史 `tool-call` / `tool/result` 确定性转为纯文本并同步剥离请求的 `tools` 与 `toolHistory`），且隔离重试不会污染前台 KV 缓存健康观察。

## 提交 Issue

遇到报错、压缩后回答质量明显下降，或遗忘要求与工作进度时，可在 [GitHub Issues](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) 选择中文或英文模板提交反馈。

日志与诊断附件均为可选。报错类问题可附上经过检查的诊断文件副本，并在正文中补充实际使用的 DSH 版本；回答质量或记忆遗漏问题可附上关键要求原话，以及压缩前后表现差异的最小对话片段。脱敏方法与隐私注意事项见 [提交问题与日志脱敏](feedback.md)。

## 更新与卸载

**桌面端**

- **从 npm 更新**：在“插件 → 添加插件”里填 `dsh-compaction-weave@0.9.2`，也可以在 `dsh-market` 里搜索安装。
- **用离线安装包**：从 [Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest) 下载 `.tgz`，先在“插件”页卸载旧版，再到“添加插件”里填安装包的完整路径。

完成后重启 DSH，在插件详情页核对版本号。历史归档和设置存放在独立目录，卸载旧版不会删除。

**装完发现还是旧版**：DSH 默认有 24 小时的新版冷静期（`minimumReleaseAge=1440`），不写版本号时可能装到旧版。请写明版本号再装一次。

**从 `0.7.0` / `0.7.1` 升级失败**：先禁用并卸载旧版，彻底重启 DSH，再安装新版。`0.7.2` 起已改为单文件入口，后续升级不再有这个问题。

**命令行**

命令行 profile 停止后可通过 npm 覆盖升级，或指定本地 `.tgz` 路径卸载/升级：

```bash
dsh plugin --profile web add dsh-compaction-weave@0.9.2
dsh plugin --profile web add /absolute/path/dsh-compaction-weave-0.9.2.tgz
dsh plugin --profile web remove dsh-compaction-weave
```

执行完成后重新启动对应 profile 即可。
