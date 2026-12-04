import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { HistoryEntry } from '../src/history.js';
import { formatHistory, formatHistoryProblems, historyProblems } from '../src/historyReport.js';

const PROJECT = '/projects/example';
const HASH = 'a'.repeat(64);
const RULES = { deny: ['Read(./.env)'] };

/** An entry as the log holds it. formatHistory doesn't check the chain, so the hashes are placeholders. */
function entry(
  seq: number,
  type: HistoryEntry['type'],
  data: Record<string, unknown>,
  at = '2026-12-04T10:00:00.000Z',
): HistoryEntry {
  return { v: 1, seq, at, type, data, prev: seq === 0 ? null : HASH, hash: HASH };
}

/** The line formatHistory shows for a log of just this entry, written at 10:00 UTC. */
function lineFor(type: HistoryEntry['type'], data: Record<string, unknown>): string | undefined {
  return formatHistory(PROJECT, [entry(0, type, data)], 'UTC').split('\n').at(-1);
}

test('a project with no history says so', () => {
  assert.equal(formatHistory(PROJECT, [], 'UTC'), 'No history recorded for /projects/example yet.');
});

test('the history lists each entry with its local time and what happened, under a heading', () => {
  const text = formatHistory(
    PROJECT,
    [
      entry(0, 'history-started', { projectDir: PROJECT }, '2026-12-04T09:00:00.000Z'),
      entry(1, 'baseline-saved', { via: 'init', permissions: RULES }, '2026-12-04T09:00:00.000Z'),
      entry(2, 'watch-started', { permissions: RULES }, '2026-12-04T09:05:30.000Z'),
      entry(3, 'watch-stopped', { by: 'q' }, '2026-12-04T17:45:09.000Z'),
    ],
    'UTC',
  );
  assert.equal(
    text,
    [
      'History for /projects/example',
      '',
      '2026-12-04 09:00:00 +00:00  History started',
      '2026-12-04 09:00:00 +00:00  Baseline saved by init',
      '2026-12-04 09:05:30 +00:00  watch started',
      '2026-12-04 17:45:09 +00:00  watch stopped by q',
    ].join('\n'),
  );
});

test('the history keeps the order of the log, even where the clock went back', () => {
  const text = formatHistory(
    PROJECT,
    [
      entry(0, 'watch-started', { permissions: RULES }, '2026-12-04T10:00:00.000Z'),
      entry(1, 'watch-stopped', { by: 'q' }, '2026-12-04T09:00:00.000Z'),
    ],
    'UTC',
  );
  assert.deepEqual(text.split('\n').slice(2), [
    '2026-12-04 10:00:00 +00:00  watch started',
    '2026-12-04 09:00:00 +00:00  watch stopped by q',
  ]);
});

const TIMES: [zone: string, at: string, shown: string][] = [
  ['Asia/Kolkata', '2026-12-04T23:30:00.000Z', '2026-12-05 05:00:00 +05:30'],
  ['America/New_York', '2026-12-04T10:00:00.000Z', '2026-12-04 05:00:00 -05:00'],
  ['UTC', '2026-12-04T00:00:00.000Z', '2026-12-04 00:00:00 +00:00'],
];

for (const [zone, at, shown] of TIMES) {
  test(`a time is shown as the local time in ${zone}, with its offset from UTC`, () => {
    const text = formatHistory(PROJECT, [entry(0, 'watch-stopped', { by: 'q' }, at)], zone);
    assert.equal(text.split('\n').at(-1), `${shown}  watch stopped by q`);
  });
}

test('a zero offset that the time zone data writes as plain GMT is shown as +00:00', (t) => {
  const formatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  t.mock.method(Intl.DateTimeFormat.prototype, 'formatToParts', function (this: Intl.DateTimeFormat, date?: Date) {
    return formatToParts
      .call(this, date)
      .map((part) => (part.type === 'timeZoneName' ? { ...part, value: 'GMT' } : part));
  });
  assert.equal(lineFor('watch-started', { permissions: RULES }), '2026-12-04 10:00:00 +00:00  watch started');
});

const DESCRIPTIONS: [what: string, type: HistoryEntry['type'], data: Record<string, unknown>, shown: string][] = [
  ['the start of the log', 'history-started', { projectDir: PROJECT }, 'History started'],
  [
    'a restart after a damaged line',
    'history-restarted',
    { projectDir: PROJECT, damagedLine: 7, problem: 'is not valid JSON', damagedLineHash: HASH },
    'History restarted after line 7, which was damaged',
  ],
  ['a baseline saved by init', 'baseline-saved', { via: 'init', permissions: RULES }, 'Baseline saved by init'],
  ['a baseline saved by accept', 'baseline-saved', { via: 'accept', permissions: RULES }, 'Baseline saved by accept'],
  ['a baseline saved by a in watch', 'baseline-saved', { via: 'watch', permissions: RULES }, 'Baseline saved by a in watch'],
  ['a baseline loaded in watch', 'baseline-loaded', { permissions: RULES }, 'Baseline loaded by l then y in watch'],
  [
    'a baseline file changed elsewhere',
    'baseline-tampered',
    { file: 'valid', permissions: {} },
    'Baseline file changed outside policywatch',
  ],
  [
    'a baseline file deleted elsewhere',
    'baseline-tampered',
    { file: 'missing', permissions: null },
    'Baseline file deleted outside policywatch',
  ],
  [
    'a baseline file made invalid elsewhere',
    'baseline-tampered',
    { file: 'invalid', permissions: null },
    'Baseline file changed outside policywatch, and is no longer valid',
  ],
  ['settings that match', 'settings-checked', { result: 'ok', permissions: RULES }, 'Settings checked: they match the baseline'],
  ['settings that drift', 'settings-checked', { result: 'drift', permissions: {} }, 'Settings checked: they drift from the baseline'],
  [
    'no permissions, as in the baseline',
    'settings-checked',
    { result: 'ok', permissions: null },
    'Settings checked: no permissions found, which matches the baseline',
  ],
  [
    'no permissions, unlike the baseline',
    'settings-checked',
    { result: 'drift', permissions: null },
    'Settings checked: no permissions found, which drifts from the baseline',
  ],
  [
    'a settings file that cannot be read',
    'settings-checked',
    { result: 'invalid-settings', permissions: null },
    "Settings checked: the settings file can't be read",
  ],
  [
    'settings restored by revert',
    'settings-restored',
    { via: 'revert', permissions: RULES, replaced: {}, corrupted: false },
    'Settings restored by revert',
  ],
  [
    'a corrupted settings file replaced by r in watch',
    'settings-restored',
    { via: 'watch', permissions: RULES, replaced: null, corrupted: true },
    'Settings restored by r in watch, replacing a corrupted file',
  ],
  ['watch starting', 'watch-started', { permissions: RULES }, 'watch started'],
  ['watch stopped by q', 'watch-stopped', { by: 'q' }, 'watch stopped by q'],
  ['watch stopped by Ctrl+C', 'watch-stopped', { by: 'ctrl-c' }, 'watch stopped by Ctrl+C'],
  ['watch stopped by a signal', 'watch-stopped', { by: 'SIGHUP' }, 'watch stopped by SIGHUP'],
];

for (const [what, type, data, shown] of DESCRIPTIONS) {
  test(`the history describes ${what}`, () => {
    assert.equal(lineFor(type, data), `2026-12-04 10:00:00 +00:00  ${shown}`);
  });
}

const MALFORMED: [what: string, type: HistoryEntry['type'], data: Record<string, unknown>][] = [
  ['a check with a result policywatch never records', 'settings-checked', { result: 'maybe', permissions: null }],
  ['a saved baseline without its permissions', 'baseline-saved', { via: 'init' }],
  ['permissions that are not shaped like permissions', 'watch-started', { permissions: { deny: 'Read(./.env)' } }],
  ['a stop by something that never stops watch', 'watch-stopped', { by: 'SIGKILL' }],
  ['a restart that does not say which line was damaged', 'history-restarted', { projectDir: PROJECT }],
  ['a restart after a line that cannot exist', 'history-restarted', { projectDir: PROJECT, damagedLine: 0 }],
];

for (const [what, type, data] of MALFORMED) {
  test(`the history says when an entry's details don't fit its type: ${what}`, () => {
    assert.equal(lineFor(type, data), `2026-12-04 10:00:00 +00:00  A "${type}" entry whose details don't fit its type`);
  });
}

test('details a later version of policywatch adds are ignored', () => {
  assert.equal(
    lineFor('baseline-saved', { via: 'init', permissions: RULES, reason: 'added later' }),
    '2026-12-04 10:00:00 +00:00  Baseline saved by init',
  );
});

test('a project path a terminal could act on is escaped', () => {
  const project = '/projects/\u{1b}[2Kexample\u{202e}';
  const escaped = '/projects/\\u001b[2Kexample\\u202e';
  assert.equal(formatHistory(project, [], 'UTC'), `No history recorded for ${escaped} yet.`);
  assert.equal(
    formatHistory(project, [entry(0, 'watch-stopped', { by: 'q' })], 'UTC').split('\n')[0],
    `History for ${escaped}`,
  );
});

/** A log of sound entries, as checkHistory returns it. */
const SOUND = [
  entry(0, 'history-started', { projectDir: PROJECT }),
  entry(1, 'baseline-saved', { via: 'init', permissions: RULES }),
  entry(2, 'watch-started', { permissions: RULES }),
];

test('a sound history log has no problems', () => {
  assert.deepEqual(historyProblems({ entries: SOUND, problems: [] }), []);
});

test('the problems are every break in the log, in order, then every entry whose details do not fit its type', () => {
  const entries = [
    entry(0, 'history-started', { projectDir: PROJECT }),
    entry(1, 'settings-checked', { result: 'maybe', permissions: null }),
    entry(2, 'watch-started', { permissions: RULES }),
    entry(3, 'watch-stopped', { by: 'SIGKILL' }),
  ];
  const problems = [
    { line: 3, message: "line 3 doesn't match its hash" },
    { line: 5, message: 'line 5 continues from an entry that is missing' },
  ];
  assert.deepEqual(historyProblems({ entries, problems }), [
    "line 3 doesn't match its hash",
    'line 5 continues from an entry that is missing',
    `the "settings-checked" entry numbered 1 has details that don't fit its type`,
    `the "watch-stopped" entry numbered 3 has details that don't fit its type`,
  ]);
});

test('a problem a terminal could act on is escaped', () => {
  const problems = [{ line: 1, message: 'line 1 belongs to "/projects/\u{1b}[2K\u{202e}"' }];
  assert.deepEqual(historyProblems({ entries: SOUND, problems }), ['line 1 belongs to "/projects/\\u001b[2K\\u202e"']);
});

test('the problems are shown under a warning, one to a line', () => {
  assert.equal(
    formatHistoryProblems(["line 3 doesn't match its hash", 'line 5 continues from an entry that is missing']),
    [
      '⚠ The history log has problems, so this history may be incomplete or altered:',
      "- line 3 doesn't match its hash",
      '- line 5 continues from an entry that is missing',
    ].join('\n'),
  );
});
