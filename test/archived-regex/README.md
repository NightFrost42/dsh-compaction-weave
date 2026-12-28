# Archived Overfitted Regex & Fixture Suites

These 21 test suites and `fixtures/` were archived during the Route B refactor (`instruction-source.js`, `progress-facts.js`, `progress-state.js`, `action-state.js`, `audit.js`, `memory-policy.js`).

Why archived:
- They were coupled to domain-specific regex dictionaries (`报告 / 图表 / 扫描 / 离线包 / 打包`, `reportGenerated / chartGenerated / scanCompleted / packageCompleted`, `review.35`, `绘制地图`, `任务甲乙丙丁`, `顺手写库`) and natural-language quotation/adoption guessing rules.
- Route B replaces those heuristics with host event provenance (`sourceKind` / `role`), explicit `<verified_user_message>` vs `<untrusted_reference>` XML channels, structured `key: value` progress checks, and deterministic source-hash/structure/coverage/polarity guards.

Active suites live in `test/*.mjs` and `test/integration/*.mjs`. See the [current test record](../../docs/en/testing.md) for counts and host versions.

## v0.8.0 (Step 2 A1 Physical Subtraction)

In `v0.8.0` Step 2 (`A1`), free-prose NLP heuristics (`conditionParts`, cross-semicolon negation inheritance, double-negation scrubbing, inflected lexical antonym guessing, `nonProseBlockRanges`, and compound multi-clause provenance laundering parsers) were physically removed from `lib/audit/*` and `lib/memory-policy.js` (reducing the Core 13 audit/policy modules by >72% to <=3,000 lines with deterministic redlines and outer single-exit guards preserved).

- Archived standalone suite:
  - `test/archived-regex/issue12-conditional-peer.mjs` (moved from `test/issue12-conditional-peer.mjs`)
- Archived catalog of extracted free-prose NLP & compound-provenance subtests:
  - `test/archived-regex/v080-prose-audit-cases.mjs`
- Cleaned active suites (retaining all deterministic redlines, security, channel isolation, redaction, locking, concurrency, storage, and engine lifecycle tests across active offline `.mjs` suites in `test/` and DSH host integration suites in `test/integration/`):
  - `test/v071-audit-architecture.mjs`, `test/v071-community-and-scale.mjs`, `test/v070-r3-prerelease-fixes.mjs`, `test/v070-p0-audit-realworld.mjs`, `test/v060-audit-hardening.mjs`, `test/v060-hardening-regressions.mjs`, `test/wave4-audit-hardening.mjs`, `test/wave3-audit-hardening.mjs`, `test/wave1-security-hardening.mjs`, `test/w3-audit-storage.mjs`, `test/astra-review-fixes.mjs`, `test/issue8-provenance-narrowing.mjs`, `test/issue11-fixes.mjs`, `test/issue16-17-audit-and-storage.mjs`, `test/hotfix-v043.mjs`.
  - `test/integration/independent.mjs` (`Q05a`, `Q37`, `Q38`, `Q46`, and the 7 removed NLP entries of `audit-corpus.json` archived into `v080-prose-audit-cases.mjs` in Step 6 `D/E`; deterministic `Q05`, `Q43`, `Q44`, `Q45`, and all security/storage/protocol assertions remain active).

## v0.9.2 (Wave 8)

The four paired flagship runs recorded 15 false rejections out of 15 and seven extra summary calls. These files are preserved as evidence outside automatic discovery.

| Original path | Archived file | Retired behavior |
| --- | --- | --- |
| test/audit-release.mjs | audit-release.mjs | Prose polarity, coverage and value verdicts |
| test/constraint-scope.mjs | constraint-scope.mjs | Coverage and scope verdicts on generated prose |
| test/maintenance-quality-audit.mjs | maintenance-quality-audit.mjs | Semantic regression judgments |
| test/issue18-fallback-diagnostics.mjs | issue18-fallback-diagnostics.mjs | Eligibility for pinning and diagnostics for pinned rules |
| test/m0-bench/provenance.mjs | m0-bench-provenance.mjs | Inferring authorization from generated text |

The independent host suite still reads `test/audit-corpus.json` in Q44 to verify raw output, verbatim quotes and commit integrity. Q05 and Q43 previously judged the wording in these fixtures.

The unchanged M0 inputs in `test/m0-bench/grant-fixtures.mjs` still participate in the frozen hash checks. Mixed suites retain their structural and channel tests. Their original prose assertions can be inspected at `084a0a5` with `git diff 084a0a5 -- test`. The active Wave 8 suite checks dispatch counts, channel isolation, structure, verbatim quotes, budgets, credential redaction and legacy settings.

### Historical cancellation and short follow-ups

The live selector no longer interprets cancellation phrases, prefixes, relative targets or standalone continuation words. The earlier expectations are preserved at `084a0a5:test/memory-policy.mjs` (explicit, adjacent, partial and previous-message cancellation), `084a0a5:test/source-cache-regressions.mjs` (short follow-ups) and `084a0a5:test/v080-memory-policy-perf.mjs` (prefix, compound and same-turn variants). The active cases check verbatim retention or use explicit setting changes for ordering, cache invalidation and performance. Historical replay uses recorded event and fragment hashes, including the serialized `084a0a5` case in `test/v092-wave8-retire-semantic-regex.mjs`. The S5 inputs remain frozen. A verified custom reply still supplies user text, without an inferred cancellation.
