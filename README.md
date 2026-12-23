<div align="center">

# DSH Compaction Weave

**压缩上下文，保留要求，延续工作。**

给 DeepSeek Harness 用的上下文压缩插件。对话快满时自动整理旧内容，让任务接着往下做。

[简体中文](README.md) · [English](README.en.md)

[![Release](https://img.shields.io/github/v/release/NightFrost42/dsh-compaction-weave?style=flat-square&color=5865F2)](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest)
[![npm](https://img.shields.io/npm/v/dsh-compaction-weave/latest?style=flat-square&color=CB3837&logo=npm&logoColor=white)](https://www.npmjs.com/package/dsh-compaction-weave)
[![CI](https://img.shields.io/github/actions/workflow/status/NightFrost42/dsh-compaction-weave/ci.yml?style=flat-square)](https://github.com/NightFrost42/dsh-compaction-weave/actions/workflows/ci.yml)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--rc.1%20%3C1.0.0--0-4D6BFE?style=flat-square)](docs/configuration.md)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square&logo=node.js&logoColor=white)](docs/development.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-22A06B?style=flat-square)](LICENSE)

[安装](#安装) · [使用](#使用) · [注意事项](#注意事项) · [常用设置](#常用设置) · [文档](#文档) · [反馈](#反馈)

<br/>

<img src="docs/images/principles-context.zh.svg" alt="整理前后的上下文对比：旧历史存入本地归档，并浓缩成一份检查点" width="920"/>

<p><sub>示意图，实际腾出的空间取决于对话内容。</sub></p>

</div>

## 它能做什么

- **先免费整理**：旧日志和重复读取的文件先折叠起来，不调用模型。空间够了，就不花摘要费用。
- **近期原话逐字保留**：由插件直接写入，不靠模型转述。特别长的保留开头和结尾。
- **原文查得回来**：被整理的内容先存到本机，模型需要时可以搜索和翻看。
- **失败不丢对话**：先存档再替换。中途断开、暂停或重启后，可以从断点接着压。
- **看得见，停得住**：输入框上方有进度卡片，随时可以暂停。

想了解具体怎么压缩，见[压缩原理与示意图](docs/principles.md)。

## 安装

需要 DeepSeek Harness `>=0.2.2-rc.1 <1.0.0-0` 和 Node.js 24.9 以上。

**桌面端**

1. 打开 **插件 → 添加插件**，填入 `dsh-compaction-weave@0.9.0`，安装并启用。
2. 重启 DSH。
3. 在会话里输入 `/weave-status`，能看到 Weave 的版本就说明已经生效。

**命令行**

先停止对应的 profile，安装后再启动。`web` 换成你自己的 profile 名称：

```bash
dsh plugin --profile web add dsh-compaction-weave@0.9.0
```

> [!TIP]
> 请带上版本号安装。DSH 默认有 24 小时的新版冷静期，不写版本号时，刚发布的新版可能会被悄悄换成旧版。

离线安装包在 [Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest) 页面。更新、离线安装和卸载的步骤见[更新与卸载](docs/troubleshooting.md#更新与卸载)。

## 使用

启用后照常聊天就行，上下文快满时会自动整理。也可以自己控制：

| 命令 | 作用 |
| --- | --- |
| `/compact` | 现在就压缩，保留最近一段对话 |
| `/compact 保留接口细节和报错行号` | 压缩时优先留住你点名的内容 |
| `/compact resume` | 从上次中断的地方接着压 |
| `/weave-status` | 查看是否生效、窗口多大、什么时候触发 |
| `/compact help` | 查看全部命令 |

想找回早先的报错、路径或代码，直接让模型去查归档，例如：“查一下归档，之前那个报错的原文是什么？”

## 注意事项

- **不要和其他上下文压缩插件或压缩代理同时启用。** 停用它们之后，要彻底重启一次 DSH。
- **自带压缩引擎的预设不受影响。** Weave 会自动让出，在这类预设里不生效。
- **摘要由模型生成，仍可能漏掉细节。** 关键的数字和授权，拿不准时让模型回查原文。
- **压缩会用到摘要模型，按你的供应商计费。** 默认跟随当前对话的模型，也可以换成更便宜的。
- **从 `billion-context` 换过来**，旧会话不会自动转换。先看[迁移步骤](docs/troubleshooting.md#从-billion-context-迁移)，再执行 `/compact migrate`，转换前会自动备份。

## 常用设置

在 **设置 → 上下文压缩（Weave）** 里修改，保存后不用重启，从下一次操作开始生效。

| 设置 | 默认 | 什么时候改 |
| --- | --- | --- |
| 体验预设 | 均衡推荐 | 想省钱选“严控账单”，长时间连续工作选“极速长程” |
| 摘要模型 | 跟随当前对话 | 主模型较贵时，换成便宜的模型写摘要 |
| 触发比例 | 80% | 想更早或更晚开始整理。1M 窗口的模型默认约 48 万 token 就会触发，[可以调整](docs/configuration.md#底层窗口与调试参数) |
| 后台预热 | 开启 | 快满时提前写好摘要，减少等待。不想花这笔费用就关掉 |
| 闲置后先压缩 | 关闭 | 经常隔很久才回来接着聊时打开 |

全部设置见[配置指南](docs/configuration.md)。

## 文档

- [配置指南](docs/configuration.md)：全部设置和高级参数
- [故障排查](docs/troubleshooting.md)：报错含义、迁移、更新与卸载
- [压缩原理与示意图](docs/principles.md)：什么时候触发、怎么压缩、怎么保留要求
- [AI 助手与记忆插件集成速查](docs/ai-reference.md)：让 AI 帮忙查配置，或配合记忆插件使用时看这篇
- [测试记录](docs/testing.md)：测试范围和历史评测
- [代码导航](docs/architecture.md) · [开发与发布](docs/development.md) · [更新记录](CHANGELOG.md)

## 反馈

遇到报错、压缩后忘事或回答变差，请到 [GitHub Issues](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) 反馈，写清楚现象、操作步骤和 DSH 版本。

日志可以不附。诊断日志里可能有本机路径或对话原文，提交前请先检查并[脱敏](docs/feedback.md)。

## License

[MIT](LICENSE)

---

感谢 [LINUX DO](https://linux.do/) 提供技术交流与开源分享的社区空间。
