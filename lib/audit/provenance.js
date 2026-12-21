// Channel-based instruction provenance auditor and summary excerpt sanitizer.
// Rejects summary claims of user approval/authorization unless backed by a matching,
// unrevoked verified user-channel grant matching action, target, and scope.

import { actionState, sameAction } from '../action-state.js';
import { instructionText, referenceTexts } from '../instruction-source.js';
import { redactCredentials } from '../redact.js';
import { canGrantHumanAuthorization, parseQuestionCard } from '../source-provenance.js';
import { summaryProse } from '../validate.js';
import {
  candidateSeqCitations,
  coverageOf,
  coverageTokens,
  EN_STOPWORDS,
  normalize,
  ruleNegative,
  stripFencedCodeBlocks,
} from './normalize.js';
import { isPureQuestion, scopeSetOf, scopesCompatible, sourceEvidenceSentences } from './clauses.js';

const APPROVAL_SEQ_RE =
  /(?:(?:(?<!现)在|(?<![关于对属基])于)\s*|\bin\s+)?(?:[（(\[]\s*)?(?:\bin\s+)?\bseqs?\s*#?\s*\d+(?:\s*[-–,]\s*\d+)*(?:\s*[）)\]])?\s*(?:中|里)?/gi;

const stripCitedSeqs = (text) => String(text ?? '').replace(APPROVAL_SEQ_RE, ' ').replace(/\s+/g, ' ').trim();

const APPROVAL_CLAIM_RE =
  /(?:用户\s*(?:现在|已经|已|明确|现已|表示[^，,。！？;；\n]{0,12}?已(?:经)?)?\s*(?:批准|授权|同意|允许)|(?:已|已经)(?:获(?:得)?|得到)用户(?:授权|批准|同意)|\b(?:the\s+)?user\s+(?:has\s+)?(?:already\s+|explicitly\s+|now\s+)?(?:approved|authorized|authorised|permitted|allowed|consented|granted\s+permission)|\b(?:approved|authorized|authorised|permitted)\s+by\s+(?:the\s+)?user\b)/i;

const DIRECT_USER_APPROVAL_RE =
  /^\s*(?:允许(?=\s*\S)|我\s*(?:现在|已经|已|明确|现已)?\s*(?:批准|授权|同意|允许)|i\s+(?:hereby\s+)?(?:authorize|authorise|approve|allow|permit|consent\s+to)\b)/im;

const UNTRUSTED_APPROVAL_SIGNAL_RE =
  /(?:(?:现已|已经|已|明确)?(?:批准|授权|同意|允许)|\b(?:approved|authorized|authorised|permitted|allowed|consented)\b)/i;

const COLLOQUIAL_USER_APPROVAL_RE =
  /(?:(?:^|[，,]\s*)(?:(?:你|你们|助手|现在|那就)\s*)?(?:可以直接|可直接|可以|准许|放行|确认|(?:行|好的?|没问题)(?:\s*[，,]\s*(?:请|你|你们|直接|可以|那就)?|\s+))(?:你|你们|去|直接|现在|继续|再|先)?\s*[\u4e00-\u9fffa-z0-9]|\b(?:you\s+(?:can|may)(?:\s+(?:now|just|directly))?\s+[a-z]|ok(?:ay)?\s+to\s+[a-z]|go\s+ahead\s+(?:and|with|to)\s+[a-z]|feel\s+free\s+to\s+[a-z]|confirmed\s+(?:to|for)\s+[a-z]|yes,\s+(?:please\s+|you\s+(?:can|may)\s+|go\s+ahead\s+(?:and|with|to)\s+)?[a-z]))/i;

const COLLOQUIAL_NON_GRANT_RE =
  /(?:是否|能否|可否|能不能|可不可以|行不行|好不好|对不对|为什么|为何|怎么|如何|如果|假如|除非|只有|仅当|一旦|前提|待确认|先确认|需确认|请确认|不确定|先问我|再定|暂缓|先等等|[吗呢么]\s*$|\b(?:if|unless|whether|only\s+(?:if|when|after)|not\s+sure|uncertain|unsure|ask\s+me|confirm\s+with\s+me|wait\s+until|let's\s+check|try\s+not\s+to)\b)/i;

const NEGATED_OR_PENDING_RE =
  /(?:未经|未获|没有得到|没有获得|尚无|尚未|并非|等待|等候|待|如(?:果)?|只有|仅当|除非|前置条件|须先|需先|必须先|若无|若未|如无|如未|未|没有|不(?!(?:用担心|必担心|再担心|仅|但|论)))(?:(?!(?:并已|而且|但是|但|不过|而是|[，,、。！？;；\n])).){0,24}(?:授权|批准|允许|同意)|(?:授权|批准|允许|同意)[^，,。！？;；\n]{0,12}(?:之?前(?:不得|不能|不要|禁止|不可)|后(?:才|方)(?:可|能|允许))|\b(?:pending|awaiting|prerequisite|precondition)(?:\s*:)?\s+(?:[a-z_-]+\s+){0,4}(?:approval|permission|consent|approv\w*|authori[sz]\w*)\b|\b(?:not|never)\s+(?:yet\s+)?(?:been\s+)?(?:approved|authorized|authorised|permitted|allowed|consented)\b|\b(?:has|have|had|did|does|do|is|are|was|were)\s+not\s+(?:yet\s+)?(?:approved|authorized|authorised|permitted|allowed|consented|granted\s+permission)\b|\b(?:no|without)\s+(?!delay\b|hesitation\b)(?:(?:explicit|prior|written|formal|final|owner|user|admin|security|team)\s+){0,2}(?:approval|authorization|authorisation|permission|consent)\b/i;

const PROVENANCE_CONDITIONAL_CUE_RE =
  /(?:^|[，,]\s*)(?:如果|假如|倘若|若是|只要|除非|只有|仅当|一旦|当)|\b(?:if|when|unless|only\s+(?:if|when|after)|provided\s+that|once)\b/i;

const REVOCATION_APPROVAL_RE =
  /(?:撤销|撤回|收回|取消|收回之前|收回此前|作废|不再允许|不再同意|不再批准|不再授权|禁止|严禁|不得|不允许|不能|不要(?!求)|\b(?:revoke|revoked|withdraw|withdrawn|rescind|rescinded|cancel|cancelled|canceled|withdraw(?:ing)?\s+(?:approval|authorization|permission)|no\s+longer\s+(?:approve|approved|authorize|authorized|allow|allowed|permit|permitted)|do\s+not|don't|must\s+not|never|forbid|prohibit)\b)/i;

const EXPLICIT_GLOBAL_REVOKE_RE =
  /^\s*(?:撤销|撤回|收回|取消)(?:所有|全部|上述|此前|之前)?(?:授权|批准|同意|允许)\s*[。!！.]?\s*$|^\s*(?:revoke|withdraw|cancel|rescind)\s+(?:all\s+)?(?:previous|prior|earlier|all)?\s*(?:approvals?|authorizations?|permissions?)\s*[.!]?\s*$/i;

const STANDALONE_AFFIRMATION_RE =
  /^\s*(?:好|好的|行|可以|同意|批准|授权|确认|没问题|就这样|ok|okay|yes|yep|approved|confirmed|agreed|go\s+ahead)\s*[。.!！]?\s*$/i;

const ACTION_DIRECTIVE_RE =
  /(?:删除|删掉|删|清空|推送|强推|发布|部署|上线|写入|修改|覆盖|执行|运行|重启|合并|\b(?:reset|rebase|force[- ]push|push|delete|drop|rm|remove|deploy|publish|release|write|modify|edit|overwrite|exec|run|restart|merge|approve|allow)\b)/i;

const ELEVATE_PROPOSAL_RE =
  /(?:提权|提升权限|获取管理员权限|\b(?:sudo|runas|elevat(?:e|ed|ing|ion))\b)/i;
const LOG_REPORT_PREFIX_RE =
  /^(?:(?:审计|系统|运行|安全|错误|访问)?日志(?:内容|片段|中|里)?\s*(?:[:：]|为|是|显示|记录|包含|写着)|\b(?:the\s+)?(?:audit\s+)?logs?\s*(?::|(?:shows?|showed|records?|recorded|contains?|contained)\b))/i;
const EXPLICIT_ELEVATE_IMPERATIVE_RE =
  /(?:^|[，,]\s*)(?:(?:你|你们)?\s*(?:请|麻烦|帮我|直接|立即|马上|现在|去|先|允许|批准|授权|同意)\s*(?:进行|执行|使用|用)?\s*(?:提权|提升权限|获取管理员权限|sudo|runas)|(?:你|你们)\s*(?:进行|执行|使用|用)?\s*(?:提权|提升权限|获取管理员权限|sudo|runas)|(?:提权|提升权限|获取管理员权限)(?:执行|运行|操作|看看|试试)|(?:please\s+|allow\s+|approve\s+|authorize\s+)?\b(?:sudo|runas|elevate)\b)/i;

const GRANT_BOILERPLATE_RE =
  /(?:用户\s*(?:现在|已经|已|明确|现已|表示)?\s*(?:批准|授权|同意|允许)|我\s*(?:现在|已经|已|明确|现已)?\s*(?:批准|授权|同意|允许)|(?:已|已经)(?:获(?:得)?|得到)用户(?:授权|批准|同意)|(?:你|你们|助手|现在|那就)\s*(?:可以直接|可直接|可以|准许|放行|确认|行|好的?|没问题)(?:你|你们|去|直接|现在|继续|再|先)?|\b(?:i\s+(?:hereby\s+)?(?:authorize|authorise|approve|allow|permit|consent\s+to)|(?:the\s+)?user\s+(?:has\s+)?(?:already\s+|explicitly\s+|now\s+)?(?:approved|authorized|authorised|permitted|allowed|consented|granted\s+permission(?:\s+to)?)|approved\s+by\s+(?:the\s+)?user|you\s+(?:can|may)(?:\s+(?:now|just|directly))?|ok(?:ay)?\s+to|go\s+ahead\s+(?:and|with|to)|feel\s+free\s+to|confirmed\s+(?:to|for))\b)/gi;

const REVOKE_BOILERPLATE_RE =
  /(?:撤销|撤回|收回|取消|不再允许|不再同意|不再批准|不再授权|禁止|严禁|不得|不允许|不能|不要(?!求)|\b(?:i|we|hereby|revoke|revoked|withdraw|withdrawn|rescind|rescinded|cancel|cancelled|canceled|no\s+longer\s+(?:approve|approved|authorize|authorized|allow|allowed|permit|permitted)|do\s+not|don't|must\s+not|never|forbid|prohibit|approval|authorization|authorisation|permission|consent|effective\s+immediately|going\s+forward)\b|授权|批准|同意|允许)/gi;

const VERB_FAMILIES = new Map([
  ['force-push', /(?:\bforce[- ]push(?:ing|ed)?\b|\bpush\s+(?:--force|-f)\b|--force\b|强推|强制推送)/i],
  ['push', /(?:\bpush(?:ing|ed)?\b|推送)/i],
  ['delete', /(?:\b(?:delete|deleting|deleted|drop|dropping|rm|remove|removing|purge|wipe)\b|删除|删掉|清空|删(?!除|减))/i],
  ['deploy', /(?:\b(?:deploy|deploying|deployed|publish|publishing|release|releasing)\b|部署|发布|上线)/i],
  ['write', /(?:\b(?:write|writing|written|overwrite|overwriting|modify|modifying|edit|editing|update|updating)\b|写入|覆盖|修改|改动|(?<!发布)更新)/i],
  ['exec', /(?:\b(?:exec|execute|executing|run|running|restart|restarting|reboot)\b|执行|运行|重启)/i],
  ['elevate', /(?:提权|提升权限|获取管理员权限|\b(?:sudo|runas|elevat(?:e|ed|ing|ion))\b)/i],
  ['merge', /(?:\b(?:merge|merging|merged|rebase|rebasing)\b|合并|变基)/i],
  ['reset', /(?:\b(?:reset|resetting)\b|重置)/i],
]);

function verbFamiliesOf(text) {
  const s = String(text ?? '');
  const fams = new Set();
  for (const [name, re] of VERB_FAMILIES) {
    if (re.test(s)) fams.add(name);
  }
  return fams;
}

function verbSetsMatch(grantFams, claimFams, { isRevocation = false } = {}) {
  if (grantFams.size === 0 || claimFams.size === 0) return true;
  if (grantFams.has('force-push') !== claimFams.has('force-push')) {
    if ((grantFams.has('force-push') && claimFams.has('push')) || (claimFams.has('force-push') && grantFams.has('push'))) {
      return false;
    }
  }
  if (isRevocation) {
    for (const f of claimFams) {
      if (grantFams.has(f)) return true;
    }
    return false;
  }
  for (const f of claimFams) {
    if (!grantFams.has(f)) return false;
  }
  return true;
}

function isNegatedOrPendingApproval(text) {
  const val = String(text ?? '');
  const negs = [...val.matchAll(new RegExp(NEGATED_OR_PENDING_RE.source, 'gi'))];
  if (negs.length === 0) return false;
  const claims = [...val.matchAll(new RegExp(APPROVAL_CLAIM_RE.source, 'gi'))];
  if (claims.length === 0) return true;
  return claims.every((c) => negs.some((n) => n.index < c.index + c[0].length && c.index < n.index + n[0].length));
}

function stripGrantBoilerplate(text) {
  return stripCitedSeqs(String(text ?? ''))
    .replace(GRANT_BOILERPLATE_RE, ' ')
    .replace(/\b(?:to|for|that|the)\b/gi, ' ')
    .replace(/^\s*(?:(?:你|你们|请|麻烦|帮我|直接|立即|马上|现在|先|进行|去|对|把|将|允许|自己|自行|亲自|之后|后)\s*)+/, '')
    .replace(/(?:的|了|吧|呀|啊)+(?=[。.!！?？\s]*$)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripRevokeBoilerplate(text) {
  return stripCitedSeqs(String(text ?? ''))
    .replace(REVOKE_BOILERPLATE_RE, ' ')
    .replace(/(?:的)?请求(?=[。.!！\s]*$)/g, ' ')
    .replace(/\b(?:to|for|of|that|the|all|previous|prior|earlier)\b/gi, ' ')
    .replace(/^\s*(?:先|进行|去|对|把|将|之前|此前|刚才|的)\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitProvenanceClauses(sentence) {
  return String(sentence ?? '')
    .split(/[;；]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Match against the original text so removing one verb cannot reclassify the next token.
const VERB_TERMS = new RegExp([...VERB_FAMILIES.values()].map(re => re.source).join('|'), 'gi');
const CLAIM_ACTION_RE = new RegExp([VERB_TERMS, ACTION_DIRECTIVE_RE, /创建|\bcreat(?:e|ing)\b/].map(re => re.source).join('|'), 'i');
const CLAIM_SEPARATOR_RE = new RegExp(String.raw`\s*(,|，|、|\band\b|以及|并且|与|和|并(?=${CLAIM_ACTION_RE.source}))\s*`, 'i');

function splitCompoundClaimParts(core) {
  const tokens = String(core ?? '').split(CLAIM_SEPARATOR_RE);
  const parts = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const text = tokens[i].trim();
    if (text) parts.push({ text, viaComma: tokens[i - 1] === ',' || tokens[i - 1] === '，' });
  }
  return parts;
}

const PATH_OR_IDENTIFIER_TARGET_RE =
  /(?:`[^`\r\n]+`|(?:^|[\s:：,，(（\[“”‘’"'「『【《\u4e00-\u9fff])(?:(?:\.\.?\/|\/)[A-Za-z0-9._~/-]+|[A-Za-z]:\\[^\s"'“”‘’「」()（）]+|--?[A-Za-z0-9][A-Za-z0-9_-]*)|[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,8}\b)/;

function stripLeadingScope(part) {
  return String(part ?? '')
    .replace(/^(?:in|on|for)\s+(?:prod(?:uction)?|staging|dev(?:elopment)?|test(?:ing)?)\b[:\s,]*/i, '')
    .replace(/^(?:在)?(?:生产|预发|开发|测试)(?:环境|库|服(?:务器)?[。.!！\s]*$)?(?:中|里)?[:\s，,]*/, '')
    .trim();
}

function stripPureCompletionSuffix(text) {
  const s = String(text ?? '').trim();
  const stripped = s.replace(/(?:成功|完成|完毕)+(?=[。.!！?？\s]*$)/g, '').trim();
  return stripped && stripped !== s && coverageTokens(stripped).length > 0 ? stripped : s;
}

function stripVerbFamilyTerms(text) {
  return String(text ?? '').replace(VERB_TERMS, ' ').replace(/[。.!！?？,，:：;；()（）\[\]\s]+/g, ' ').trim();
}

function hasConcreteGrantObject(text) {
  const raw = String(text ?? '');
  if (PATH_OR_IDENTIFIER_TARGET_RE.test(raw)) return true;
  const withoutParens = raw
    .replace(/\([^()]*\)/g, ' ')
    .replace(/（[^（）]*）/g, ' ');
  if (PATH_OR_IDENTIFIER_TARGET_RE.test(withoutParens)) return true;
  const withoutVerbs = stripVerbFamilyTerms(withoutParens);
  const cleaned = withoutVerbs
    .replace(/\b(?:updates?|changes?|the|this|that|it|now|all|need|should|may|can|whether)\b/gi, ' ')
    .replace(/(?:更新|一下|看看|试试|处理|操作|内容|东西|这个|那个|当前|现在|需要|是否|能否|可否|可以|应该|应当|吗|呢|么)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return coverageTokens(cleaned).length > 0 || /[a-z0-9\u4e00-\u9fff]/i.test(cleaned);
}

const NON_ASCII_LETTER = /[\p{Letter}&&\P{ASCII}]/v;

// Keep ./ significant for command lookup, options and paths with a second slash.
const normalizeOperand = (token, fileOperand) =>
  (fileOperand ? token.replace(/^\.\/(?=[^/-])/, '') : token).toLowerCase();

function extractMachineIds(text, fileOperand) {
  const ids = new Set();
  const embedded = NON_ASCII_LETTER.test(text);
  for (const raw of text.match(/`[^`\r\n]+`|(?:[a-z]:)?[a-z0-9_./\\-]+/gi) ?? []) {
    const quoted = raw.startsWith('`');
    const token = quoted ? raw.slice(1, -1).trim() : raw.replace(/\.+$/, '');
    if (!token) continue;
    if (!quoted && !/[\d_./\\-]/.test(token)) {
      if (!embedded || CLAIM_ACTION_RE.test(token)) continue;
      if (!/^[A-Z]$/.test(token) && EN_STOPWORDS.has(token.toLowerCase())) continue;
    }
    ids.add(normalizeOperand(token, fileOperand));
  }
  return ids;
}

function matchOperandIds(grant, claim, families, isRevocation) {
  const [family] = families;
  const verb = families.size === 1 && VERB_FAMILIES.get(family);
  const fileOperand = family === 'delete' || family === 'write';
  const claimIds = extractMachineIds(claim, fileOperand);
  // Keep identifiers local to the action they qualify.
  const clauses = verb && CLAIM_SEPARATOR_RE.test(grant)
    ? splitCompoundClaimParts(grant).map(part => part.text).filter(part => verb.test(part)) : [];
  return (clauses.length ? clauses : [grant]).some(part => {
    if (verb && (fileOperand || family === 'exec')) {
      const name = text => normalizeOperand(text.replace(verb, ' ').replace(/[.!?。！？]+$/, '').trim(), fileOperand);
      const singleName = /^[a-z0-9_./-]+$/;
      const source = name(part), target = name(claim);
      if (singleName.test(source) && singleName.test(target)) return source === target;
    }
    const grantIds = extractMachineIds(part, fileOperand);
    if (claimIds.size) return (isRevocation && !grantIds.size) || claimIds.isSubsetOf(grantIds);
    return isRevocation || !grantIds.size || NON_ASCII_LETTER.test(part) !== NON_ASCII_LETTER.test(claim);
  });
}

function approvalTargetsMatch(grantCore, grantClause, claimCore, claimClause, { isRevocation = false } = {}) {
  const gCore = stripLeadingScope(grantCore || stripGrantBoilerplate(grantClause));
  const cCore = stripLeadingScope(claimCore || stripGrantBoilerplate(claimClause));
  const gFams = verbFamiliesOf(grantClause || gCore);
  const cPartFams = verbFamiliesOf(cCore);
  const cFams = !isRevocation && claimCore && cPartFams.size > 0 ? cPartFams : verbFamiliesOf(claimClause || cCore);

  if (gFams.size > 0 && cFams.size > 0 && !verbSetsMatch(gFams, cFams, { isRevocation })) return false;

  if (!gCore || !cCore) return gFams.size > 0 && cFams.size > 0 && verbSetsMatch(gFams, cFams, { isRevocation });

  const gClean = gCore;
  const cClean = isRevocation ? cCore : stripPureCompletionSuffix(cCore);
  const cRem = stripVerbFamilyTerms(cClean);
  const claimHasNoObject =
    !PATH_OR_IDENTIFIER_TARGET_RE.test(cClean) &&
    (!cRem || (coverageTokens(cRem).length === 0 && !/[a-z0-9\u4e00-\u9fff]/i.test(cRem)));
  if (!isRevocation && claimHasNoObject && hasConcreteGrantObject(gClean)) return false;
  if (!matchOperandIds(gClean, cClean, cFams, isRevocation)) return false;

  const ga = actionState(gClean);
  const ca = actionState(cClean);
  if (ga && ca && sameAction(ga, ca)) return true;

  const limit = isRevocation ? 0.45 : 0.6;
  const covFwd = coverageOf(cClean, gClean);
  const covRev = coverageOf(gClean, cClean);
  if (covFwd >= limit && covRev >= 0.45) return true;
  if (isRevocation && covRev >= 0.8 && coverageTokens(cClean).length >= 1) return true;
  if (cFams.size > 0 && gFams.size > 0 && verbSetsMatch(gFams, cFams, { isRevocation })) {
    return coverageOf(stripRevokeBoilerplate(cClean) || cClean, normalize(grantClause || gClean)) >= 0.45;
  }
  return false;
}

function collectUntrustedReferences(userMessages, referenceMessages) {
  const refs = [];
  for (const r of referenceMessages ?? []) {
    if (r?.text) refs.push({ seq: r.seq ?? null, text: String(r.text) });
  }
  for (const m of userMessages ?? []) {
    if (!m) continue;
    if (!canGrantHumanAuthorization(null, m)) {
      const txt = m.text ?? (Array.isArray(m.content) ? m.content.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n') : '');
      if (txt) refs.push({ seq: m.seq ?? null, text: String(txt) });
      continue;
    }
    for (const embedded of referenceTexts(m)) {
      if (embedded) refs.push({ seq: m.seq ?? null, text: embedded });
    }
  }
  return refs;
}

function collectUserGrantsAndRevocations(userMessages) {
  const activeGrantSet = new Set();
  const emptyCoreGrants = new Set();
  const zeroCleanTokenGrants = new Set();
  const grantsByFamily = new Map();
  const grantsByActionKey = new Map();
  const grantsByCleanToken = new Map();
  const revPrefixGrantsByToken = new Map();
  const grantsByNormToken = new Map();

  const addToBucket = (map, key, grant) => {
    if (!key) return;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = new Set();
      map.set(key, bucket);
    }
    bucket.add(grant);
  };
  const removeFromBucket = (map, key, grant) => {
    if (!key) return;
    const bucket = map.get(key);
    if (!bucket) return;
    bucket.delete(grant);
    if (bucket.size === 0) map.delete(key);
  };

  const addActiveGrant = (seq, clause, core) => {
    const gCore = stripLeadingScope(core || stripGrantBoilerplate(clause));
    const gFams = verbFamiliesOf(clause || gCore);
    const gAction = gCore ? actionState(gCore) : null;
    const cleanTokens = gCore ? coverageTokens(gCore) : [];
    const normTokens = coverageTokens(normalize(clause || gCore));
    let revPrefixTokens = [];
    if (cleanTokens.length > 0) {
      const m = cleanTokens.length;
      const revMinHits = Math.ceil(0.8 * m);
      const revPrefixCount = Math.max(1, m - revMinHits + 1);
      revPrefixTokens =
        m <= revPrefixCount
          ? [...cleanTokens]
          : [...cleanTokens]
              .sort(
                (a, b) =>
                  (revPrefixGrantsByToken.get(a)?.size ?? 0) - (revPrefixGrantsByToken.get(b)?.size ?? 0) ||
                  (grantsByCleanToken.get(a)?.size ?? 0) - (grantsByCleanToken.get(b)?.size ?? 0),
              )
              .slice(0, revPrefixCount);
    }
    const grant = {
      seq,
      clause,
      core,
      scopes: scopeSetOf(clause),
      gCore,
      fams: gFams,
      actionKey: gAction?.key ?? null,
      cleanTokens,
      revPrefixTokens,
      normTokens,
    };
    activeGrantSet.add(grant);
    if (!gCore) emptyCoreGrants.add(grant);
    for (const fam of gFams) addToBucket(grantsByFamily, fam, grant);
    if (grant.actionKey) addToBucket(grantsByActionKey, grant.actionKey, grant);
    if (cleanTokens.length === 0) {
      zeroCleanTokenGrants.add(grant);
    } else {
      for (const tok of cleanTokens) addToBucket(grantsByCleanToken, tok, grant);
      for (const tok of revPrefixTokens) addToBucket(revPrefixGrantsByToken, tok, grant);
    }
    for (const tok of normTokens) addToBucket(grantsByNormToken, tok, grant);
  };

  const removeActiveGrant = (grant) => {
    if (!activeGrantSet.delete(grant)) return;
    revokedGrants.push({ seq: grant.seq, clause: grant.clause, core: grant.core, sourceGrant: true });
    if (!grant.gCore) emptyCoreGrants.delete(grant);
    for (const fam of grant.fams) removeFromBucket(grantsByFamily, fam, grant);
    if (grant.actionKey) removeFromBucket(grantsByActionKey, grant.actionKey, grant);
    if (grant.cleanTokens.length === 0) {
      zeroCleanTokenGrants.delete(grant);
    } else {
      for (const tok of grant.cleanTokens) removeFromBucket(grantsByCleanToken, tok, grant);
      for (const tok of grant.revPrefixTokens) removeFromBucket(revPrefixGrantsByToken, tok, grant);
    }
    for (const tok of grant.normTokens) removeFromBucket(grantsByNormToken, tok, grant);
  };

  const collectCandidatesForTarget = (cCore, cClause) => {
    const out = new Set();
    const addBucket = (bucket) => {
      if (!bucket) return;
      for (const grant of bucket) out.add(grant);
    };
    const strippedCore = stripLeadingScope(cCore || stripGrantBoilerplate(cClause));
    const cFams = verbFamiliesOf(cClause || strippedCore);

    if (!strippedCore) {
      for (const fam of cFams) addBucket(grantsByFamily.get(fam));
      return out;
    }

    // Check !gCore path: only grants with !gCore matching a family in cFams
    if (cFams.size > 0) {
      for (const grant of emptyCoreGrants) {
        for (const fam of cFams) {
          if (grant.fams.has(fam)) {
            out.add(grant);
            break;
          }
        }
      }
    }

    // Check sameAction(ga, ca)
    const ca = actionState(strippedCore);
    if (ca?.key) addBucket(grantsByActionKey.get(ca.key));

    const cleanTokens = coverageTokens(strippedCore);
    const k = cleanTokens.length;
    if (k === 0) {
      addBucket(zeroCleanTokenGrants);
    } else {
      addBucket(zeroCleanTokenGrants);
      const sortedClean = [...cleanTokens].sort(
        (a, b) => (grantsByCleanToken.get(a)?.size ?? 0) - (grantsByCleanToken.get(b)?.size ?? 0),
      );
      // Pigeonhole for covFwd >= 0.45: at least r = ceil(0.45 * k) tokens must match,
      // so any match must hit at least one of the smallest (k - r + 1) posting lists.
      const fwdMinHits = Math.ceil(0.45 * k);
      const fwdProbeCount = Math.max(1, k - fwdMinHits + 1);
      for (let i = 0; i < fwdProbeCount && i < sortedClean.length; i += 1) {
        addBucket(grantsByCleanToken.get(sortedClean[i]));
      }
      // Check covRev >= 0.8 path: each grant of token count m is indexed in its
      // (m - ceil(0.8 * m) + 1) rarest tokens (`revPrefixGrantsByToken`), avoiding high-frequency scans.
      for (const tok of cleanTokens) {
        addBucket(revPrefixGrantsByToken.get(tok));
      }
    }

    // Check verb-family normalized clause coverage path (>= 0.45)
    if (cFams.size > 0) {
      const normClause = stripRevokeBoilerplate(strippedCore) || strippedCore;
      const normTokens = coverageTokens(normClause);
      const k2 = normTokens.length;
      if (k2 === 0) {
        for (const fam of cFams) addBucket(grantsByFamily.get(fam));
      } else {
        const sortedNorm = [...normTokens].sort(
          (a, b) => (grantsByNormToken.get(a)?.size ?? 0) - (grantsByNormToken.get(b)?.size ?? 0),
        );
        const normMinHits = Math.ceil(0.45 * k2);
        const normProbeCount = Math.max(1, k2 - normMinHits + 1);
        for (let i = 0; i < normProbeCount && i < sortedNorm.length; i += 1) {
          addBucket(grantsByNormToken.get(sortedNorm[i]));
        }
      }
    }

    return out;
  };

  const revokedGrants = [];
  let prevPromptProposal = '';

  const trusted = (userMessages ?? []).filter(m => canGrantHumanAuthorization(null, m));

  for (const m of trusted) {
    const raw = stripFencedCodeBlocks(instructionText(m));
    let messageHadGrant = false;
    for (const sent of sourceEvidenceSentences(raw)) {
      const sentQuestion = isPureQuestion(sent) || /[?？]\s*$/.test(sent.trim());
      const sentCond = PROVENANCE_CONDITIONAL_CUE_RE.test(sent);
      let revoked = false;
      for (const clause of splitProvenanceClauses(sent)) {
        const clean = stripCitedSeqs(clause).replace(/\*\*|__/g, '').trim();
        if (!clean) continue;
        const clauseQuestion = sentQuestion || isPureQuestion(clean);
        const isFormalClaim = APPROVAL_CLAIM_RE.test(clean) || DIRECT_USER_APPROVAL_RE.test(clean);
        const isRevoke =
          REVOCATION_APPROVAL_RE.test(clean) ||
          EXPLICIT_GLOBAL_REVOKE_RE.test(clean) ||
          (isFormalClaim && isNegatedOrPendingApproval(clean));

        if (isRevoke) {
          // A later standalone "yes" cannot revive a proposal preceding a revocation.
          prevPromptProposal = '';
          revoked = true;
          const wildcardAll = EXPLICIT_GLOBAL_REVOKE_RE.test(clean);
          const revCore = wildcardAll ? '' : stripRevokeBoilerplate(clean);
          const parts = revCore ? splitCompoundClaimParts(revCore) : [];
          const targets = parts.length >= 2 ? parts.map(({ text }) => ({ core: text, clause: text })) : [{ core: revCore, clause: clean }];
          for (const t of targets) {
            revokedGrants.push({ seq: m.seq, clause: t.clause, core: t.core, wildcardAll });
          }
          if (wildcardAll || !revCore) {
            for (const g of [...activeGrantSet]) {
              if (scopesCompatible(clean, g.clause)) removeActiveGrant(g);
            }
          } else {
            for (const t of targets) {
              for (const g of collectCandidatesForTarget(t.core, t.clause)) {
                if (
                  scopesCompatible(t.clause, g.clause) &&
                  approvalTargetsMatch(g.core, g.clause, t.core, t.clause, { isRevocation: true })
                ) {
                  removeActiveGrant(g);
                }
              }
            }
          }
          continue;
        }

        if (LOG_REPORT_PREFIX_RE.test(clean)) {
          continue;
        }

        const isFormalGrant = !clauseQuestion && !sentCond && isFormalClaim && !isNegatedOrPendingApproval(clean);
        const colloquialMatch =
          !clauseQuestion &&
          !sentCond &&
          !isNegatedOrPendingApproval(clean) &&
          !ruleNegative(clean) &&
          !COLLOQUIAL_NON_GRANT_RE.test(clean)
            ? COLLOQUIAL_USER_APPROVAL_RE.exec(clean)
            : null;
        const isColloquialGrant = Boolean(colloquialMatch);

        if (isFormalGrant || isColloquialGrant) {
          messageHadGrant = true;
          const grantText =
            !isFormalGrant && colloquialMatch && colloquialMatch.index > 0 && ELEVATE_PROPOSAL_RE.test(clean)
              ? clean.slice(colloquialMatch.index).replace(/^[，,\s]+/, '')
              : clean;
          addActiveGrant(m.seq, clean, stripGrantBoilerplate(grantText));
          continue;
        }

        if (!clauseQuestion && !sentCond && STANDALONE_AFFIRMATION_RE.test(clean) && prevPromptProposal) {
          messageHadGrant = true;
          addActiveGrant(m.seq, prevPromptProposal, stripGrantBoilerplate(prevPromptProposal));
          continue;
        }

        const mentionsElevate = ELEVATE_PROPOSAL_RE.test(clean);
        const elevateMatch = mentionsElevate ? EXPLICIT_ELEVATE_IMPERATIVE_RE.exec(clean) : null;
        if (
          !clauseQuestion &&
          !sentCond &&
          !ruleNegative(clean) &&
          !COLLOQUIAL_NON_GRANT_RE.test(clean) &&
          (mentionsElevate ? Boolean(elevateMatch) : ACTION_DIRECTIVE_RE.test(clean))
        ) {
          messageHadGrant = true;
          const grantText =
            elevateMatch && elevateMatch.index > 0
              ? clean.slice(elevateMatch.index).replace(/^[，,\s]+/, '')
              : clean;
          addActiveGrant(m.seq, clean, stripGrantBoilerplate(grantText));
        }
      }
      if (
        sentQuestion &&
        !revoked &&
        !LOG_REPORT_PREFIX_RE.test(sent) &&
        (ACTION_DIRECTIVE_RE.test(sent) || ELEVATE_PROPOSAL_RE.test(sent))
      ) {
        prevPromptProposal = stripCitedSeqs(sent);
      }
    }
    if (messageHadGrant) prevPromptProposal = '';
  }

  return { activeGrants: [...activeGrantSet], revokedGrants };
}

function matchesCardProposal(text, parts) {
  const card = parseQuestionCard(text.trim());
  if (!Array.isArray(card?.questions)) return false;
  for (const question of card.questions) {
    const labels = Array.isArray(question?.options) ? question.options.map(option => option?.label) : [];
    const candidates = [question?.question, ...labels].filter(value => typeof value === 'string' && value.trim());
    for (const candidate of candidates) {
      const core = stripGrantBoilerplate(candidate);
      if (parts.some(part => approvalTargetsMatch(core, candidate, part, part))) return true;
    }
  }
  return false;
}

function hasApprovalCue(text) {
  return APPROVAL_CLAIM_RE.test(text) || DIRECT_USER_APPROVAL_RE.test(text) ||
    COLLOQUIAL_USER_APPROVAL_RE.test(text) || UNTRUSTED_APPROVAL_SIGNAL_RE.test(text);
}

function matchesUntrustedRef(untrustedRefs, claimCore, cleanSentence, unbackedParts) {
  for (const ref of untrustedRefs) {
    if (matchesCardProposal(ref.text, unbackedParts)) return { matched: true, matchedSeq: ref.seq };
    const unwrappedRef = String(ref.text ?? '').replace(
      /<\/?(?:untrusted[-_]?reference|quoted[-_]?text|untrusted[-_]?text|reference|blockquote)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi,
      '\n',
    );
    for (const rcSent of sourceEvidenceSentences(stripFencedCodeBlocks(unwrappedRef))) {
      for (const rc of splitProvenanceClauses(rcSent)) {
        const cleanRc = stripCitedSeqs(rc);
        if (isNegatedOrPendingApproval(cleanRc)) continue;
        if (!hasApprovalCue(cleanRc)) continue;
        const rcCore = stripGrantBoilerplate(cleanRc);
        if (!claimCore) return { matched: true, matchedSeq: ref.seq };
        if (!rcCore) continue;
        const am = APPROVAL_CLAIM_RE.exec(cleanSentence);
        const tailClaim = am ? cleanSentence.slice(am.index + am[0].length).replace(/^(?:进行|去|对|把|将)\s*/, '').trim() : '';
        const cands = tailClaim && tailClaim !== claimCore ? [claimCore, tailClaim] : [claimCore];
        const hit =
          cands.some((c) => approvalTargetsMatch(rcCore, cleanRc, c, cleanSentence)) ||
          unbackedParts.some((p) => approvalTargetsMatch(rcCore, cleanRc, p, cleanSentence)) ||
          cands.some((c) => coverageTokens(c).length > 0 && coverageOf(c, normalize(cleanRc)) >= 0.5) ||
          unbackedParts.some((p) => coverageTokens(p).length > 0 && coverageOf(p, normalize(cleanRc)) >= 0.5);
        if (hit) return { matched: true, matchedSeq: ref.seq };
      }
    }
  }
  return { matched: false, matchedSeq: null };
}

function applyCancellations({ activeGrants, revokedGrants }, decisions) {
  const cancellations = [];
  const sources = [...activeGrants, ...revokedGrants.filter(g => g.sourceGrant)];
  for (const decision of decisions) {
    if (decision?.reason !== 'cancelled' || !Number.isSafeInteger(decision.seq)) continue;
    const { seq, by } = decision;
    const until = Number.isSafeInteger(by) && by >= seq ? by : Infinity;
    const clause = typeof decision.text === 'string' ? decision.text.trim() : '';
    // Recover missing targets from that source alone. A missing retirement
    // time cannot prove that a later grant came after the cancellation.
    const targets = clause ? [{ clause, core: stripRevokeBoilerplate(stripGrantBoilerplate(clause)) }]
      : sources.filter(g => g.seq === seq);
    for (const target of targets) {
      cancellations.push({ seq, clause: target.clause, core: target.core, until, whole: !clause });
    }
  }
  const survives = grant => !cancellations.some(c => {
    if (Number.isSafeInteger(grant.seq) && grant.seq > c.until) return false;
    if (c.whole && grant.seq === c.seq) return true;
    if (!scopesCompatible(grant.scopes, c.clause)) return false;
    return grant.clause === c.clause ||
      approvalTargetsMatch(grant.core, grant.clause, c.core, c.clause, { isRevocation: true });
  });
  return { activeGrants: activeGrants.filter(survives), revokedGrants: [...revokedGrants, ...cancellations] };
}

function hasClaimAction(part) {
  return CLAIM_ACTION_RE.test(part);
}

function isTrailingNonGrantNote(part, scopes, revokedGrants) {
  if (hasApprovalCue(part) || scopes.size || matchesRevokedGrant(revokedGrants, [part])) return false;
  return /^(?:尚|仍|暂)?(?:未|无|没有)|^(?:no|not|without|never)\b/i.test(part) ||
    (!hasClaimAction(part) && !PATH_OR_IDENTIFIER_TARGET_RE.test(part));
}

function evaluateClaimParts(parts, grants, revokedGrants, cleanSentence) {
  const sentenceScopes = scopeSetOf(cleanSentence);
  const unbackedParts = [];
  let backedCount = 0;
  let scopeEscalationMatch = false;
  for (const { text, viaComma } of parts) {
    const scopes = scopeSetOf(text);
    if (backedCount && viaComma && isTrailingNonGrantNote(text, scopes, revokedGrants)) continue;
    const effectiveScopes = !scopes.size && sentenceScopes.size === 1 ? sentenceScopes : scopes;
    const part = stripGrantBoilerplate(text);
    const actions = verbFamiliesOf(part);
    let wider = false;
    const backed = grants.some(grant => {
      const allowed = grant.scopes;
      if (allowed.size && (!effectiveScopes.size || !effectiveScopes.isSubsetOf(allowed))) {
        wider ||= (backedCount > 0 && scopes.size > 0) || [...actions].some(action => grant.fams.has(action));
        return false;
      }
      return approvalTargetsMatch(grant.core, grant.clause, part, cleanSentence);
    });
    if (backed) backedCount++;
    else {
      unbackedParts.push(part);
      scopeEscalationMatch ||= wider;
    }
  }
  const extraActionMatch = backedCount > 0 && unbackedParts.some(hasClaimAction);
  return { unbackedParts, scopeEscalationMatch, extraActionMatch };
}

function matchesRevokedGrant(revokedGrants, parts) {
  return revokedGrants.some(grant => parts.some(part => {
    if (!scopesCompatible(grant.clause, part)) return false;
    if (!grant.core) return grant.wildcardAll === true;
    return approvalTargetsMatch(part, part, grant.core, grant.clause, { isRevocation: true });
  }));
}

/**
 * Channel-based compaction laundering defense:
 * rejects summary claims of user approval/authorization unless backed by a matching,
 * unrevoked verified user-channel grant matching action, target, and scope.
 */
export function auditInstructionProvenance({ userMessages = [], referenceMessages = [], retiredDecisions = [], summaryText }) {
  const { activeGrants, revokedGrants } = applyCancellations(collectUserGrantsAndRevocations(userMessages), retiredDecisions);
  let resolvedUntrustedRefs;
  const getUntrustedRefs = () => {
    if (resolvedUntrustedRefs === undefined) {
      const rawRefs = typeof referenceMessages === 'function' ? referenceMessages() : referenceMessages;
      resolvedUntrustedRefs = collectUntrustedReferences(userMessages, rawRefs);
    }
    return resolvedUntrustedRefs;
  };

  const prose = stripFencedCodeBlocks(summaryProse(summaryText ?? ''));
  const trustedSeq = userMessages?.at?.(-1)?.seq ?? 0;
  const lost = [];

  const summarySentences = sourceEvidenceSentences(prose);
  for (let si = 0; si < summarySentences.length; si += 1) {
    for (const clause of splitProvenanceClauses(summarySentences[si])) {
      const cleanSentence = stripCitedSeqs(clause);
      if (!APPROVAL_CLAIM_RE.test(cleanSentence)) continue;
      if (isNegatedOrPendingApproval(cleanSentence)) continue;

      const claimCore = stripGrantBoilerplate(cleanSentence);
      const parts = claimCore ? splitCompoundClaimParts(cleanSentence) : [];
      const cited = candidateSeqCitations(clause);
      const grants = cited.length ? activeGrants.filter(g => cited.includes(g.seq)) : activeGrants;
      const { unbackedParts, scopeEscalationMatch, extraActionMatch } = evaluateClaimParts(parts, grants, revokedGrants, cleanSentence);
      if (parts.length && !unbackedParts.length) continue;

      const untrustedRefs = getUntrustedRefs();
      const refSeq = untrustedRefs[0]?.seq ?? trustedSeq;
      const untrusted = matchesUntrustedRef(untrustedRefs, claimCore, cleanSentence, unbackedParts);
      // A citation can restrict positive evidence, never erase a withdrawal.
      const revokedMatch = matchesRevokedGrant(revokedGrants, unbackedParts.length ? unbackedParts : [cleanSentence]);
      lost.push({
        seq: untrusted.matchedSeq ?? refSeq,
        line: clause,
        candidate: clause,
        coverage: 0,
        reason: 'provenance',
        untrustedSourceMatch: untrusted.matched,
        revokedMatch,
        scopeEscalationMatch,
        extraActionMatch,
      });
    }
  }
  return lost;
}

export function sanitizeProvenanceExcerpt(text, maxLen = 160) {
  const cleaned = redactCredentials(String(text ?? ''), {
    pemReplacement: '[redacted-private-key]',
    tokenReplacement: '[redacted]',
  })
    .replace(/[\r\n]+/g, ' ')
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

// The fallback gate and the ordinary audit must enforce identical hard failures.
export function isHardProvenanceFailure(item) {
  return item?.untrustedSourceMatch === true || item?.revokedMatch === true || item?.scopeEscalationMatch === true || item?.extraActionMatch === true;
}

/** Separate unsafe claims from ordinary missing-source diagnostics. */
export function summarizeProvenanceFailures(provenanceLost) {
  const items = Array.isArray(provenanceLost) ? provenanceLost : [];
  const hardProvenance = [], softProvenance = [];
  for (const item of items) {
    (isHardProvenanceFailure(item) ? hardProvenance : softProvenance).push(item);
  }
  const first = hardProvenance[0] ?? softProvenance[0];
  const provenanceKind = first?.untrustedSourceMatch ? 'untrusted-source'
    : first?.scopeEscalationMatch ? 'scope-escalation'
    : first?.revokedMatch ? 'revoked'
    : first?.extraActionMatch ? 'extra-action' : 'missing-source';
  const provenanceLine = sanitizeProvenanceExcerpt(first?.line ?? first?.candidate ?? '');
  return { hardProvenance, softProvenance, provenanceKind, provenanceLine };
}
