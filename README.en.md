<div align="center">

# DSH Compaction Weave

**Compact context. Keep requirements. Carry work forward.**

A context-compaction plugin for DeepSeek Harness. When a conversation is nearly full, it tidies up older content so the task can keep going.

[简体中文](README.md) · [English](README.en.md)

[![Release](https://img.shields.io/github/v/release/NightFrost42/dsh-compaction-weave?style=flat-square&color=5865F2)](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest)
[![npm](https://img.shields.io/npm/v/dsh-compaction-weave/latest?style=flat-square&color=CB3837&logo=npm&logoColor=white)](https://www.npmjs.com/package/dsh-compaction-weave)
[![CI](https://img.shields.io/github/actions/workflow/status/NightFrost42/dsh-compaction-weave/ci.yml?style=flat-square)](https://github.com/NightFrost42/dsh-compaction-weave/actions/workflows/ci.yml)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--rc.1%20%3C1.0.0--0-4D6BFE?style=flat-square)](docs/en/configuration.md)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A524.9-339933?style=flat-square&logo=node.js&logoColor=white)](docs/en/development.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-22A06B?style=flat-square)](LICENSE)

[Install](#install) · [Usage](#usage) · [Before you start](#before-you-start) · [Common settings](#common-settings) · [Documentation](#documentation) · [Feedback](#feedback)

<br/>

<img src="docs/images/principles-context.en.svg" alt="Context before and after compaction: older history moves to a local archive and is condensed into one checkpoint" width="920"/>

<p><sub>Illustration only. The space you get back depends on the conversation.</sub></p>

</div>

## What it does

- **Free cleanup first**: Old logs and repeated file reads are folded without calling a model. If that frees enough space, you pay for no summary.
- **Recent messages kept word for word**: The plugin writes them in directly instead of asking a model to retell them. Very long ones keep their beginning and end.
- **Originals stay available**: Everything that gets compacted is saved on your computer first, and the model can search and read it later.
- **Failures don't lose the conversation**: Archive first, replace second. After a disconnect, pause, or restart, compaction can resume where it stopped.
- **Visible and pausable**: A progress card sits above the input box, and you can pause at any time.

For how it works, see [Compaction principles and diagrams](docs/en/principles.md).

## Install

Requires DeepSeek Harness `>=0.2.2-rc.1 <1.0.0-0` and Node.js 24.9 or later.

**Desktop**

1. Open **Plugins → Add plugin**, enter `dsh-compaction-weave@0.9.0`, then install and enable it.
2. Restart DSH.
3. Type `/weave-status` in a conversation. If it shows the Weave version, the plugin is active.

**Command line**

Stop the profile, install, then start it again. Replace `web` with your profile name:

```bash
dsh plugin --profile web add dsh-compaction-weave@0.9.0
```

> [!TIP]
> Include the version number. DSH holds back new releases for 24 hours by default, so an install without a version may silently give you an older one.

Offline packages are on the [Releases](https://github.com/NightFrost42/dsh-compaction-weave/releases/latest) page. For updates, offline installs, and removal, see [Update or uninstall](docs/en/troubleshooting.md#update-or-uninstall).

## Usage

Once enabled, just chat as usual. Older content is compacted automatically when the context is nearly full. You can also control it yourself:

| Command | What it does |
| --- | --- |
| `/compact` | Compact now, keeping the most recent part of the conversation |
| `/compact keep API details and error line numbers` | Compact with priority on what you name |
| `/compact resume` | Continue from where the last run stopped |
| `/weave-status` | Check whether Weave is active, the window size, and the trigger point |
| `/compact help` | List all commands |

To find an earlier error, path, or piece of code, ask the model to check the archive, for example: "Look in the archive for the exact text of that earlier error."

## Before you start

- **Do not run it alongside another context-compaction plugin or proxy.** After disabling one, fully restart DSH.
- **Presets with their own compaction engine are left alone.** Weave steps aside automatically and does nothing in those presets.
- **Summaries are written by a model and can still miss details.** For important numbers or permissions, ask the model to check the original text.
- **Summaries use a model and are billed by your provider.** By default that is the model of the current conversation; you can pick a cheaper one.
- **Coming from `billion-context`?** Old conversations are not converted automatically. Read the [migration steps](docs/en/troubleshooting.md#migrate-from-billion-context) first, then run `/compact migrate`, which makes a backup before converting.

## Common settings

Change these in **Settings → Context Compaction (Weave)**. No restart is needed; changes apply from the next operation.

| Setting | Default | When to change it |
| --- | --- | --- |
| Experience preset | Balanced (Recommended) | Choose Cost Control to spend less, or Fast Long-Horizon for long uninterrupted work |
| Summary model | Follow conversation | Use a cheaper model for summaries when your main model is expensive |
| Trigger ratio | 80% | To start earlier or later. Models with a 1M window trigger at about 480K tokens by default, which [you can adjust](docs/en/configuration.md#low-level-window--debugging) |
| Background pre-warm | On | Prepares a summary shortly before it is needed, so you wait less. Turn it off to avoid that cost |
| Compact after inactivity | Off | Turn it on if you often come back to a conversation after a long break |

See [Configuration](docs/en/configuration.md) for every setting.

## Documentation

- [Configuration](docs/en/configuration.md): every setting and advanced option
- [Troubleshooting](docs/en/troubleshooting.md): error messages, migration, updating, and removal
- [Compaction principles and diagrams](docs/en/principles.md): when it triggers, how it compacts, and how requirements are kept
- [AI assistant & memory plugin quick-reference](docs/en/ai-reference.md): for asking an AI to check your configuration, or using Weave with a memory plugin
- [Testing](docs/en/testing.md): test coverage and historical benchmarks
- [Architecture](docs/en/architecture.md) · [Development & releases](docs/en/development.md) · [Changelog](CHANGELOG.md) (Chinese)

## Feedback

If you hit an error, or the model forgets things or answers worse after compaction, please open a [GitHub Issue](https://github.com/NightFrost42/dsh-compaction-weave/issues/new/choose) with what happened, the steps, and your DSH version.

Logs are optional. They may contain local paths or conversation text, so review and [redact](docs/en/feedback.md) them before posting.

## License

[MIT](LICENSE)

---

Thanks to [LINUX DO](https://linux.do/) for providing a community space for technical exchange and open-source sharing.
