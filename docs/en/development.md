# Development and releases

[简体中文](../development.md) · [English](development.md)

## Environment

Use Node.js 24.9+ and npm. The plugin declares DSH compatibility as `>=0.2.2-rc.1 <1.0.0-0` (`0.2.x–0.x`). Local integration tests run across 10 DSH host runtimes: `0.2.2-rc.5`, `0.2.3-alpha.4`, `0.3.0-alpha.1`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.4`, `0.4.0-rc.1`, `0.4.0-rc.2`, `0.4.1-alpha.1`, and `0.4.1-alpha.2`. The plugin uses JavaScript ES modules (`496` release source files, `128` files matching `lib/**/*.js` including `127` ESM source modules and generated `lib/client.js`, zero external runtime dependencies), and builds self-contained single-file HMR entry bundles (`lib/bundle-index.mjs`, `lib/bundle-engine.mjs`, `lib/client.js`) via `scripts/build-bundles.mjs` to eliminate in-place Plugin Manager reload races.

```bash
git clone https://github.com/NightFrost42/dsh-compaction-weave.git
cd dsh-compaction-weave
npm install
npm run build:bundles
npm test
npm run check
npm run pack:release
```

`npm run build:bundles` bundles internal modules into self-contained single-file entry artifacts (re-run and commit after editing any `lib/*.js` file).

`npm test` discovers suites in `test/` and runs them in separate processes with temporary `DSH_HOME` directories (retired prose-regex specs live in `test/archived-regex/` outside default runs). Each suite has a timeout. Logs and summaries are saved under `.local/test-results/`.

`npm run check` uses the local TypeScript compiler with `tsconfig.core.json` to check JSDoc types in `lib/core/`. It also validates syntax, JSON, package exports, documentation links, versioned installation examples, sensitive-content patterns in release sources, **SHA-256 parity between `lib/bundle-*.mjs` and `lib/*.js` sources**, and the **0-cycle ESM DAG** across all `lib/` ESM modules (`127` modules).

The `55` modules in `scripts/core-candidates.json` include `lib/file-reinject.js` and all `15` checked modules in `lib/core/`. The core contains `types.js`, `plan.js`, `selection.js`, `meter.js`, `idle.js`, `provenance.js`, `history-source.js`, `reference-input.js`, `text-structure.js`, `memory-policy.js`, `continuation-wave.js`, `disk-liveness.js`, `persisted-output.js`, `microcompact.js` and `context-collapse.js`.

The default runner discovers 152 offline suites. Each supported host runs 12 integration suites. `0.9.2` keeps historical prose judgments in `test/archived-regex/`. Use `node scripts/test.mjs` to isolate the test home.

Pass a `UniversalSnapshot` to the planners. Supply filesystem operations to `createDiskLiveness` and preview, density and cost functions to the relevant planners. The public wrappers bind these services and accept live sessions. `lib/dsh-snapshot.js` supplies `workspaceRoots` and translates PTC and turn boundaries. `lib/file-reinject.js` accepts `{ snapshot, shadowedSeqs }` or `{ session, shadowedSeqs }` via the workspace bridge. Keep archive and surface writes in `commitPersistedOutput` and `commitMicrocompact` outside the core.

Run `node test/v092-core-fake-host.mjs` for the Tier 1 and Tier 3 contracts. With `historicalLog: false`, use visible data only. Guard live `getWorkspaceChanges`, `getToolInvocations`, `getSpanEndTime`, `getToolLocator`, `getTailBoundary` and `getPendingBatch` reads against revision drift (`SNAPSHOT_VERSION_MISMATCH`). Locator and call-only reads must omit archived output bodies.

For idle checks, supply `turnState.idleEligible`, `lastActivitySeq`, `lastActivityMs` and `compactedAfterLastActivity`. Pass only active deliveries with their original `arrivedAt` or `time` in milliseconds. The earliest eligible arrival bounds the interval. Agent deliveries require `idleNonHumanWakeupEnabled`.

> External accounting or audit plugins reading session transcripts should subscribe to `surface` replacement updates (`surfaceOp: replace`) rather than assuming append-only JSONL parity; see [Architecture](architecture.md#entry-points--single-file-self-contained-artifacts).

## Host integration

Set `DSH_TEST_NODE_MODULES` to the runtime's `node_modules` directory:

```powershell
$env:DSH_TEST_NODE_MODULES = 'D:/Apps/DSH/node_modules'
npm run test:host
```

Or supply the directory directly:

```bash
node scripts/test.mjs --host-modules /path/to/dsh/node_modules
```

This runs all offline suites (counts depend on the current version) plus host session, surface, capacity, proactive-compaction, multi-generation prefix-preservation, range admission, native durable commit, rollback, post-decision failure, cold recovery, batch `append`, and unknown-method refusal tests (see the current testing record). Model output is supplied by fixtures without paid model calls, and temporary storage is isolated. See the [current test results](testing.md) and [archived rc3 compatibility report](../benchmarks/rc3-host-compatibility.json).

## Layout

```text
lib/                     Runtime modules + self-contained HMR bundles (bundle-index.mjs / bundle-engine.mjs)
locale/                  Chinese and English plugin descriptions
test/                    Active regression suites and fixtures
  integration/           DSH host integration
  helpers/               Isolation setup
  archived-regex/        Archived legacy prose regex & domain-wordlist suites (retired in v0.8.0 A1 cleanup)
benchmarks/              Legacy in-repo benchmark harness (excluded from release tarballs; standalone harness maintained in agent-compaction-bench)
scripts/                 Tests, static/bundle SHA-256 checks (check.mjs), bundle builder (build-bundles.mjs), and release packaging
docs/                    Bilingual guides & benchmark archives (v0.8.1 dual-regime + v0.8.0 / v0.7.1 historical comparison)
  en/                    English guides
.github/workflows/       Windows and Linux CI and automated release workflows
cordis.patch.yml         DSH plugin bundle entry
```

`.local/`, `dist/`, and `benchmarks/.cache/` (runtime-downloaded upstream datasets) are ignored by Git, and `benchmarks/` is excluded from `npm run pack:release` archives. See the standalone MIT open-source benchmark repository [**https://github.com/NightFrost42/agent-compaction-bench**](https://github.com/NightFrost42/agent-compaction-bench) (spun out from this repo's early `benchmarks/` scaffold and maintained by the same author `NightFrost42`, fetching 13 official HuggingFace/GitHub datasets verbatim + 2 built-in calibrators) and [Testing](testing.md) for full **`v0.8.1` dual-regime (`full` 15-suite 7-arm + `long-100k` 12-suite 8-arm)** results, upstream dataset sources, licenses, and Metrics v2 invariants.

GitHub Actions runs checks, offline tests, packaging and isolated DSH `0.2.2-rc.1`, `0.2.2-rc.3`, `0.3.0-rc.4`, `0.4.0-rc.2`, and `0.4.1-alpha.2` tests on Windows and Linux under Node.js 24. A push to `main` runs CI. Pushing the matching `v<version>` tag also starts Release, which publishes to npm, creates a GitHub Release and mirrors the package to GitHub Packages after verification.

## Artifacts

`npm run pack:release` produces:

| File | Purpose |
| --- | --- |
| `dsh-compaction-weave.tgz` | Versionless DSH package copy for stable `releases/latest/download/dsh-compaction-weave.tgz` URLs |
| `dsh-compaction-weave-<version>.tgz` | Versioned DSH installable package |
| `dsh-compaction-weave-<version>-source.tar.gz` | Standalone source and tests |
| `SHA256SUMS.txt` | Archive SHA-256 checksums |
| `manifest.json` | Version, runtime requirements, and per-file hashes |

The runtime package follows `package.json.files`; the source archive uses the explicit allowlist in [scripts/files.mjs](../../scripts/files.mjs) (excluding `scripts/phase2-v070-experiments.mjs`, `scripts/acon-prompt-eval.mjs`, `.local/`, `dist/`, and local scratch artifacts). Local reports, raw sessions, previous deliveries, and local configuration are kept out of both artifacts.

## `v0.8.0 / v0.8.1` architecture record

Final dispositions from the `v0.7.0` observation pool through `v0.8.0` and `v0.8.1`:

1. **Landed in `v0.8.0`**:
   - $O(1)$ inverted index and real `sourcePartCoordinates` restoration in `lib/memory-policy.js` (eliminating $O(P^2)$ long-session stalls);
   - **A1 deterministic audit trimming** (physically removing prose NLP regexes and `lib/audit-verifier.js`, archiving legacy regex specs to `test/archived-regex/`), **v2 four-section compact checkpoints** (via unified `lib/checkpoint-compile.js` with bidirectional v1 compat), and promoting `sessionMemoryMode` default to **`'jit'`** (`DEFAULT_BG_MAX_TOKENS = 8192`);
   - **Hysteretic Stage-1 cleanup**, `microcompact.js` canonical `cwd` dedup, unsigned `reasoning` projection in standalone compact summaries, dual-view metering, `cache-health.js` calibration, and Issue `#36` `windowProviderMap` `provider/*` / `missing-window` observability;
   - **Self-contained HMR single-file bundles** (`build-bundles.mjs`, `bundle-index.mjs`, `bundle-engine.mjs` + `globalThis` reload-safe shared state).
2. **Landed in `v0.8.1`**:
   - Issue `#36` **Tier 3 Settings GUI forms** for hot-editing `windowProviderMap` / `windowFallback` with live fallback status hints;
   - Issue `#38` **unified manual `/compact` tail retention & `/compact --all`**: adds `manualRetainRatio` / `manualRetainTokens`, one-shot `--all` full folds, and `firstSurfaceSeq`/`lastSurfaceSeq` archive bounds;
   - **ADR-039 / ADR-040 summarization contracts**: zero-text reasoning self-healing retries, conditional tool isolation (`flattenToolInputForIsolation`), and local checkpoint budget telemetry;
   - **Wave 1 / 2D & B13 hardening**: unidirectional bounded BPE drift calibration and inclusive `cacheReadTokens` dedup, Stage-1 open-turn unread recall protection with non-inverted `hardWallTokens`, `tryOpenTurnToolRescue` oldest-first rescue, `history_search` `order: 'chronological'` exact-hit stratification with `totalMatches`, plus cross-repo recovery, lock, re-injection, redaction, and clause bounds hardening.
3. **Confirmed NO-GO items**: `persisted-output` remains conservatively at `32768` chars, DSH host probing confirmed **`B2-3` live `assistant/message` surface mutation is NO-GO**, and the experimental tail-slice disclaimer (Wave 3) was tripped and reverted cleanly.
4. **Deferred to a later version at the time**: Open-turn hysteresis margin redesign ahead of Stage-2 protection relaxation (ensuring rescue reduces cleanly to `reductionTarget` with safe margin rather than stopping near `thresholdTokens` as in `fea74ab`).

## Release process

1. Update the package version, versioned installation examples in both languages, and `CHANGELOG.md`. Run `npm run build:bundles` and commit both bundles even for a version-only change. Each entry embeds its build version. `npm run check` verifies it independently of the source SHA-256.
2. Run offline and host integration tests and resolve failures.
3. Build and verify the archives, including checks from an independently extracted source package.
4. Push the source, create the matching `v<version>` tag, and attach the packages and checksum files to its GitHub Release.
5. If publishing to npm manually from a local machine, publish the verified tarball (keep the leading `./` on npm 11+ so relative tarball paths are not parsed as GitHub `owner/repo` shorthand):

```bash
npm publish ./dist/dsh-compaction-weave-0.9.2.tgz --tag latest --access public
```

Stable releases publish under the `latest` npm tag (prereleases honor `publishConfig.tag` such as `next` or `hotfix`).

### Automated releases (GitHub Actions + npm Trusted Publishing)

[`.github/workflows/release.yml`](../../.github/workflows/release.yml) automates full releases whenever a `v<version>` tag matching `package.json` is pushed: it runs checks, offline tests, packaging, and the DSH host compatibility matrix across Windows and Linux, then publishes `./dist/dsh-compaction-weave-<version>.tgz` to npm via OIDC Trusted Publishing (no `NPM_TOKEN` secret required, provenance generated automatically; bound to `latest` for stable versions, whereas prereleases containing `-` prefer any non-`latest` `publishConfig.tag` such as `hotfix` and fall back to `next` only when unspecified) and creates or updates the GitHub Release (`--latest` or `--prerelease`) with all five `dist/` artifacts including the versionless `dsh-compaction-weave.tgz`.

One-time setup: after publishing the initial package manually, open **Settings → Trusted Publisher** on npmjs.com and link GitHub Actions with owner `NightFrost42`, repository `dsh-compaction-weave`, workflow filename `release.yml`, and an empty environment. You can also test the workflow anytime via `workflow_dispatch` with `dry_run=true`.

## Regression scope

`0.9.2` retired natural-language semantic regex checks on summary prose (historical specs live in `test/archived-regex/` outside default runs). Active regression suites cover checkpoint structure, verbatim recent-quote fidelity, source-channel isolation, budget and cache boundaries, resumable continuation state machines, and lossless archive recall contracts.

Run the full test suite after changing candidate interpretation, channel boundaries, or structure validation (including `phase1-optimizations.mjs`, `phase2-optimizations.mjs`, `phase3-route-b.mjs`, `astra-review-fixes.mjs`, `release-billing-safety.mjs`, `constraint-scope.mjs`, `wave3-audit-hardening.mjs`, `wave4-audit-hardening.mjs`, `v060-audit-hardening.mjs`, `v060-hardening-regressions.mjs`, `v070-compat-31-28-alpha2.mjs`, `v070-p0-audit-realworld.mjs`, and `v070-r3-prerelease-fixes.mjs`) to verify persisted v1/v2 source compatibility, tiered fallback boundaries, billing guards, and archive guarantees remain intact.
