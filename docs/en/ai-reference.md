# AI Assistant & Third-Party Memory Plugin Reference

[简体中文](../ai-reference.md) · [English](ai-reference.md)

This concise reference ships inside the `dsh-compaction-weave` npm package so session assistants (read with a single `read_file` call) and third-party memory/bridge plugin authors can configure source isolation cleanly. `0.9.2` retired semantic regex checks on summary prose, while `extraReferenceSourceKinds` and `extraReferencePrefixes` continue to govern channel isolation and Section 4 verbatim anchor hygiene (legacy `audit-reject/` snapshots still follow the triage steps below with **zero guesswork and zero misconfiguration**).

---

**Read-only checks**　A copied `scope=host` report describes this installation and the engines mounted on the host. Use `/weave-status` in the target session. Host integrations can call the existing owner-authenticated RPC with `{"method":"self-check","params":{"sessionId":"…"}}`. Only `binding=weave` confirms that the current agent’s compaction service matches an active Weave instance. Treat `unknown` as insufficient evidence. The command does not compact, change settings or call a model. DSH still records command execution and its result. Do not probe with `/compact status`.

Settings RPC methods `get`, `set` and `clear` can return `runtimeDetails`. Use the base settings only when `state=ready`. A `source=mixed` row varies across mounted engines. Review settings for `invalid` and treat `unknown` as unverified. Counters cover mounted engines, and `readReports=0` means no cache-read reports. Prefer the [redacted copy](feedback.md) for feedback. Keep the full RPC response private.

For `COMPACTION_INVALID_BUDGET` or `COMPACTION_REQUEST_BUDGET_EXCEEDED`, check [the model window and reply reserve](troubleshooting.md) first. Compare the reported physical window with the active cap and the main reply limit. Leave the reference-source allowlist and audit settings unchanged.

## 1. Three-step triage decision tree for AI assistants

In `0.9.2`, use this flow to isolate **third-party memory or IM-bridge plugin injections that leak into Section 4 recent verbatim user anchors** (legacy `CONSTRAINT_LOST`, `CONSTRAINT_POLARITY_LOST`, or `reason=provenance` records from earlier versions are kept only as compatibility references):

### Step 1: Inspect the source event first

- Check two facts on the injected source event (for legacy snapshots, you can also open the `<DSH_HOME>/storages/dsh-compaction-weave/audit-reject/` JSON file referenced in older diagnostics):
  1. The durable event's `source.kind` (e.g. `"memory-surface"`, `"plugin:memory"`, or empty / `"user"`).
  2. Whether injected text occupies its own **standalone `content[i]` text block**, or is **concatenated with real user prose inside the same text block**.

### Step 2: Strict branch selection (never guess)

| What the source event shows | Required action | Forbidden action |
| --- | --- | --- |
| **Dedicated third-party `source.kind`** (not `'user'` / `'compact-checkpoint'`) | Add it to `extraReferenceSourceKinds` | **Never** add `'user'` or `'compact-checkpoint'` |
| **Empty/`'user'` `source.kind` AND memory occupies a standalone `content[i]` text block** with a unique literal start (recommend `>= 6` chars, enforced `2–200` chars) | Add the literal prefix to `extraReferencePrefixes` | **Never** use short tokens (`"- "`, `"["`, `"【"`) or regex/globs (matches via case-sensitive `trimmed.startsWith`) |
| **Empty/`'user'` `source.kind` AND memory is concatenated with real user prose inside the same text block** | **FORBIDDEN** to use `extraReferencePrefixes`; update the injector to wrap memory in `<untrusted_reference>...</untrusted_reference>`, split into a standalone block, or emit a dedicated `source.kind` | **Never** match mixed blocks with `extraReferencePrefixes` (whole-block matching drops the user's real instruction alongside the memory) |

### Step 3: Copyable `cordis.patch.yml` snippet

Neither `extraReferenceSourceKinds` nor `extraReferencePrefixes` appears in the Settings UI (`extraReferenceSourceKinds` is configured in the profile's `cordis.patch.yml` under `- id: compaction-weave-gate` → `config.engine` and takes effect after reload/restart):

```yaml
- id: compaction-weave-gate
  name: dsh-compaction-weave
  config:
    mode: replace
    engine:
      # Option A: plugin uses a distinct source.kind (never hardcoded into built-in allowlist; never add "user" or "compact-checkpoint")
      extraReferenceSourceKinds:
        - memory-surface
        - dsh-mnemon
        - plugin:hindsight
      # Option B: only when source.kind is empty/"user" AND memory owns an entire text block (trimmed.startsWith, 2-200 chars, max 64)
      extraReferencePrefixes:
        - "[MemX Retrieved Context]"
```

**Built-in allowlists (no need to duplicate)**:
- **Built-in multi-line bare memory headers** (require newline + non-empty body, so single-line user questions never match):
  - 5 bracketed headers: `【记忆导引】`, `【长期记忆】`, `【记忆召回】`, `【记忆注入】`, `【相关记忆】` (plus optional `<= 40`-char subtitle before newline);
  - `=== ... ===` headers (`>= 3` `=` each side, case-insensitive): `Long-Term Memory`, `Memory Context`, `长期记忆`, `会话记忆`, `记忆召回`, `记忆上下文`, `相关记忆`, `历史记忆`.
- **Built-in 5 IM bridge `source.kind` values**: `wechat`, `qq`, `wechat-bridge`, `qq-bridge`, `im-bridge` (in addition to first-party DSH V4 channels such as `runtime-context`, `session-reference`, `skill-catalog`, `agent-instructions`, `schedule`, `webhook`, etc.).
- **Safety guard**: Normal main-chat users must **never** add `'user'`, common conversational openers, or `< 6`-char prefixes to the allowlist, or genuine user instructions will be dropped from Section 4 verbatim anchors. `0.9.2` retired semantic regex checks and their warnings on summary prose.

---

## 2. Recommended integration protocol for memory & context plugins

1. **#1 (Best): Separate `user/message` event + semantic `source.kind`**
   - Emit injected memory on its own event with a non-reserved `source.kind` (for example `plugin:memory` or `memory-surface`). Users can opt it out cleanly in one line under `extraReferenceSourceKinds`, and diagnostics surface the exact `source.kind`.
2. **#2 (Only safe option when sharing a user text block): XML container tags**
   - If injection must sit inside a `user` message (especially concatenated with user text), wrap the injected payload in **`<untrusted_reference>...</untrusted_reference>`** or **`<system-reminder>...</system-reminder>`**. Weave isolates only the XML container while keeping surrounding user instructions verified.
3. **#3: Built-in multi-line memory header or standalone text block + unique long prefix**
   - Put injected memory in its own standalone `content[i]` text block (`{ type: 'text', text: ... }`) starting with one of the built-in multi-line headers (followed by `\n` + body) or a distinctive `>= 6`-char literal prefix for `extraReferencePrefixes`.
- **External accounting / auditing plugins**: Weave updates visible context via `surfaceOp: replace` while raw JSONL files remain append-only; subscribe to `surface` replacement events rather than counting raw JSONL line appends (see [Architecture](architecture.md#entry-points--single-file-self-contained-artifacts)).
