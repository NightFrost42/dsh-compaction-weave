// Per mounted engine. No session identifiers, routes, model output or persisted state.
// A settled adapter dispatch is counted even when the stream failed or the
// candidate was later rejected. Preflight failures have no provider request.
function emptyActivity() {
  return {
    requests: 0, warmups: 0, incomplete: 0, missingUsage: 0, reused: 0,
    readReports: 0, readTokens: 0, writeReports: 0, writeTokens: 0,
  };
}

export class SummaryActivity {
  #counts = emptyActivity();

  settled(meta, warmup) {
    if (meta?.requestStarted !== true) return;
    const counts = this.#counts;
    counts.requests++;
    if (warmup === true) counts.warmups++;
    if (meta.completed !== true) counts.incomplete++;
    const usage = meta.usage;
    if (!usage) counts.missingUsage++;
    for (const [field, reports, tokens] of [
      ['cacheReadTokens', 'readReports', 'readTokens'],
      ['cacheWriteTokens', 'writeReports', 'writeTokens'],
    ]) {
      const n = usage?.[field];
      if (Number.isSafeInteger(n) && n >= 0) {
        counts[reports]++;
        counts[tokens] += n;
      }
    }
  }

  adopted() { this.#counts.reused++; }

  snapshot() { return { ...this.#counts }; }
}

const settingKeys = [
  'summaryRoute', 'auto', 'thresholdRatio', 'minimumReductionRatio', 'maxTokens', 'summaryConcurrency',
  'summaryRetryCount', 'summaryTimeoutMs', 'idleCompactionMinutes', 'sessionMemoryMode',
  'sessionMemoryMaxCallsPerSession', 'cachePreservePrefix', 'auditBlockOnLoss',
  'auditCoverageScope', 'pressureBreakerAction', 'windowFallback', 'summaryReasoningEffort',
  'largeWindowSoftCapTokens',
];

// Sources refer to the normalized base policy on the next operation. A
// per-model policy or a run already in flight may have a different snapshot.
export function describeSettings(inherited, overrides, next) {
  const has = (obj, key) => obj[key] !== undefined ||
    (key === 'sessionMemoryMode' && obj.sessionMemoryEnabled !== undefined);
  const settings = {};
  for (const key of settingKeys) {
    if (key === 'summaryRoute') {
      const configured = !!(next.summarizationProvider && next.summarizationModel);
      const source = !configured ? 'default' : overrides.summarizationModel ? 'settings' : 'engine';
      // Do not include any model or provider identifiers in this projection.
      settings[key] = { source, value: configured ? 'configured' : 'session' };
      continue;
    }
    const source = has(overrides, key) ? 'settings' : has(inherited, key) ? 'engine' : 'default';
    settings[key] = { value: next[key], source };
  }
  return settings;
}

export function inspectMountedEngines(engines, saved) {
  const activity = emptyActivity();
  let measured = 0;
  let settings = null;
  let inspected = 0;
  for (const engine of engines) {
    try {
      const counters = engine.summaryActivity?.snapshot?.();
      const keys = Object.keys(activity);
      if (counters && keys.every(k => Number.isSafeInteger(counters[k]) && counters[k] >= 0)) {
        for (const key of keys) activity[key] += counters[key];
        measured++;
      }
    } catch { /* A retiring engine may no longer support inspection. */ }
    if (!saved) continue;
    try {
      const current = engine.describeSettings?.(saved);
      if (!current) continue;
      if (!settings) settings = {};
      for (const key of settingKeys) {
        const row = current[key];
        const prior = settings[key];
        settings[key] = prior && (row.value !== prior.value || row.source !== prior.source)
          ? { value: null, source: 'mixed' }
          : { value: row.value, source: row.source };
      }
      inspected++;
    } catch { /* An unknown engine cannot establish a host-wide policy. */ }
  }
  return {
    state: !saved ? 'invalid' : inspected && inspected === engines.size ? 'ready' : 'unknown',
    settings: inspected === engines.size ? settings : null,
    measured, activity: measured ? activity : null,
  };
}
