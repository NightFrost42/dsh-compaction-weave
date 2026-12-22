// Layer 4: thin deterministic compaction auditor orchestrating machine hard parameters,
// narrow explicit short prohibition flips, provenance laundering, and lightweight coverage.
// NO inverted index, NO condition/multi-number prose heuristics.

import {
  instructionText,
  isReferencePrefixOnly,
  isSystemReminderOnly,
} from '../instruction-source.js';
import { isReferenceContextKind } from '../source-provenance.js';
import { summaryProse } from '../validate.js';
import {
  coverageOf,
  normalize,
  stripCodeAndCommentBlocks,
  stripExplicitValueCorrection,
  stripListPrefix,
  stripSeqCitations,
} from './normalize.js';
import { extractScalarRequirements, scalarSubjectVerdict, transitionOriginMatches } from './numeric.js';
import {
  filterColloquialNegativeSelfCorrectionFragments,
  isColloquialNegativeSelfCorrectionFragment,
  isPureQuestion,
  scopedScalar,
  scopeSetOf,
  scopesCompatible,
  sourceEvidenceSentences,
  sourceEvidenceSentencesWithSections,
  splitInlineSectionPrefix,
} from './clauses.js';
import {
  BOOL_DIRECTIVE_GUARD_RE,
  extractBooleanSwitches,
  extractCliFlags,
  extractExplicitShortProhibition,
  hasBooleanSwitchConflict,
  hasCliFlagConflict,
  hasExplicitPositiveImperativeFlip,
  hasExplicitShortProhibitionFlip,
  laterScopeDominates,
} from './polarity.js';
import { auditInstructionProvenance } from './provenance.js';

function collectLaterSupersededMaps(trustedEntries) {
  const supersededBool = new Set();
  const supersededCli = new Set();
  const supersededScalar = new Set();

  for (let i = 0; i < trustedEntries.length; i += 1) {
    const entry = trustedEntries[i];
    const later = trustedEntries.slice(i + 1);

    for (const laterEntry of later) {
      if (!laterScopeDominates(entry.line, laterEntry.line)) continue;
      for (const [k] of entry.bMap) {
        if (laterEntry.bMap.has(k)) supersededBool.add(`${i}\0${k}`);
      }
      for (const [f] of entry.cMap) {
        if (laterEntry.cMap.has(f)) supersededCli.add(`${i}\0${f}`);
      }
      for (const scalar of entry.scalars) {
        if (laterEntry.scalars.some((s) => s.subject === scalar.subject)) {
          supersededScalar.add(`${i}\0${scalar.subject}`);
        }
      }
    }
  }
  return { supersededBool, supersededCli, supersededScalar };
}

const ACTIVE_FILES_TAG_RE = /<active-workspace-files\b[^>]*>[\s\S]*?<\/active-workspace-files>/gi;

function findMatchingValueConflict(line, primary, additional, candSentences, includeAll, scopedSource, section = '', colonHeader = '') {
  let matchedSameValue = false, firstPctOnly = false;
  const conflicts = [];
  for (const cand of candSentences) {
    const cList = extractScalarRequirements(cand);
    const scoped = cList.length ? null : scopedScalar(cand);
    if (scoped) cList.push(scoped);
    for (const cScalar of cList) {
      if (!scopesCompatible(line, cand)) continue;
      // Additional keys can prove an explicit conflict, never coverage of the primary.
      const other = cScalar.explicitKey && !cScalar.rangeOrExpr
        ? additional.find((s) => s.subject === cScalar.subject)
        : null;
      if (!other && !primary) continue;
      const source = other || primary;
      // A scoped sentence binds one normalized subject. A shared noun
      // (e.g. timeout and retry timeout) does not identify the same setting.
      if ((scopedSource || scoped) && source.subject !== cScalar.subject) continue;
      const verdict = scalarSubjectVerdict(source, cScalar);
      if (verdict.verdict === 'conflict') {
        const sourceProtected =
          source.directive === true ||
          cScalar.directive === true ||
          EXPLICIT_IMPERATIVE_LINE_RE.test(line) ||
          BOOL_DIRECTIVE_GUARD_RE.test(line) ||
          Boolean(section && (EXPLICIT_IMPERATIVE_LINE_RE.test(section) || BOOL_DIRECTIVE_GUARD_RE.test(section))) ||
          Boolean(colonHeader && (EXPLICIT_IMPERATIVE_LINE_RE.test(colonHeader) || BOOL_DIRECTIVE_GUARD_RE.test(colonHeader)));
        if (!sourceProtected && transitionOriginMatches(source, cScalar)) {
          if (!other) matchedSameValue = true;
          continue;
        }
        const pct = verdict.percentUnitOnlyDiff === true;
        if (!includeAll) return { conflict: true, matchedSameValue: false, candidate: cand, conflicts: [cand], percentUnitOnlyDiff: pct };
        if (conflicts.length === 0) firstPctOnly = pct;
        conflicts.push(cand); break;
      }
      if (!other && verdict.verdict === 'match') matchedSameValue = true;
    }
  }
  if (conflicts.length > 0) return { conflict: true, matchedSameValue: false, candidate: conflicts[0], conflicts, percentUnitOnlyDiff: firstPctOnly };
  return matchedSameValue ? { conflict: false, matchedSameValue: true } : null;
}

const EXPLICIT_IMPERATIVE_LINE_RE = /(?:^|[，,])\s*(?:必须|务必)|^\s*(?:must|shall|always)\b/i;

function withSourceKind(item, entry) {
  return typeof entry.sourceKind === 'string' && entry.sourceKind !== 'user'
    ? { ...item, sourceKind: entry.sourceKind }
    : item;
}

/**
 * Audit compacted summary prose against verified user constraints and provenance.
 * - Polarity & value tamper checks operate on `summaryProse(summaryText)` so verbatim Section 6 cannot mask prose flips.
 * - Coverage checks operate on `checkpointText ?? summaryText` so verbatim `preserved` rules count as covered.
 */
export function auditCompaction({
  userMessages,
  referenceMessages = [],
  provenanceUserMessages = null,
  retiredDecisions = [],
  revisedFields = [],
  summaryText,
  checkpointText,
  threshold,
  includeAllConflicts = false,
}) {
  const original = Array.isArray(userMessages) ? userMessages : [];
  const trustedMessages = original
    .filter(
      (m) =>
        m &&
        !isReferenceContextKind(m.sourceKind) &&
        !m.externalFold &&
        !isSystemReminderOnly(m) &&
        !isReferencePrefixOnly(m),
    )
    .map((m) => ({ ...m, text: instructionText(m) }));

  const limit = typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : 0.6;
  const rawProseText = summaryText ? summaryProse(summaryText) : String(checkpointText ?? '');
  const proseText = rawProseText.split(/\r?\n/).filter((line) => !/^\s*>/.test(line)).join('\n');
  const fullCoverageText = String(checkpointText ?? summaryText ?? '').replace(ACTIVE_FILES_TAG_RE, ' ');
  const proseSentences = sourceEvidenceSentences(stripCodeAndCommentBlocks(proseText));
  const fullNorm = normalize(fullCoverageText);
  const proseNorm = normalize(proseText);

  const trustedEntries = [];
  for (const m of trustedMessages) {
    const stripped = stripCodeAndCommentBlocks(m.text);
    const items = sourceEvidenceSentencesWithSections(stripped);
    const filtered = items.filter(
      (item, i) => !isColloquialNegativeSelfCorrectionFragment(item.text, items[i + 1]?.text ?? ''),
    );
    let activeColonHeader = null;
    for (const item of filtered) {
      if (item.isHeading) {
        activeColonHeader = null;
        continue;
      }
      const line = item.text;
      const inline = splitInlineSectionPrefix(line);
      const clean = stripExplicitValueCorrection(stripListPrefix(stripSeqCitations(inline.text))).trim();
      if (!clean || isPureQuestion(clean)) {
        activeColonHeader = null;
        continue;
      }
      const bMap = extractBooleanSwitches(clean);
      const cMap = extractCliFlags(clean);
      const scalars = extractScalarRequirements(clean);
      const scoped = scalars.length ? null : scopedScalar(clean, true);
      if (scoped) scalars.push(scoped);
      const sReq = scalars.find((s) => !s.rangeOrExpr);
      const shortProhib = extractExplicitShortProhibition(clean);
      if (bMap.size === 0 && cMap.size === 0 && !sReq && !shortProhib && /[:：]\s*$/.test(clean)) {
        activeColonHeader = clean;
      }
      const section = item.section ?? inline.section;
      const explicitImperative =
        bMap.size === 0 && cMap.size === 0 && (!sReq || scoped) && !shortProhib &&
        !clean.includes(';') && !clean.includes('；') && clean.length <= 1500 && EXPLICIT_IMPERATIVE_LINE_RE.test(clean);
      if (bMap.size === 0 && cMap.size === 0 && !sReq && !shortProhib && !explicitImperative) {
        if (!/[:：]\s*$/.test(clean)) activeColonHeader = null;
        continue;
      }
      trustedEntries.push({ seq: m.seq, sourceKind: m.sourceKind, line, section, colonHeader: activeColonHeader, clean, bMap, cMap, scalars, sReq, scoped, shortProhib, explicitImperative });
    }
  }

  const { supersededBool, supersededCli, supersededScalar } = collectLaterSupersededMaps(trustedEntries);

  const lost = [];
  let checked = 0;
  let polarityFlips = 0;
  let worstCoverage = 1;

  if (revisedFields.length) {
    const canonical = text => ' ' + normalize(text).replace(/\s*[:=]\s*/g, '=') + ' ';
    const coverage = canonical(fullCoverageText);
    for (const { seq, line, field, value } of revisedFields) {
      checked++;
      if (coverage.includes(canonical(line)) || coverage.includes(canonical(field + '=' + value))) continue;
      lost.push({ seq, line, reason: 'coverage', coverage: 0 });
      worstCoverage = 0;
    }
  }

  // One message can revise its own settings in a later sentence.
  for (const [i, entry] of trustedEntries.entries()) {
    const ignoredBool = new Set();
    for (const [k] of entry.bMap) {
      if (supersededBool.has(`${i}\0${k}`)) ignoredBool.add(k);
    }
    const ignoredCli = new Set();
    for (const [f] of entry.cMap) {
      if (supersededCli.has(`${i}\0${f}`)) ignoredCli.add(f);
    }
    const isSuperseded = (s) => supersededScalar.has(`${i}\0${s.subject}`);
    const primary = entry.sReq && !isSuperseded(entry.sReq) ? entry.sReq : null;
    const additional = entry.scalars.filter((s) =>
      s.explicitKey && !s.rangeOrExpr && s !== entry.sReq && !isSuperseded(s) &&
      !entry.scalars.some((other) => other !== s && other.subject === s.subject));

    const activeBoolCount = [...entry.bMap.keys()].filter((k) => !ignoredBool.has(k)).length;
    const activeCliCount = [...entry.cMap.keys()].filter((f) => !ignoredCli.has(f)).length;
    const hasActiveDeterministic =
      activeBoolCount > 0 || activeCliCount > 0 || Boolean(primary) || Boolean(entry.shortProhib) || entry.explicitImperative;
    if (!hasActiveDeterministic && !additional.length) continue;

    checked += 1;

    // 1) Explicit boolean switch or CLI flag flip in summary prose
    const boolCliCands = [];
    let boolCliMatched = false;
    for (const cand of proseSentences) {
      if (!scopesCompatible(entry.line, cand)) continue;
      if (hasBooleanSwitchConflict(entry.clean, cand, ignoredBool) || hasCliFlagConflict(entry.clean, cand, ignoredCli)) {
        boolCliCands.push(cand);
        if (!includeAllConflicts) break;
        continue;
      }
      if (!boolCliMatched && (activeBoolCount > 0 || activeCliCount > 0)) {
        const cBool = extractBooleanSwitches(cand);
        const cCli = extractCliFlags(cand);
        const matchedB = [...entry.bMap.entries()].some(([k, sv]) => !ignoredBool.has(k) && sv.size === 1 && cBool.get(k)?.size === 1 && [...sv][0] === [...cBool.get(k)][0]);
        const matchedC = [...entry.cMap.entries()].some(([f, sv]) => !ignoredCli.has(f) && sv.size === 1 && cCli.get(f)?.size === 1 && [...sv][0] === [...cCli.get(f)][0]);
        if (matchedB || matchedC) boolCliMatched = true;
      }
    }
    if (boolCliCands.length > 0) {
      polarityFlips += 1;
      worstCoverage = 0;
      lost.push(withSourceKind({
        seq: entry.seq, line: entry.line, candidate: boolCliCands[0], coverage: 0, reason: 'polarity',
        ...(includeAllConflicts ? { conflicts: boolCliCands.map((c) => ({ reason: 'polarity', candidate: c })) } : {}),
      }, entry));
      continue;
    }

    // 2) Scalar or 100x decimal-vs-percent tamper
    let scalarMatchedEquiv = false;
    if (primary || additional.length) {
      const valCheck = findMatchingValueConflict(entry.line, primary, additional, proseSentences, includeAllConflicts, entry.scoped, entry.section, entry.colonHeader);
      if (valCheck?.conflict) {
        worstCoverage = Math.min(worstCoverage, 0.5);
        lost.push(withSourceKind({
          seq: entry.seq, line: entry.line, candidate: valCheck.candidate, coverage: 0.5, reason: 'value', scalarSubjectMismatch: true,
          ...(valCheck.percentUnitOnlyDiff ? { percentUnitOnlyDiff: true } : {}),
          ...(includeAllConflicts ? { conflicts: valCheck.conflicts.map((c) => ({ reason: 'value', candidate: c })) } : {}),
        }, entry));
        continue;
      } else if (valCheck?.matchedSameValue) {
        scalarMatchedEquiv = true;
      }
    }

    // Scoped values add a contradiction check, never a new prose coverage gate.
    if (!hasActiveDeterministic || (entry.scoped && !entry.explicitImperative &&
        !entry.shortProhib && !activeBoolCount && !activeCliCount)) continue;

    // 3) Narrow explicit short prohibition or positive imperative directly reversed
    const flipRes = entry.shortProhib
      ? hasExplicitShortProhibitionFlip(entry.clean, proseText, includeAllConflicts, { section: entry.section })
      : (entry.explicitImperative ? hasExplicitPositiveImperativeFlip(entry.clean, proseText, includeAllConflicts) : (includeAllConflicts ? [] : null));
    const flipCands = includeAllConflicts ? flipRes : (flipRes ? [flipRes] : []);
    if (flipCands.length > 0) {
      polarityFlips += 1;
      worstCoverage = 0;
      lost.push(withSourceKind({
        seq: entry.seq, line: entry.line, candidate: flipCands[0], coverage: Number(coverageOf(entry.clean, proseNorm).toFixed(3)), reason: 'polarity',
        ...(includeAllConflicts ? { conflicts: flipCands.map((c) => ({ reason: 'polarity', candidate: c })) } : {}),
      }, entry));
      continue;
    }

    // 4) Environment scope & lightweight coverage check against full checkpoint
    const sScopes = entry.shortProhib?.scopes;
    if (sScopes?.size > 0) {
      const fullScopes = scopeSetOf(fullCoverageText);
      const missingScope = [...sScopes].find((sc) => !fullScopes.has(sc));
      if (missingScope) {
        const disjointCand = proseSentences.find((c) => {
          const cs = scopeSetOf(c);
          if (cs.size === 0 || cs.has(missingScope)) return false;
          const cp = extractExplicitShortProhibition(c);
          const sameVerb = entry.shortProhib.verbs && [...entry.shortProhib.verbs].some((v) => cp?.verbs?.has(v));
          return sameVerb && !trustedEntries.some((te) => te !== entry && [...cs].some((t) => scopeSetOf(te.clean).has(t)));
        });
        worstCoverage = Math.min(worstCoverage, 0.5);
        lost.push(withSourceKind({
          seq: entry.seq,
          line: entry.line,
          ...(disjointCand ? { candidate: disjointCand, coverage: 0.5, reason: 'scope' } : { coverage: 0.5, reason: 'coverage' }),
        }, entry));
        continue;
      }
    }
    if (scalarMatchedEquiv || (boolCliMatched && !entry.sReq && !entry.explicitImperative)) continue;
    const covTarget = fullNorm || proseNorm;
    let cov = Number(coverageOf(entry.clean, covTarget).toFixed(3));
    if (!entry.bMap.size && !entry.cMap.size && !entry.sReq && entry.shortProhib?.target && !/(?:允许|可以|放开|放行|\b(?:allow(?:ed|s|ing)?|permit(?:ted|s)?|freely)\b)/i.test(proseText)) {
      cov = Math.max(cov, Number(coverageOf(entry.shortProhib.target, covTarget).toFixed(3)));
    }
    if (cov < worstCoverage) worstCoverage = cov;
    if (cov < limit) {
      lost.push(withSourceKind({
        seq: entry.seq,
        line: entry.line,
        coverage: cov,
        reason: 'coverage',
      }, entry));
    }
  }

  const provenanceSources = Array.isArray(provenanceUserMessages) ? provenanceUserMessages : original;
  const provLost = auditInstructionProvenance({
    userMessages: provenanceSources,
    referenceMessages,
    retiredDecisions,
    summaryText,
  });
  for (const item of provLost) {
    lost.push(item);
    worstCoverage = 0;
  }

  return { checked, lost, polarityFlips, worstCoverage };
}
