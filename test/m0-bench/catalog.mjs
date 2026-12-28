// 冻结输入目录。SHA-256 覆盖每个样本的完整事件、模拟响应、变体和目标。
// 快速与完整运行共享同一目录，清单只读，不自动接受新指纹。
// 每个探针只取得自己的临时目录，异常交给上层报告。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtempDisposable } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { approxTokens } from '../../lib/meter.js';
import { continuityCases, runContinuity } from './continuity.mjs';
import { grantCases } from './grant-fixtures.mjs';
import { boundaryCases, correctionCases, runBoundary, runCorrection } from './corrections.mjs';
import { dateCases, runDate } from './dates.mjs';
import { parallelCases, pressureCases, runParallel, runPressureDistribution } from './tool-pressure.mjs';
import { contextCases, stubCases, runContext, runStub } from './tool-context.mjs';
import { pendingCases, runPending } from './pending.mjs';
import { recoveryCases, runRecovery } from './recovery.mjs';
import { validationCases, scanCases, runValidation, runScan } from './recall.mjs';
import { lineageCases, storageCases, restrictedCases, runLineage, runStorage, runRestricted } from './archives.mjs';
import { cardCases, sourceCases, delegationCases, runPayload } from './payloads.mjs';
import { routeCases, waveCases, runRoute, runWave } from './budgets.mjs';
import { buildResult, missing } from './metrics.mjs';

const groups = [
  [continuityCases, runContinuity],
  [boundaryCases, runBoundary], [correctionCases, input => runCorrection(input)], [dateCases, runDate],
  [pressureCases, runPressureDistribution], [parallelCases, runParallel], [contextCases, runContext], [stubCases, runStub],
  [pendingCases, runPending], [recoveryCases, runRecovery], [validationCases, runValidation], [scanCases, runScan],
  [lineageCases, runLineage], [restrictedCases, runRestricted], [storageCases, runStorage],
  [cardCases, runPayload], [sourceCases, runPayload], [delegationCases, runContinuity],
  [routeCases, runRoute], [waveCases, runWave],
];

function buildSample(fixture, execute) {
  const configuration = { host: fixture.host ?? '0.3.0-rc.1', window: fixture.window, maxTokens: fixture.maxTokens,
    explicit: Object.keys(fixture.config ?? {}), overrides: fixture.config ?? {}, unitCost: fixture.unitCost };
  const serialized = JSON.stringify({ fixture, configuration });
  const sha256 = createHash('sha256').update(serialized).digest('hex');
  return { id: fixture.id, sha256, execute, configuration, serialized };
}

export const samples = groups.flatMap(([cases, execute]) => cases.map(input => buildSample(input, execute)));
const frozenSamples = [...samples, ...grantCases.map(input => buildSample(input, null))];
export const hashes = Object.fromEntries(frozenSamples.map(item => [item.id, item.sha256]));

// 核对所有输入和配置的 SHA-256，重复 ID 或指纹漂移直接抛错。
export function assertFrozen() {
  const frozen = JSON.parse(readFileSync(new URL('./sha256.json', import.meta.url), 'utf8'));
  assert.equal(frozenSamples.length, Object.keys(hashes).length, 'duplicate sample ID');
  assert.deepEqual(hashes, frozen, 'frozen M0 inputs changed');
}

// 用独立输入副本运行探针并返回两层评价，失败向外抛出，退出即清理临时目录。
export async function runSample(sample, timing = { compactionMs: [] }) {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'weave-m0-'));
  const { fixture, configuration } = JSON.parse(sample.serialized);
  const payload = JSON.stringify([fixture.events, fixture.updates, fixture.spans, fixture.entries, fixture.entry]);
  const estimate = { fixtureBytes: Buffer.byteLength(payload), fixtureTokens: approxTokens(payload), input: missing, output: missing };
  const observation = await sample.execute(fixture, scratch.path, timing);
  return buildResult({ id: fixture.id, sha256: sample.sha256, configuration, estimate }, observation);
}
