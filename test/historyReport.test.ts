import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { HistoryEntry } from '../src/history.js';
import { formatHistory, formatHistoryJson, formatHistoryProblems, historyProblems } from '../src/historyReport.js';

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

/** The line formatHistory shows for a log of just this entry, written at 10:00 UTC, under the heading. */
function lineFor(type: HistoryEntry['type'], data: Record<string, unknown>): string | undefined {
  return formatHistory(PROJECT, [entry(0, type, data)], 'UTC').split('\n')[2];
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
      `    - Added to 'deny': "Read(./.env)"`,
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
  [
    'rules removed from the settings file and the baseline',
    'secrets-removed',
    { removed: 2, permissions: RULES, baseline: { result: 'updated', removed: 3, permissions: RULES } },
    'Rules that look like they hold a secret removed by scan --remove: 2 from the settings file, 3 from the baseline',
  ],
  [
    'a removal that left the baseline as it was',
    'secrets-removed',
    { removed: 1, permissions: null, baseline: { result: 'unchanged' } },
    'Rules that look like they hold a secret removed by scan --remove: 1 from the settings file, 0 from the baseline',
  ],
  [
    'a removal with no baseline',
    'secrets-removed',
    { removed: 1, permissions: RULES, baseline: { result: 'none' } },
    'Rules that look like they hold a secret removed by scan --remove: 1 from the settings file; there is no baseline',
  ],
  [
    'a removal that left alone a baseline it could not check',
    'secrets-removed',
    { removed: 1, permissions: RULES, baseline: { result: 'unchecked' } },
    "Rules that look like they hold a secret removed by scan --remove: 1 from the settings file; the baseline couldn't be checked, so it was left alone",
  ],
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
  ['a removal of fewer than no rules', 'secrets-removed', { removed: -1, permissions: null, baseline: { result: 'none' } }],
  ['a removal of part of a rule', 'secrets-removed', { removed: 1.5, permissions: null, baseline: { result: 'none' } }],
  ['a removal that does not say what it left in the settings', 'secrets-removed', { removed: 1, baseline: { result: 'none' } }],
  ['a removal that does not say what happened to the baseline', 'secrets-removed', { removed: 1, permissions: null }],
  [
    'a removal with a baseline result policywatch never records',
    'secrets-removed',
    { removed: 1, permissions: null, baseline: { result: 'deleted' } },
  ],
  [
    'a baseline update without the baseline it left',
    'secrets-removed',
    { removed: 1, permissions: null, baseline: { result: 'updated', removed: 1 } },
  ],
  [
    'a baseline update of fewer than no rules',
    'secrets-removed',
    { removed: 1, permissions: null, baseline: { result: 'updated', removed: -1, permissions: RULES } },
  ],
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

/** The history of these entries, numbered in order, without its heading or times. */
function changesIn(...events: [HistoryEntry['type'], Record<string, unknown>][]): string[] {
  const entries = events.map(([type, data], seq) => entry(seq, type, data));
  return formatHistory(PROJECT, entries, 'UTC')
    .split('\n')
    .slice(2)
    .map((line) => line.replace('2026-12-04 10:00:00 +00:00  ', ''));
}

const EVERY_KIND = { allow: ['Bash(npm test)'], deny: ['Read(./.env)'], ask: ['WebFetch'] };

test('the first entry that records the settings lists every rule in them as added', () => {
  assert.deepEqual(changesIn(['baseline-saved', { via: 'init', permissions: EVERY_KIND }]), [
    'Baseline saved by init',
    `    - Added to 'deny': "Read(./.env)"`,
    `    - Added to 'ask': "WebFetch"`,
    `    - Added to 'allow': "Bash(npm test)"`,
  ]);
});

test('each later entry that records the settings lists what changed since the one before, loosening or not', () => {
  const { allow, deny } = EVERY_KIND;
  assert.deepEqual(
    changesIn(
      ['baseline-saved', { via: 'init', permissions: EVERY_KIND }],
      ['settings-checked', { result: 'ok', permissions: { deny, ask: ['WebFetch'] } }],
      ['settings-checked', { result: 'drift', permissions: { allow, deny: [] } }],
      ['settings-restored', { via: 'revert', permissions: EVERY_KIND, replaced: {}, corrupted: false }],
      ['baseline-saved', { via: 'accept', permissions: EVERY_KIND }],
    ),
    [
      'Baseline saved by init',
      `    - Added to 'deny': "Read(./.env)"`,
      `    - Added to 'ask': "WebFetch"`,
      `    - Added to 'allow': "Bash(npm test)"`,
      'Settings checked: they match the baseline',
      `    - Removed from 'allow': "Bash(npm test)"`,
      'Settings checked: they drift from the baseline',
      `    - Removed from 'deny': "Read(./.env)"`,
      `    - Removed from 'ask': "WebFetch"`,
      `    - Added to 'allow': "Bash(npm test)"`,
      'Settings restored by revert',
      `    - Added to 'deny': "Read(./.env)"`,
      `    - Added to 'ask': "WebFetch"`,
      // Nothing changed since the restore, so nothing is listed.
      'Baseline saved by accept',
    ],
  );
});

test('entries that say nothing about the settings file show no changes, and are not what the next one is compared with', () => {
  assert.deepEqual(
    changesIn(
      ['baseline-saved', { via: 'init', permissions: RULES }],
      ['watch-started', { permissions: {} }],
      ['baseline-tampered', { file: 'valid', permissions: {} }],
      ['baseline-loaded', { permissions: {} }],
      ['watch-stopped', { by: 'q' }],
      ['settings-checked', { result: 'drift', permissions: RULES }],
    ),
    [
      'Baseline saved by init',
      `    - Added to 'deny': "Read(./.env)"`,
      'watch started',
      'Baseline file changed outside policywatch',
      'Baseline loaded by l then y in watch',
      'watch stopped by q',
      'Settings checked: they drift from the baseline',
    ],
  );
});

test('a check that finds no permissions counts as no rules, but an unreadable file says nothing about them', () => {
  assert.deepEqual(
    changesIn(
      ['baseline-saved', { via: 'init', permissions: RULES }],
      ['settings-checked', { result: 'invalid-settings', permissions: null }],
      ['settings-checked', { result: 'ok', permissions: RULES }],
      ['settings-checked', { result: 'drift', permissions: null }],
    ),
    [
      'Baseline saved by init',
      `    - Added to 'deny': "Read(./.env)"`,
      "Settings checked: the settings file can't be read",
      'Settings checked: they match the baseline',
      'Settings checked: no permissions found, which drifts from the baseline',
      `    - Removed from 'deny': "Read(./.env)"`,
    ],
  );
});

test('an entry whose details do not fit its type is not what the next one is compared with', () => {
  assert.deepEqual(
    changesIn(
      ['baseline-saved', { via: 'init', permissions: RULES }],
      ['settings-checked', { result: 'maybe', permissions: {} }],
      ['settings-checked', { result: 'ok', permissions: RULES }],
    ),
    [
      'Baseline saved by init',
      `    - Added to 'deny': "Read(./.env)"`,
      `A "settings-checked" entry whose details don't fit its type`,
      'Settings checked: they match the baseline',
    ],
  );
});

test('rule text a terminal could act on is escaped in the changes', () => {
  assert.deepEqual(changesIn(['baseline-saved', { via: 'init', permissions: { allow: ['Bash(\u{1b}[2K)'] } }]), [
    'Baseline saved by init',
    `    - Added to 'allow': "Bash(\\u001b[2K)"`,
  ]);
});

test('a rule that looks like it holds a secret is hidden in the changes, but kept in the JSON as stored', () => {
  // A fake secret.
  const permissions = { allow: ['Bash(npm test)', 'Bash(login password=not-a-real-pass-1)'] };
  const entries = [entry(0, 'baseline-saved', { via: 'init', permissions }), entry(1, 'settings-checked', { result: 'ok', permissions: {} })];
  assert.deepEqual(formatHistory(PROJECT, entries, 'UTC').split('\n').slice(2), [
    '2026-12-04 10:00:00 +00:00  Baseline saved by init',
    `    - Added to 'allow': "Bash(npm test)"`,
    `    - Added to 'allow': a rule that looks like it holds a secret (credential assignment)`,
    '2026-12-04 10:00:00 +00:00  Settings checked: they match the baseline',
    `    - Removed from 'allow': "Bash(npm test)"`,
    `    - Removed from 'allow': a rule that looks like it holds a secret (credential assignment)`,
  ]);
  assert.ok(formatHistoryJson(PROJECT, { entries, problems: [] }).includes('"Bash(login password=not-a-real-pass-1)"'));
});

test('a removal lists, hidden, the rules it took out of the settings file, and counts no permissions block as no rules', () => {
  // A fake secret.
  const saved = { allow: ['Bash(npm test)', 'Bash(login password=not-a-real-pass-1)'] };
  const left = { allow: ['Bash(npm test)'] };
  assert.deepEqual(
    changesIn(
      ['baseline-saved', { via: 'init', permissions: saved }],
      ['secrets-removed', { removed: 1, permissions: left, baseline: { result: 'updated', removed: 1, permissions: left } }],
      ['secrets-removed', { removed: 0, permissions: null, baseline: { result: 'unchanged' } }],
    ),
    [
      'Baseline saved by init',
      `    - Added to 'allow': "Bash(npm test)"`,
      `    - Added to 'allow': a rule that looks like it holds a secret (credential assignment)`,
      'Rules that look like they hold a secret removed by scan --remove: 1 from the settings file, 1 from the baseline',
      `    - Removed from 'allow': a rule that looks like it holds a secret (credential assignment)`,
      'Rules that look like they hold a secret removed by scan --remove: 0 from the settings file, 0 from the baseline',
      `    - Removed from 'allow': "Bash(npm test)"`,
    ],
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

test('the JSON of a sound log is the project, then every entry exactly as stored, then no problems, indented', () => {
  assert.equal(
    formatHistoryJson(PROJECT, { entries: SOUND, problems: [] }),
    JSON.stringify({ project: PROJECT, entries: SOUND, problems: [] }, null, 2),
  );
});

test('the JSON of a project with no history has no entries and no problems', () => {
  assert.deepEqual(JSON.parse(formatHistoryJson(PROJECT, { entries: [], problems: [] })), {
    project: PROJECT,
    entries: [],
    problems: [],
  });
});

test('the JSON keeps entries whose details do not fit their type, and lists the same problems as the text', () => {
  const entries = [...SOUND, entry(3, 'watch-stopped', { by: 'SIGKILL' })];
  const check = { entries, problems: [{ line: 3, message: 'line 3 belongs to "/projects/\u{1b}[2K"' }] };
  assert.deepEqual(JSON.parse(formatHistoryJson(PROJECT, check)), {
    project: PROJECT,
    entries,
    problems: [
      'line 3 belongs to "/projects/\\u001b[2K"',
      `the "watch-stopped" entry numbered 3 has details that don't fit its type`,
    ],
  });
});

test('the JSON writes characters a terminal could act on as escapes, and reads back as the same values', () => {
  // ESC, the one-character CSI, DEL, a zero-width space, a line separator, a
  // right-to-left override, a byte order mark and a newline, one after a backslash.
  const unsafe = '\u{1b}[2K \u{9b}2J \u{7f} \u{200b} \u{2028} \u{202e} \u{feff} \n \\\u{9b}';
  const project = `/projects/${unsafe}`;
  const entries = [
    entry(0, 'history-started', { projectDir: project }),
    entry(1, 'baseline-saved', { via: 'init', permissions: { allow: [`Bash(${unsafe})`] } }),
  ];
  const json = formatHistoryJson(project, { entries, problems: [] });
  // A line break can only be layout: JSON writes the one inside a string as \n.
  for (const line of json.split('\n')) {
    assert.doesNotMatch(line, /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2066}-\u{2069}\u{feff}]/u);
  }
  // Not String.raw: TypeScript turns some of its \u escapes into the characters themselves.
  assert.ok(json.includes('Bash(\\u001b[2K \\u009b2J \\u007f \\u200b \\u2028 \\u202e \\ufeff \\n \\\\\\u009b)'), json);
  assert.deepEqual(JSON.parse(json), { project, entries, problems: [] });
});
