import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compileAndValidateCheckpoint } from '../lib/checkpoint-compile.js';
import {
  isBlankIgnoringInvisibleFormatChars,
  normalizeUnfencedHeadingBoundaryLines,
  stripEdgeInvisibleFormatChars,
  stripLeadingInvisibleFormatChars,
} from '../lib/core/text-structure.js';
import { detectForeignBiliSummaryOutput, isExternalFoldEvent } from '../lib/foreign-fold.js';
import { summaryText } from '../lib/meter.js';
import { reconstructDisputedLines } from '../lib/reconstruct.js';
import { sourceLayout } from '../lib/source-refs.js';
import { summarizeWithTarget } from '../lib/summary.js';
import {
  analyzeCheckpointSlots, detectCheckpointFormat, EN_V2_SECTION_TITLES,
  materializeUserMessageSection, renderVerbatimUserMessages, stripMaterializedUserSection,
  summaryProse, unwrapJsonSectionMap, validateSummaryStructure, validateUserMessageSection,
} from '../lib/validate.js';
import { readPrivateExports } from './m0-bench/private-exports.mjs';

const { validateWorkingNotes, createPageValidators, validateSavedPages, packReduceGroups, runReduceGroups } =
  await readPrivateExports('continuation-runner.js', [
    'validateWorkingNotes', 'createPageValidators', 'validateSavedPages', 'packReduceGroups', 'runReduceGroups',
  ]);
const { EN_SECTION_TITLES, findHeadings, scanRawNumberedHeadings, scanRawSlotTags } = await readPrivateExports('validate.js', [
  'EN_SECTION_TITLES', 'findHeadings', 'scanRawNumberedHeadings', 'scanRawSlotTags',
]);
const results = [];
async function test(name, run) {
  try {
    await run();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack });
    process.exitCode = 1;
  }
}

const zw = '\u200B';
const formats = '\u200B\u200C\u200D\u2060\uFEFF';
const prose = '👩‍💻 👨‍👩‍👧‍👦 می\u200Cروم a\u200Bb\u2060c\uFEFFd';
const fenced = ['````md', zw + '## Goal' + zw, '```', zw + '<weave_s2>', zw, '````'].join('\n');
const notes = ['## Goal', prose, '## State', 'Draft ready.', '## Next', 'Review.', '## Uncertain', 'Pending.'].join('\n');
const dirty = text => text.replace(/^## .+$/gm, line => zw + line + '\u2060');
const plan = { preserved: [], memoryLimit: 4096, compactionId: 'offline' };
const sections = EN_V2_SECTION_TITLES.map((title, i) => [
  `## ${i + 1}. ${title}`, [prose, fenced, 'Review.', '[filled by engine]'][i],
]);
const markdown = sections.map(pair => pair.join('\n')).join('\n\n');
const json = JSON.stringify(Object.fromEntries(sections));
const slots = [
  zw + '<weave_s1>', zw, zw + sections[0][0] + zw, zw, prose, zw + '</weave_s1>' + zw,
  zw, '<weave_s2>', fenced, '</weave_s2>\t' + zw, '<weave_s3>Review.</weave_s3>' + zw,
].join('\n');

function stream(text, outputFormat = 'v2', image = false) {
  return summarizeWithTarget({
    ctx: { llm: { async *stream() {
      yield { type: 'text-delta', index: 0, text };
      if (image) yield { type: 'block-end', index: 1, block: { type: 'image', data: 'fixture' } };
      yield { type: 'finish', kind: 'stop', usage: { outputTokens: 19 } };
    } } },
    agent: {}, input: { messages: [] }, target: { provider: 'fake', model: 'offline' },
    options: { language: 'en', outputFormat, maxTokens: 2048, timeoutMs: 5000 },
  });
}

await test('five format characters are ignored only at structural boundaries', () => {
  for (const ch of formats) {
    assert.equal(stripLeadingInvisibleFormatChars(ch + prose + ch), prose + ch);
    assert.equal(stripEdgeInvisibleFormatChars(ch + json + ch), json);
    assert.equal(isBlankIgnoringInvisibleFormatChars(' \t' + ch + '\r\n'), true);
    assert.equal(normalizeUnfencedHeadingBoundaryLines(ch + '## ' + prose + ch), '## ' + prose);
    assert.equal(normalizeUnfencedHeadingBoundaryLines(ch + '   ## Goal' + ch), '   ## Goal' + ch);
    for (const prefix of [' ', '  ', '   ', '    ', '\t', ch + '  ']) {
      const literal = prefix + ch + '## State' + ch;
      assert.equal(normalizeUnfencedHeadingBoundaryLines(literal), literal);
    }
    assert.equal(normalizeUnfencedHeadingBoundaryLines('  ## State' + ch), '  ## State' + ch);
  }
  assert.equal(isBlankIgnoringInvisibleFormatChars(zw + '\u200E'), false);
  assert.equal(normalizeUnfencedHeadingBoundaryLines(zw + prose + zw), zw + prose + zw);
  const blocks = [{ type: 'text', text: zw + prose + zw }];
  assert.deepEqual(summaryText(blocks), blocks);
});

await test('fence lengths, matching markers, closing whitespace and line endings survive', async () => {
  const code = fenced + '\r\n  ~~~js\r' + zw + '## Next\r~~~suffix\n' + zw + '## State\n   ~~~~\t';
  const input = zw + '## Goal' + zw + '\r' + code + '\r\n' + zw + '## Next' + zw + '\n';
  assert.equal(normalizeUnfencedHeadingBoundaryLines(input), '## Goal\r' + code + '\r\n## Next\n');
  assert.equal(normalizeUnfencedHeadingBoundaryLines('```bad`info\n' + zw + '## Goal'), '```bad`info\n## Goal');
  const unclosed = '~~~\n' + zw + '## Goal' + zw;
  assert.equal(normalizeUnfencedHeadingBoundaryLines(unclosed), unclosed);
  assert.equal((await stream(unclosed)).rawText, unclosed);
});

await test('slot boundaries, redundant titles, blank lines and adjacent slots', () => {
  for (const prefix of ['', '   ', zw, zw + '   ', formats + '  ']) {
    assert.equal(analyzeCheckpointSlots(prefix + slots.slice(1)).text, markdown);
  }
  for (const prefix of ['  ' + zw, '   ' + zw, zw + ' ' + zw]) {
    const example = prefix + '<weave_s1>A</weave_s1>';
    assert.equal(analyzeCheckpointSlots(example).kind, 'none');
    assert.deepEqual(scanRawSlotTags(example), []);
  }
  const adjacent = slots.replace('</weave_s1>' + zw + '\n' + zw + '\n', '</weave_s1>' + zw + ' \t' + zw);
  assert.equal(analyzeCheckpointSlots(adjacent).text, markdown);
  const stray = zw + '</weave_s1>' + zw;
  assert.equal(analyzeCheckpointSlots(stray).reason, 'malformed_slots');
  assert.deepEqual(scanRawSlotTags(stray), ['slot </weave_s1>']);
  assert.equal(analyzeCheckpointSlots(slots.replace(prose, zw).replace(fenced, zw).replace('Review.', zw)).reason, 'empty_slots');
});

await test('strict slot fallback preserves inline mentions and rejects visible inter-slot prose', () => {
  const mention = prose + ' example <weave_s3> tag';
  const fallback = zw + '   ' + slots.slice(1).replace(prose, mention);
  assert.equal(analyzeCheckpointSlots(fallback).text, markdown.replace(prose, mention));
  assert.equal(analyzeCheckpointSlots('  ' + slots.replace(prose, mention)).reason, 'malformed_slots');
  assert.equal(analyzeCheckpointSlots(fallback.replace('\n' + zw + '\n<weave_s2>', '\nextra\n<weave_s2>')).reason, 'malformed_slots');
});

for (const [format, titles, anchor] of [['v1', EN_SECTION_TITLES, 6], ['v2', EN_V2_SECTION_TITLES, 4]]) {
  await test(format + ' headings use original offsets and preserve verbatim blocks and source hashes', () => {
    const lines = titles.map((title, i) => formats + '## ' + (i + 1) + '. ' + title + zw);
    const raw = lines.map(line => line + '\r\n' + prose).join('\r\n\r\n');
    assert.equal(detectCheckpointFormat(raw), format);
    assert.equal(validateSummaryStructure(raw).userSectionBody, prose);
    const headings = findHeadings(raw, titles);
    assert.deepEqual(headings, lines.map((line, i) => ({
      index: i + 1, title: titles[i], at: raw.indexOf(line), bodyAt: raw.indexOf(line) + line.length,
    })));
    const text = zw + '## 1. ' + titles[0] + '\r\n' + prose + '\n' + fenced + '\n' + formats;
    const user = { seq: 7, text, blocks: [{ type: 'text', text }] };
    const origin = createHash('sha256').update(JSON.stringify([text])).digest('hex');
    const before = raw.slice(0, headings[anchor - 1].at);
    const after = raw.slice(headings[anchor]?.at ?? raw.length);
    const rendered = renderVerbatimUserMessages([user]);
    const filled = materializeUserMessageSection(raw, [user]);
    assert.ok(rendered.includes('\n' + text + '\n'));
    assert.equal(filled, before + lines[anchor - 1] + '\n\n' + rendered + (after && '\n\n' + after));
    assert.equal(summaryProse(filled), before + after);
    assert.equal(stripMaterializedUserSection(filled), before + `## ${anchor}. ${titles[anchor - 1]}\n\n[filled by engine]` + (after && '\n\n' + after));
    const clean = normalizeUnfencedHeadingBoundaryLines(filled);
    assert.equal(validateSummaryStructure(clean).userSectionBody, rendered);
    assert.equal(validateUserMessageSection(rendered, [user]).ok, true);
    assert.equal(sourceLayout(user, user).originSha256, origin);
    assert.equal(user.text, text);
  });
}

await test('direct Markdown, slots and continuation streams return matching clean text and blocks', async () => {
  for (const [input, format, expected] of [[dirty(markdown), 'v2', markdown], [slots, 'v2', markdown], [dirty(notes), 'continuation', notes]]) {
    const result = await stream(input, format);
    assert.equal(result.rawText, expected);
    assert.deepEqual(result.summary, [{ type: 'text', text: expected }]);
  }
  assert.deepEqual(validateSummaryStructure(zw + '## 1. Unknown' + zw).detectedHeadings, ['1. Unknown']);
});

await test('continuation validation and reconstruction return clean headings, preserving source text', () => {
  assert.equal(detectCheckpointFormat(dirty(notes)), 'continuation');
  assert.deepEqual(validateWorkingNotes(plan, dirty(notes)), { ok: true, text: notes });
  const withCode = notes.replace(prose, prose + '\n' + fenced);
  assert.deepEqual(validateWorkingNotes(plan, dirty(notes).replace(prose, prose + '\n' + fenced)), { ok: true, text: withCode });
  const source = 'Keep ' + prose + '.';
  const rebuilt = reconstructDisputedLines({
    text: dirty(notes), format: 'continuation', userMessages: [{ seq: 1, text: source }],
    audit: { lost: [{ seq: 1, line: source, candidate: 'Draft ready.', reason: 'conflict' }] },
  });
  assert.ok(rebuilt?.text.startsWith('## Goal\n'));
  assert.ok(rebuilt.text.includes('> ' + source));
  assert.equal(rebuilt.receipts[0].sourceMessageSha256, createHash('sha256').update(source).digest('hex'));
});

await test('JSON map, fenced JSON and single-entry envelopes preserve values', () => {
  const wrapped = zw + json + zw;
  for (const input of [wrapped, wrapped + '\n', zw + '```json\n' + wrapped + '\n```' + zw + '\n', JSON.stringify({ summary: zw + markdown + zw })]) {
    assert.equal(unwrapJsonSectionMap(input), markdown);
  }
  const nested = JSON.stringify({ notes: dirty(notes) });
  assert.equal(normalizeUnfencedHeadingBoundaryLines(unwrapJsonSectionMap(nested)), notes);
  const bad = JSON.stringify(Object.fromEntries(sections.map(([key, body], i) => [key, i ? body : body + '\n' + zw + '## Extra'])));
  assert.equal(unwrapJsonSectionMap(bad), bad);
});

await test('foreign summaries and external folds cannot hide behind format characters', () => {
  for (const prefix of [zw, zw + '  \uFEFF', ' \t' + formats, '```xml\n' + zw]) {
    const input = prefix + '<bili-snapshot>';
    assert.equal(detectForeignBiliSummaryOutput(input), 'bili_snapshot');
    assert.equal(validateSummaryStructure(input).code, 'SUMMARY_FOREIGN_BILI_FORMAT');
  }
  const content = [{ type: 'text', text: zw + '<bili-snapshot v1 />' }];
  assert.equal(isExternalFoldEvent({ type: 'assistant/message', data: { message: { content } } }).reason, 'bili_snapshot_checkpoint');
  assert.equal(isExternalFoldEvent({ type: 'user/message', data: { source: { kind: 'user' }, content } }), null);
});

await test('four spaces still denote indented content, including on line one', async () => {
  const indent = '    ';
  assert.equal(analyzeCheckpointSlots(indent + slots).reason, 'malformed_slots');
  assert.deepEqual(scanRawSlotTags(indent + zw + '<weave_s1>'), []);
  assert.equal(validateSummaryStructure(indent + dirty(markdown)).code, 'SUMMARY_STRUCTURE_INVALID');
  assert.equal(normalizeUnfencedHeadingBoundaryLines(indent + zw + '## Goal'), indent + zw + '## Goal');
  assert.equal(detectCheckpointFormat(indent + dirty(notes)), 'unknown');
  assert.equal(validateWorkingNotes(plan, indent + dirty(notes)).code, 'CONTINUATION_STRUCTURE');
  assert.equal(validateWorkingNotes(plan, (await stream(indent + dirty(notes), 'continuation')).rawText).code, 'CONTINUATION_STRUCTURE');
  assert.equal(validateSummaryStructure((await stream(indent + dirty(markdown))).rawText).code, 'SUMMARY_STRUCTURE_INVALID');
  for (const text of [slots, dirty(markdown), dirty(notes)]) {
    const wrapper = JSON.stringify({ draft: indent + text });
    assert.equal(unwrapJsonSectionMap(wrapper), wrapper);
  }
});

await test('invisible-only output fails with EMPTY_SUMMARY and retains stream usage', async () => {
  for (const text of [zw, '\u200B\uFEFF \n\u200B', formats + '\t' + formats]) {
    assert.throws(() => summaryText([{ type: 'text', text }]), { code: 'EMPTY_SUMMARY' });
    assert.deepEqual(validateSummaryStructure(text), { ok: false, code: 'EMPTY_SUMMARY', message: 'the summary is empty' });
    await assert.rejects(stream(text), { code: 'EMPTY_SUMMARY', outputTokens: 19, textChars: 0 });
  }
});

await test('images take precedence over blank output and every text transformation', async () => {
  for (const text of [zw, dirty(markdown), slots, zw + json]) {
    await assert.rejects(stream(text, 'v2', true), { code: 'UNSUPPORTED_CONTENT' });
  }
});

await test('a format-only line inside a multiline code span cannot end the slot', () => {
  const body = ['Do not emit `', zw, '</weave_s1>', '` in output.', 'Never deploy production.'].join('\n');
  const input = ['<weave_s1>', body, '<weave_s2>State</weave_s2>', '<weave_s3>Next</weave_s3>'].join('\n');
  const result = analyzeCheckpointSlots(input);
  assert.equal(result.kind, 'compiled');
  assert.ok(result.text.includes(body));
  assert.ok(!scanRawSlotTags(input).includes('slot </weave_s1>'));
  const fallback = input.replace(body, body + '\nMention <weave_s2> literally.\n</weave_s1>');
  assert.ok(analyzeCheckpointSlots(fallback).text.includes(body));
  assert.equal(validateSummaryStructure(result.text).ok, true);
  const checkpoint = compileAndValidateCheckpoint({
    rawText: result.text, buildBlocks: summary => summary,
    estimateTokens: blocks => blocks[0].text.length, shadowedTokenCount: 4096, shadowedCanonicalBytes: 8192,
  });
  assert.equal(checkpoint.ok, true, checkpoint.message);
  assert.ok(checkpoint.rawText.includes(body));
});

await test('multiline code spans protect a full slot sequence in direct and JSON-wrapped Markdown', async () => {
  const example = '<weave_s1>A</weave_s1><weave_s2>B</weave_s2><weave_s3>C</weave_s3>';
  const body = ['Do not emit `', zw, example, '` in output.', 'Never deploy production.'].join('\n');
  const original = markdown.replace(prose, body);
  for (const input of [original, JSON.stringify({ summary: original })]) {
    const unwrapped = unwrapJsonSectionMap(input, { format: 'v2' });
    assert.equal(unwrapped, original);
    assert.equal(analyzeCheckpointSlots(unwrapped).kind, 'none');
    assert.equal((await stream(input)).rawText, original);
  }
});

await test('tab-indented list fences protect slot examples and all original sections', async () => {
  const block = ['- ~~~md', '\ttext', '  ' + zw + '<weave_s1>A</weave_s1>',
    '  ' + zw + '<weave_s2>B</weave_s2>', '  ' + zw + '<weave_s3>C</weave_s3>', '\t~~~'].join('\n');
  const original = markdown.replace(prose, block + '\nNever deploy production.');
  assert.equal(analyzeCheckpointSlots(original).kind, 'none');
  assert.equal(validateSummaryStructure(original).ok, true);
  assert.equal((await stream(original)).rawText, original);
});

await test('mixed-tab delimiters and list paragraphs cannot promote indented slot examples', async () => {
  const example = ['<weave_s1>A</weave_s1>', '<weave_s2>B</weave_s2>', '<weave_s3>C</weave_s3>']
    .map(line => '  ' + zw + line).join('\n');
  for (const start of ['- ~~~md\n  text\n  \t~~~\n  ~~~', '- paragraph\n\t~~~md']) {
    const block = start + '\n' + example + '\n  ~~~';
    const original = markdown.replace(prose, block + '\nNever deploy production.');
    const result = analyzeCheckpointSlots(original);
    assert.equal(result.kind, 'none');
    assert.equal(result.text, original);
    assert.deepEqual(scanRawSlotTags(original), []);
    assert.equal((await stream(original)).rawText, original);
  }
  const block = '- ~~~md\n\ttext\n  ' + zw + '## State' + zw + '\n\t~~~';
  assert.equal(normalizeUnfencedHeadingBoundaryLines(block), block);
});

await test('indented duplicate slot openers inside an active slot fail closed', () => {
  for (const prefix of ['    ', '    ' + zw, '  ' + zw + '  ', '\t']) {
    const input = ['<weave_s1>', 'Example:', '', prefix + '<weave_s1>literal</weave_s1>', '',
      'Never deploy production.', '<weave_s2>State</weave_s2>', '<weave_s3>Next</weave_s3>'].join('\n');
    const result = analyzeCheckpointSlots(input);
    assert.equal(result.kind, 'malformed');
    assert.equal(result.reason, 'malformed_slots');
    assert.equal(result.text, input);
  }
});

await test('invisible close suffixes on indented examples cannot discard following prose', () => {
  for (const prefix of ['    ', '    ' + zw, '  ' + zw + '  ', '\t']) {
    const input = ['<weave_s1>', 'Example:', '', prefix + '<weave_s2>literal</weave_s2>' + zw, '',
      'Never deploy production.', '<weave_s3>Next</weave_s3>'].join('\n');
    const result = analyzeCheckpointSlots(input);
    assert.ok(result.text.includes('Never deploy production.'));
  }
  const clean = '<weave_s1>Example:</weave_s1>\n<weave_s2>State</weave_s2>\n<weave_s3>Next</weave_s3>';
  const result = analyzeCheckpointSlots(clean.replace('</weave_s2>', '</weave_s2>' + zw) + zw);
  assert.equal(result.kind, 'compiled');
  assert.equal(result.text, analyzeCheckpointSlots(clean).text);
});

await test('multiline backtick spans preserve literal continuation headings in Goal', async () => {
  const literal = 'Do not emit `\n' + zw + '## State' + zw + '\n` in output.';
  const original = notes.replace(prose, literal);
  assert.deepEqual(validateWorkingNotes(plan, original), { ok: true, text: original });
  assert.equal(detectCheckpointFormat(original), 'continuation');
  assert.equal((await stream(original, 'continuation')).rawText, original);
});

await test('multiline backtick spans preserve literal numbered headings in Section 1', async () => {
  const literal = 'Do not emit `\n' + zw + sections[1][0] + zw + '\n` in output.';
  const original = markdown.replace(prose, literal);
  assert.equal(validateSummaryStructure(original).ok, true);
  assert.equal(detectCheckpointFormat(original), 'v2');
  assert.deepEqual(scanRawNumberedHeadings(original), scanRawNumberedHeadings(markdown));
  assert.equal((await stream(original)).rawText, original);
});

await test('only exact backtick runs within a paragraph protect heading boundaries', () => {
  const heading = zw + '## State' + zw;
  for (const sep of ['\r\n', '\r', '\n']) {
    const span = ['Example ``', zw, '`', heading, '`` done.'].join(sep);
    assert.equal(normalizeUnfencedHeadingBoundaryLines(span + sep + heading), span + sep + '## State');
    for (const end of ['`', '  ' + sep + '``', '~~~' + sep + '``']) {
      const input = ['Example ``', heading, end].join(sep);
      assert.equal(normalizeUnfencedHeadingBoundaryLines(input), input.replace(heading, '## State'));
    }
  }
});

const literal = 'Do not emit `\n' + zw + '## State\n` in output.';
const map = { Goal: literal, State: 'OK', Next: 'Read', Uncertain: 'Pending' };
const mappedNotes = ['## Goal\n' + literal, '## State\nOK', '## Next\nRead', '## Uncertain\nPending'].join('\n\n');
for (const [name, envelope, expected] of [
  ['single notes wrapper', { notes: mappedNotes }, mappedNotes],
  ['continuation map', map, mappedNotes],
  ['v2 map', { ...Object.fromEntries(sections), [sections[0][0]]: literal }, markdown.replace(prose, literal)],
]) {
  await test(name + ' preserves a literal heading inside a multiline backtick span', async () => {
    const format = expected === mappedNotes ? 'continuation' : 'v2';
    const input = JSON.stringify(envelope);
    const unwrapped = unwrapJsonSectionMap(input, { format });
    assert.equal(unwrapped, expected);
    assert.equal((await stream(input, format)).rawText, expected);
    if (format === 'continuation') assert.deepEqual(validateWorkingNotes(plan, unwrapped), { ok: true, text: expected });
    else assert.equal(validateSummaryStructure(unwrapped, { format }).ok, true);
  });
}

await test('JSON opening fences accept whitespace and invisible suffixes', () => {
  for (const suffix of ['json\uFEFF', 'json\u00A0', 'json\u3000', 'json\u200B', '\uFEFF']) {
    assert.equal(unwrapJsonSectionMap('```' + suffix + '\n' + json + '\n```'), markdown);
  }
});

await test('a format character on a fence delimiter cannot create a closing fence', async () => {
  for (const marker of ['~~~', '```']) {
    const unclosed = marker + 'md\n' + marker + zw + '\n' + zw;
    assert.equal(stripEdgeInvisibleFormatChars(unclosed), unclosed);
    assert.equal((await stream(unclosed)).rawText, unclosed);
    for (const ending of [zw, zw + '\n' + zw, '\uFEFF']) {
      const wrapped = JSON.stringify({ draft: markdown + '\n' + marker + 'md\n' + marker + ending });
      assert.equal(unwrapJsonSectionMap(wrapped), wrapped);
    }
    const nested = '- ' + marker + 'md\n  ' + marker + zw + '\n' + zw;
    assert.equal(stripEdgeInvisibleFormatChars(nested), nested);
  }
  assert.equal(unwrapJsonSectionMap(zw + '```json\n' + json + '\n```' + zw), markdown);
});

await test('indented list and blockquote examples retain literal heading boundaries', () => {
  for (const [open, indent] of [['- ', '  '], ['* ', '  '], ['+ ', '  '], ['1. ', '   '], ['10) ', '    '],
    ['> ', '> '], ['> - ', '>   '], ['- > ', '  > '], ['> > ', '> > ']]) {
    for (const sep of ['\n', '\r', '\r\n']) {
      const block = [open + '~~~md', indent + zw + '## State' + zw, indent + '~~~'].join(sep);
      assert.equal(normalizeUnfencedHeadingBoundaryLines(block), block);
      const withCode = notes.replace(prose, block);
      assert.deepEqual(validateWorkingNotes(plan, withCode), { ok: true, text: withCode.replace(/\r\n/g, '\n') });
    }
  }
});

await test('terminal Malayalam ZWJ survives the stream and continuation validation', async () => {
  const ending = '\u0D28\u0D4D\u200D';
  for (const [format, body] of [['v2', markdown], ['continuation', notes]]) {
    const result = await stream(dirty(body) + ending, format);
    assert.equal(result.rawText, body + ending);
    assert.equal(Buffer.from(result.summary[0].text).subarray(-9).toString('hex'), 'e0b4a8e0b58de2808d');
    assert.equal((await stream(JSON.stringify({ draft: dirty(body) + ending }), format)).rawText, body + ending);
  }
  assert.equal(validateWorkingNotes(plan, dirty(notes) + ending).text, notes + ending);
});

await test('bounded Unicode indentation is accepted only for primary slot openers', async () => {
  const clean = '<weave_s1>A</weave_s1>\n<weave_s2>B</weave_s2>\n<weave_s3>C</weave_s3>';
  const expected = analyzeCheckpointSlots(clean).text;
  for (const ws of ['\u00A0', '\u3000']) {
    for (const prefix of [ws, ws.repeat(3)]) {
      const input = clean.replace(/^</gm, prefix + '<');
      const wrapper = JSON.stringify({ summary: input });
      assert.equal(analyzeCheckpointSlots(input).text, expected);
      assert.equal(unwrapJsonSectionMap(wrapper, { format: 'v2' }), expected);
      assert.equal((await stream(input)).rawText, expected);
      assert.equal((await stream(wrapper)).rawText, expected);
    }
    assert.equal(analyzeCheckpointSlots(ws + clean.replace('A', 'A (<weave_s2>)')).reason, 'malformed_slots');
    assert.equal(analyzeCheckpointSlots(ws + '</weave_s1>').kind, 'none');
    assert.equal(analyzeCheckpointSlots(zw + ws + clean).reason, 'malformed_slots');
  }
  for (const prefix of ['    ', '\t', '\u00A0'.repeat(4), '\u3000'.repeat(4)]) {
    assert.equal(analyzeCheckpointSlots(prefix + clean).reason, 'malformed_slots');
    const wrapper = JSON.stringify({ summary: prefix + clean });
    assert.equal(unwrapJsonSectionMap(wrapper, { format: 'v2' }), wrapper);
  }
});

await test('continuation edges accept bounded Unicode spaces and reject code indentation', () => {
  for (const ws of ['\u00A0', '\u3000']) {
    for (const prefix of [ws, ws.repeat(3), ws + '\n' + ws]) {
      const input = prefix + notes;
      assert.deepEqual(validateWorkingNotes(plan, input), { ok: true, text: notes });
      const wrapped = JSON.stringify({ notes: input });
      assert.equal(unwrapJsonSectionMap(wrapped, { format: 'continuation' }), notes);
    }
  }
  for (const prefix of ['    ', '\t', '\u00A0'.repeat(4), '\u3000'.repeat(4)]) {
    assert.equal(validateWorkingNotes(plan, prefix + notes).code, 'CONTINUATION_STRUCTURE');
    const wrapped = JSON.stringify({ notes: prefix + notes });
    assert.equal(unwrapJsonSectionMap(wrapped, { format: 'continuation' }), wrapped);
  }
});

await test('non-ASCII whitespace cannot hide mismatched or leak matched slot closes', () => {
  const input = '<weave_s1>A</weave_s1>\n<weave_s2>B</weave_s2>\n<weave_s3>C</weave_s3>';
  for (const ws of ['\u00A0', '\u3000']) {
    assert.equal(analyzeCheckpointSlots(input.replace('</weave_s1>', '</weave_s2>' + ws)).reason, 'malformed_slots');
    assert.equal(analyzeCheckpointSlots(input.replace('</weave_s1>', '</weave_s1>' + ws)).text, analyzeCheckpointSlots(input).text);
    assert.equal(analyzeCheckpointSlots(input.replace('A</weave_s1>', 'A <weave_s3> mention</weave_s1>' + ws)).reason, 'malformed_slots');
  }
});

await test('foreign continuation preambles fail before structurally valid headings', () => {
  for (const prefix of ['<bili-snapshot>', zw + '<bili-snapshot v1 />', zw + '[Compressed conversation section]']) {
    assert.equal(validateWorkingNotes(plan, prefix + '\n' + dirty(notes)).code, 'CONTINUATION_STRUCTURE');
  }
  assert.equal(validateWorkingNotes(plan, notes + '\n<bili-snapshot>').ok, true);
});

await test('only heading suffixes containing format characters lose trailing horizontal whitespace', () => {
  const title = sections[1][0];
  const draft = markdown.replace(title, title + zw + '  ');
  assert.equal(normalizeUnfencedHeadingBoundaryLines(draft), markdown);
  assert.equal(validateSummaryStructure(draft).ok, true);
  assert.equal(validateWorkingNotes(plan, notes.replace('## Next', '## Next' + zw + '\t')).text, notes);
  assert.equal(validateWorkingNotes(plan, notes.replace('## Next', '## Next  ')).code, 'CONTINUATION_STRUCTURE');
  assert.equal(normalizeUnfencedHeadingBoundaryLines(zw + '## Next  '), '## Next  ');
});

await test('reread normalizes accepted and buffered map notes, byte counts and partial reduce memory', () => {
  const hash = value => createHash('sha256').update(value).digest('hex');
  const raw = dirty(notes);
  const receipt = { page: 2, sourceSha256: hash('c'), sourceBytes: 1, memoryBytes: Buffer.byteLength(raw) };
  const state = {
    mode: 'map-reduce', next: 1, segments: ['a', 'b', 'c'], reduced: false,
    calls: [{}, { phase: 'map', page: 2, completed: true }], pageNotes: [raw],
    receipts: [{ memoryBytes: Buffer.byteLength(raw) }], completedMapPages: { 2: { rawText: raw, receipt } },
  };
  const saved = {
    state, isMapReduceState: true, hash, pageLimit: 120, segmentText: x => x,
    invalid: () => new Error('invalid progress'), receiptCallValid: () => true,
    ...createPageValidators({ ...plan, shadowedCanonicalBytes: 8192 }),
  };
  validateSavedPages(saved);
  assert.deepEqual(state.pageNotes, [notes]);
  assert.equal(state.receipts[0].memoryBytes, Buffer.byteLength(notes));
  assert.equal(state.completedMapPages[2].rawText, notes);
  assert.equal(state.completedMapPages[2].receipt.memoryBytes, Buffer.byteLength(notes));
  delete state.completedMapPages;
  Object.assign(state, { next: 3, pageNotes: [notes, raw, raw], reduceNext: 1, reduceMemory: raw });
  state.receipts = state.pageNotes.map(note => ({ memoryBytes: Buffer.byteLength(note) }));
  const groups = packReduceGroups(state.pageNotes, saved.pageLimit);
  state.reduceGroupHashes = [hash(groups[0])];
  const resumed = validateSavedPages(saved);
  assert.equal(state.reduceMemory, notes);
  assert.deepEqual(state.pageNotes, [notes, notes, notes]);
  assert.deepEqual(resumed, packReduceGroups(state.pageNotes, saved.pageLimit));
  state.reduceGroupHashes = ['0'.repeat(64)];
  assert.throws(() => validateSavedPages(saved), /invalid progress/);
});

await test('partial reduce keeps paid byte cuts across a second interruption and sends clean headings', () => {
  const hash = value => createHash('sha256').update(value).digest('hex');
  const raw = dirty(notes).replace(prose, fenced);
  const pageNotes = [raw, raw, raw];
  const pageLimit = 87;
  const original = packReduceGroups(pageNotes, pageLimit);
  const state = {
    mode: 'map-reduce', next: 3, segments: ['a', 'b', 'c'], reduced: false, pageNotes,
    receipts: pageNotes.map(note => ({ memoryBytes: Buffer.byteLength(note) })),
    reduceNext: 1, reduceGroupHashes: [hash(original[0])], reduceMemory: dirty(notes),
  };
  let snapshot;
  const saved = {
    state, pageLimit, isMapReduceState: true, hash, invalid: () => new Error('invalid progress'),
    save: value => { snapshot = structuredClone(value); },
    ...createPageValidators({ ...plan, shadowedCanonicalBytes: 8192 }),
  };
  const resumed = validateSavedPages(saved);
  assert.deepEqual(resumed, original);
  assert.deepEqual(state.pageNotes, pageNotes.map(normalizeUnfencedHeadingBoundaryLines));
  assert.equal(saved.reduceInputs.length, original.length);
  assert.equal(saved.reduceInputs.join(''), normalizeUnfencedHeadingBoundaryLines(original.join('')));
  assert.equal(saved.reduceInputs.slice(1).join(''), normalizeUnfencedHeadingBoundaryLines(original.join('')).slice(saved.reduceInputs[0].length));
  assert.ok(saved.reduceInputs.every((input, i) => Buffer.byteLength(input) <= Buffer.byteLength(original[i])));
  state.reduceNext++;
  state.reduceGroupHashes.push(hash(original[1]));
  saved.save();
  assert.equal(snapshot.reduceMemory, notes);
  const retry = { ...saved, state: snapshot };
  assert.deepEqual(validateSavedPages(retry), original);
  assert.deepEqual(retry.reduceInputs, saved.reduceInputs);
});

await test('three-page reduction resumes the 47-byte tail when cleanup leaves only the paid 1024 bytes', async () => {
  const hash = value => createHash('sha256').update(value).digest('hex');
  const tail = '\nNever deploy production without authorization.';
  const pageNotes = [notes, notes, notes.replace('\nPending.', tail)];
  const pageLimit = 1024;
  const padding = pageLimit - Buffer.byteLength(packReduceGroups(pageNotes, pageLimit)[0]);
  pageNotes[0] += 'x'.repeat(padding);
  pageNotes[2] += tail;
  const groups = packReduceGroups(pageNotes, pageLimit);
  assert.deepEqual(groups.map(g => Buffer.byteLength(g)), [1024, 47]);
  const state = {
    mode: 'map-reduce', next: 3, segments: ['a', 'b', 'c'], reduced: false, pageNotes, calls: [],
    receipts: pageNotes.map(note => ({ memoryBytes: Buffer.byteLength(note) })),
    reduceNext: 1, reduceGroupHashes: [hash(groups[0])], reduceMemory: notes,
  };
  const requests = [];
  let snapshot;
  const saved = {
    state, pageLimit, isMapReduceState: true, hash, invalid: () => new Error('invalid progress'),
    save: value => { snapshot = structuredClone(value); },
    ...createPageValidators({ ...plan, shadowedCanonicalBytes: 8192 }),
  };
  const verifiedReduceGroups = validateSavedPages(saved);
  assert.deepEqual(packReduceGroups(state.pageNotes, pageLimit), [groups[0]]);
  assert.deepEqual(verifiedReduceGroups, groups);
  await runReduceGroups({
    ...saved, verifiedReduceGroups, agent: {}, instruction: 'Continue.', decorateFailure: error => error,
    callBudget: { assertAvailable() {} }, chain: { targets: [{ provider: 'fake', model: 'offline' }] },
    policy: { maxTokens: 2048, summaryTimeoutMs: 5000, summaryRetryCount: 0, language: 'en' },
    requestFor(page, memory) {
      requests.push({ page, memory });
      return { messages: [{ role: 'user', content: [{ type: 'text', text: page }] }] };
    },
    ctx: { llm: { async *stream() {
      yield { type: 'text-delta', text: notes };
      yield { type: 'finish', kind: 'stop' };
    } } },
  });
  assert.deepEqual(requests, [{ page: tail, memory: notes }]);
  assert.equal(state.calls.length, 1);
  assert.equal(snapshot.reduced, true);
  assert.equal(snapshot.reduceNext, 1);
  assert.deepEqual(validateSavedPages({ ...saved, state: snapshot }), [groups[0]]);
});

await test('completed reduce memory must agree before any saved text is normalized', () => {
  const hash = value => createHash('sha256').update(value).digest('hex');
  const raw = dirty(notes);
  const state = {
    mode: 'map-reduce', next: 1, segments: ['a'], pageNotes: [notes], reduced: true,
    reduceNext: 1, reduceGroupHashes: packReduceGroups([notes], 1024).map(hash),
    memory: raw, last: { rawText: raw, summary: [{ type: 'text', text: raw }] }, reduceMemory: notes,
  };
  const saved = {
    state, pageLimit: 1024, isMapReduceState: true, hash,
    invalid: () => Object.assign(new Error('invalid progress'), { code: 'CONTINUATION_PROGRESS_INVALID' }),
    ...createPageValidators({ ...plan, shadowedCanonicalBytes: 8192 }),
  };
  const before = structuredClone(state);
  assert.throws(() => validateSavedPages(saved), { code: 'CONTINUATION_PROGRESS_INVALID' });
  assert.deepEqual(state, before);
  state.reduceMemory = raw;
  validateSavedPages(saved);
  assert.equal(state.memory, notes);
  assert.equal(state.reduceMemory, notes);
  assert.equal(state.last.rawText, notes);
  assert.deepEqual(state.last.summary, [{ type: 'text', text: notes }]);
});

await test('reconstruction never rewrites a disputed sentence inside a dirty numbered heading', () => {
  const title = sections[1][0] + ' (Deploy now.)';
  const text = markdown.replace(sections[1][0], zw + title);
  const args = {
    format: 'v2', userMessages: [{ seq: 1, text: 'Wait for approval.' }],
    audit: { lost: [{ seq: 1, line: 'Wait for approval.', candidate: 'Deploy now.', reason: 'conflict' }] },
  };
  assert.equal(reconstructDisputedLines({ ...args, text }), null);
  const repaired = reconstructDisputedLines({ ...args, text: text.replace('Review.', 'Deploy now.') });
  assert.ok(repaired.text.includes('\n' + title + '\n'));
  assert.ok(repaired.text.includes('> Wait for approval.'));
});

console.log(JSON.stringify({ results }, null, 2));
