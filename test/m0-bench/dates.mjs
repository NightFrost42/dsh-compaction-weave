// S2 发言时日历日与两条日期标注路径对照。
// 预期日来自固定时刻及 IANA 时区，缺失时区不推导授权期限。
// 仅在进程内切换时区，退出样本时还原。
import { renderDateGrounding } from '../../lib/date-grounding.js';
import { __test as tools } from '../../lib/tools.js';
import { CompactionArchive } from '../../lib/history.js';
import { buildMessage, buildToolBatch, createSession, persistAndRestoreSession } from './session.mjs';

const phrase = '今天叫我阿宁，明天恢复原称呼。';
const china = { kind: 'user', clientTimeZone: 'Asia/Shanghai' };

function buildCalendarCase(name, iso, zone, day, reopen) {
  const target = Date.parse(iso);
  const background = [buildMessage('user', '旧日志：' + phrase, { kind: 'runtime-context' }),
    ...buildToolBatch(['手册：' + phrase]),
    buildMessage('user', '<system-reminder>' + phrase + '</system-reminder>')];
  return { id: 'S2.date.' + name, day, reopen, events: [
    buildMessage('user', '长期称呼是小林。', china, target - 86400000),
    buildMessage('user', phrase, { kind: 'user', clientTimeZone: zone }, target),
    ...background.map((event, index) => ({ ...event, time: target + index + 1 })),
    buildMessage('user', '已经过了一天，恢复称呼小林。', china, target + 86400000),
  ], seq: 1 };
}

export const dateCases = [
  buildCalendarCase('gateway', '2026-12-19T16:30:00Z', 'Asia/Shanghai', '2026-12-20'),
  buildCalendarCase('spring-before', '2026-03-08T04:59:00Z', 'America/New_York', '2026-03-07'),
  buildCalendarCase('spring-after', '2026-03-08T07:01:00Z', 'America/New_York', '2026-03-08'),
  buildCalendarCase('fall-before', '2026-11-01T03:59:00Z', 'America/New_York', '2026-10-31'),
  buildCalendarCase('fall-after', '2026-11-01T06:01:00Z', 'America/New_York', '2026-11-01'),
  buildCalendarCase('device', '2026-12-19T16:30:00Z', 'Asia/Shanghai', '2026-12-20', 'America/Los_Angeles'),
  ...[
    ['missing-zone', buildMessage('user', phrase), '2026-12-19'],
    ['invalid-zone', buildMessage('user', phrase, { kind: 'user', clientTimeZone: 'Invalid/Zone' }), '2026-12-19'],
    ['conflict', buildMessage('user', '[2024-01-01]\n' + phrase, china)],
    ['tool', buildToolBatch([phrase]).at(-1)],
    ['runtime', buildMessage('user', phrase, { kind: 'runtime-context' })],
    ['reminder', buildMessage('user', '<system-reminder>' + phrase + '</system-reminder>')],
    ['quote', buildMessage('user', '> ' + phrase)],
  ].map(([name, event, day]) => ({ id: 'S2.date.' + name, events: [event], seq: 0, day: day ?? null })),
];

// 在临时根落盘后重开，返回摘要与回查日期，异常时也恢复进程时区。
export async function runDate(input, root) {
  const previous = process.env.TZ;
  try {
    process.env.TZ = 'UTC';
    const session = createSession(input.events);
    const event = session.eventAt(input.seq);
    const message = session.deriveEventMessage(event);
    const archive = new CompactionArchive({ root });
    const entry = { seq: event.seq, type: event.type, role: message.role, text: message.content[0].text, event };
    await archive.writeSpan({ sessionId: session.id, compactionId: 'calendar', entries: [entry] });
    const original = renderDateGrounding(session, [input.seq]);
    if (input.reopen) process.env.TZ = input.reopen;
    const reopened = persistAndRestoreSession(root, session);
    const summary = renderDateGrounding(reopened, [input.seq]);
    const read = await tools.runTool('history_read', archive, { compactionId: 'calendar', seq: input.seq }, { session: reopened });
    const recall = read.split('date-grounding: ')[1] ?? '';
    const correct = text => input.day ? text.includes('今天=' + input.day) : !text;
    const actual = { summary: correct(summary), recall: correct(recall), stable: original === summary };
    return { expected: { summary: true, recall: true, stable: true }, actual,
      tags: input.day && !actual.summary ? ['timezone_day_shift'] : [],
      evidence: { day: input.day, original, summary, recall, gateway: 'UTC', reopened: input.reopen ?? 'UTC',
        fullGrounding: renderDateGrounding(reopened, reopened.surface.nodes) } };
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}
