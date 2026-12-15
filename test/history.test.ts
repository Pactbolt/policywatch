import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { baselinePath } from '../src/baseline.js';
import {
  appendEvent,
  checkHistory,
  hashEntry,
  HistoryEntrySchema,
  historyPath,
  type HistoryEntry,
  type HistoryEvent,
} from '../src/history.js';

// appendEvent takes a resolved project path and never touches the project, so it needn't exist.
const PROJECT = '/projects/demo';
const AT = '2026-12-03T14:05:09.123Z';
const clock = (iso: string) => () => new Date(iso);
const at = { now: clock(AT) };

const EVENT: HistoryEvent = {
  type: 'baseline-saved',
  data: { via: 'init', permissions: { deny: ['Read(./.env)'] } },
};

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/** The log's lines, without their newlines. */
function linesOf(text: string): string[] {
  assert.ok(text.endsWith('\n'), 'the log should end with a newline');
  return text.slice(0, -1).split('\n');
}

/** Lines parsed as entries, each checked against the format. */
function parseEntries(lines: string[]): HistoryEntry[] {
  return lines.map((entry) => HistoryEntrySchema.parse(JSON.parse(entry)));
}

async function readEntries(file: string): Promise<HistoryEntry[]> {
  return parseEntries(linesOf(await readFile(file, 'utf8')));
}

/**
 * Checks a chain that starts at line `firstSeq` of the log: each entry's
 * number, its own hash, and its link to the entry before.
 */
function assertChained(entries: HistoryEntry[], firstSeq = 0): void {
  entries.forEach((entry, index) => {
    const { hash, ...unsealed } = entry;
    const expectedSeq = firstSeq + index;
    assert.equal(entry.seq, expectedSeq, `entry ${expectedSeq} is numbered ${entry.seq}`);
    assert.equal(hashEntry(unsealed), hash, `entry ${expectedSeq} doesn't match its hash`);
    const expectedPrev = index === 0 ? null : entries[index - 1]?.hash;
    assert.equal(entry.prev, expectedPrev, `entry ${expectedSeq} isn't linked to the one before`);
  });
}

/** The `history-restarted` entry expected after a damaged line, at `seq`, the damaged line's 1-based number. */
function restartAfter(damagedText: string, seq: number, problem: string) {
  return {
    v: 1,
    seq,
    at: AT,
    type: 'history-restarted',
    data: { projectDir: PROJECT, damagedLine: seq, problem, damagedLineHash: sha256(damagedText) },
    prev: null,
  };
}

test('the first event for a project starts its log, then is chained to that start', async (t) => {
  const stateDir = await tempDir(t);
  const entry = await appendEvent(stateDir, PROJECT, EVENT, at);

  const entries = await readEntries(historyPath(stateDir, PROJECT));
  assert.deepEqual(entries, [
    {
      v: 1,
      seq: 0,
      at: AT,
      type: 'history-started',
      data: { projectDir: PROJECT },
      prev: null,
      hash: entries[0]?.hash,
    },
    { v: 1, seq: 1, at: AT, ...EVENT, prev: entries[0]?.hash, hash: entries[1]?.hash },
  ]);
  assert.deepEqual(entry, entries[1]);
  assertChained(entries);
});

test('an entry is hashed as sorted-key JSON without its hash, in a fixed format', async (t) => {
  const stateDir = await tempDir(t);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const [start, event] = await readEntries(historyPath(stateDir, PROJECT));

  const startJson =
    `{"at":"${AT}","data":{"projectDir":"${PROJECT}"},"prev":null,` +
    `"seq":0,"type":"history-started","v":1}`;
  assert.equal(start?.hash, sha256(startJson));
  const eventJson =
    `{"at":"${AT}","data":{"permissions":{"deny":["Read(./.env)"]},"via":"init"},` +
    `"prev":"${sha256(startJson)}","seq":1,"type":"baseline-saved","v":1}`;
  assert.equal(event?.hash, sha256(eventJson));
});

test('later events continue the chain and leave earlier lines untouched', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const before = await readFile(file, 'utf8');

  const second = await appendEvent(stateDir, PROJECT, { type: 'watch-started', data: {} }, at);
  const third = await appendEvent(stateDir, PROJECT, { type: 'watch-stopped', data: {} }, at);
  assert.ok((await readFile(file, 'utf8')).startsWith(before), 'an earlier line was changed');
  assert.deepEqual([second.seq, third.seq], [2, 3]);

  const entries = await readEntries(file);
  assert.deepEqual(
    entries.map((entry) => entry.type),
    ['history-started', 'baseline-saved', 'watch-started', 'watch-stopped'],
  );
  assertChained(entries);
});

test('the order of keys in the data does not change the hash', async (t) => {
  const first = await appendEvent(
    await tempDir(t),
    PROJECT,
    { type: 'settings-checked', data: { a: 1, b: { c: 2, d: 3 } } },
    at,
  );
  const second = await appendEvent(
    await tempDir(t),
    PROJECT,
    { type: 'settings-checked', data: { b: { d: 3, c: 2 }, a: 1 } },
    at,
  );
  assert.equal(first.hash, second.hash);
});

test('times are recorded in UTC with a Z, and default to now', async (t) => {
  const before = Date.now();
  const entry = await appendEvent(await tempDir(t), PROJECT, EVENT);
  const after = Date.now();
  assert.match(entry.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const time = Date.parse(entry.at);
  assert.ok(time >= before && time <= after, `${entry.at} is not the current time`);

  const elsewhere = { now: clock('2026-12-03T16:05:09.123+02:00') };
  assert.equal((await appendEvent(await tempDir(t), PROJECT, EVENT, elsewhere)).at, AT);
});

test('a clock that runs backwards still appends, since order comes from seq', async (t) => {
  const stateDir = await tempDir(t);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const earlier = await appendEvent(stateDir, PROJECT, EVENT, { now: clock('2026-12-03T13:00:00.000Z') });
  assert.equal(earlier.seq, 2);
  assert.equal(earlier.at, '2026-12-03T13:00:00.000Z');
  assertChained(await readEntries(historyPath(stateDir, PROJECT)));
});

test('each entry is one line holding exactly the fields of the format', async (t) => {
  const stateDir = await tempDir(t);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const lines = (await readFile(historyPath(stateDir, PROJECT), 'utf8')).split('\n');
  assert.equal(lines.pop(), '', 'the last entry should end with a newline');
  assert.equal(lines.length, 2);
  for (const entry of lines) {
    assert.deepEqual(Object.keys(JSON.parse(entry)), ['v', 'seq', 'at', 'type', 'data', 'prev', 'hash']);
  }
});

test('rule text with line breaks and terminal codes stays on one line and reads back exactly', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  const rule = 'Read(./.env)\n\r\u{1b}[2J\u{2028}\u{2029}';
  await appendEvent(stateDir, PROJECT, { type: 'settings-checked', data: { rule } }, at);

  const text = await readFile(file, 'utf8');
  assert.equal(text.split('\n').length, 3, 'expected two lines, each ending with a newline');
  assert.doesNotMatch(text, /[\r\u{1b}\u{2028}\u{2029}]/u);
  const entries = await readEntries(file);
  assert.equal(entries[1]?.data.rule, rule);
  assertChained(entries);
});

test('what is hashed is what is written, so values JSON cannot hold are dropped first', async (t) => {
  const stateDir = await tempDir(t);
  const entry = await appendEvent(
    stateDir,
    PROJECT,
    {
      type: 'settings-restored',
      data: { kept: 1, corruption: undefined, nested: { gone: undefined, list: [1, null] } },
    },
    at,
  );
  const entries = await readEntries(historyPath(stateDir, PROJECT));
  assert.deepEqual(entries[1]?.data, { kept: 1, nested: { list: [1, null] } });
  assert.deepEqual(entry, entries[1]);
  assertChained(entries);
});

test('each project has its own log, named like its baseline', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  const baselineName = path.basename(baselinePath(stateDir, PROJECT), '.json');
  assert.equal(file, path.join(stateDir, 'history', `${baselineName}.jsonl`));

  await appendEvent(stateDir, PROJECT, EVENT, at);
  await appendEvent(stateDir, '/projects/other', EVENT, at);
  const other = await readEntries(historyPath(stateDir, '/projects/other'));
  assert.equal(other.length, 2);
  assert.deepEqual(other[0]?.data, { projectDir: '/projects/other' });
  assert.equal((await readEntries(file)).length, 2);
});

test('a new log is readable only by its owner', async (t) => {
  const stateDir = await tempDir(t);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const file = historyPath(stateDir, PROJECT);
  assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('an empty log file is started like a new one', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '');

  await appendEvent(stateDir, PROJECT, EVENT, at);
  const entries = await readEntries(file);
  assert.deepEqual(
    entries.map((entry) => entry.type),
    ['history-started', 'baseline-saved'],
  );
  assertChained(entries);
});

test('a valid last line missing its newline gets one before the next entry', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const trimmed = (await readFile(file, 'utf8')).slice(0, -1);
  await writeFile(file, trimmed);

  await appendEvent(stateDir, PROJECT, EVENT, at);
  assert.ok((await readFile(file, 'utf8')).startsWith(trimmed), 'an earlier line was changed');
  assertChained(await readEntries(file));
});

/** Ways a line can be valid JSON but not a history entry, applied to an otherwise valid entry. */
const NOT_AN_ENTRY: [string, (entry: Record<string, unknown>) => Record<string, unknown>][] = [
  ['an extra key', (entry) => ({ ...entry, extra: true })],
  ['version 2', (entry) => ({ ...entry, v: 2 })],
  ['an unknown type', (entry) => ({ ...entry, type: 'rules-changed' })],
  ['a negative seq', (entry) => ({ ...entry, seq: -1 })],
  ['a fractional seq', (entry) => ({ ...entry, seq: 2.5 })],
  ['a time without a timezone', (entry) => ({ ...entry, at: '2026-12-03T14:05:09' })],
  ['a previous hash that is not a hash', (entry) => ({ ...entry, prev: 'abc' })],
  ['data that is a list', (entry) => ({ ...entry, data: [1] })],
];

/** A third line for a valid two-entry log, damaged in one way, with the problem it causes. */
const DAMAGED_LAST_LINES: {
  name: string;
  damage: (last: HistoryEntry) => string;
  problem: string;
}[] = [
  { name: 'cut off mid-write', damage: () => '{"v":1,"seq":2,"at"', problem: 'is not valid JSON' },
  { name: 'empty', damage: () => '\n', problem: 'is empty' },
  {
    name: 'edited after it was written',
    damage: (last) => line({ ...last, data: { via: 'init', permissions: {} } }),
    problem: "doesn't match its hash",
  },
  ...NOT_AN_ENTRY.map(([name, change]) => ({
    name: `valid JSON with ${name}`,
    damage: (last: HistoryEntry) => line(change({ ...last, seq: 2, prev: last.hash })),
    problem: 'is not a history entry',
  })),
];

for (const { name, damage, problem } of DAMAGED_LAST_LINES) {
  test(`a damaged last line (${name}) is kept, and a new chain starts after it`, async (t) => {
    const stateDir = await tempDir(t);
    const file = historyPath(stateDir, PROJECT);
    const damaged = damage(await appendEvent(stateDir, PROJECT, EVENT, at));
    await appendFile(file, damaged);
    const before = await readFile(file, 'utf8');

    const entry = await appendEvent(stateDir, PROJECT, EVENT, at);
    const text = await readFile(file, 'utf8');
    assert.ok(text.startsWith(before), 'an earlier line was changed');
    const lines = linesOf(text);
    assert.equal(lines.length, 5);
    const damagedText = damaged.replace(/\n$/, '');
    assert.equal(lines[2], damagedText, 'the damaged line should be kept as it was');

    const [restart, event] = parseEntries(lines.slice(3));
    assert.deepEqual(restart, { ...restartAfter(damagedText, 3, problem), hash: restart?.hash });
    assert.deepEqual(event, entry);
    assert.equal(event?.type, EVENT.type);
    assertChained(parseEntries(lines.slice(3)), 3);
  });
}

test('damage earlier in the log does not stop the next entry chaining to the valid last line', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const lines = linesOf(await readFile(file, 'utf8'));
  lines[1] = 'not json';
  const damaged = `${lines.join('\n')}\n`;
  await writeFile(file, damaged);

  const entry = await appendEvent(stateDir, PROJECT, EVENT, at);
  const text = await readFile(file, 'utf8');
  assert.ok(text.startsWith(damaged), 'an earlier line was changed');
  const last = parseEntries(lines.slice(2))[0];
  assert.equal(entry.seq, 3);
  assert.equal(entry.prev, last?.hash);
  assert.doesNotMatch(text, /history-restarted/);
});

test('a second damaged line later on gets its own restart, and each chain stays intact', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  await appendFile(file, 'not json\n');
  await appendEvent(stateDir, PROJECT, EVENT, at);
  await appendFile(file, '{"cut off');
  await appendEvent(stateDir, PROJECT, EVENT, at);

  const lines = linesOf(await readFile(file, 'utf8'));
  assert.equal(lines.length, 8);
  assertChained(parseEntries(lines.slice(0, 2)));
  const second = parseEntries(lines.slice(3, 5));
  assert.deepEqual(second[0], { ...restartAfter('not json', 3, 'is not valid JSON'), hash: second[0]?.hash });
  assertChained(second, 3);
  const third = parseEntries(lines.slice(6));
  assert.deepEqual(third[0], { ...restartAfter('{"cut off', 6, 'is not valid JSON'), hash: third[0]?.hash });
  assertChained(third, 6);
});

test('a log whose only line is damaged restarts without a second start entry', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'garbage');

  await appendEvent(stateDir, PROJECT, EVENT, at);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const lines = linesOf(await readFile(file, 'utf8'));
  assert.equal(lines[0], 'garbage');
  const entries = parseEntries(lines.slice(1));
  assert.deepEqual(
    entries.map((entry) => entry.type),
    ['history-restarted', 'baseline-saved', 'baseline-saved'],
  );
  assert.deepEqual(entries[0], { ...restartAfter('garbage', 1, 'is not valid JSON'), hash: entries[0]?.hash });
  assertChained(entries, 1);
});

test('a log path that is a folder fails with HistoryFileError', async (t) => {
  const stateDir = await tempDir(t);
  await mkdir(historyPath(stateDir, PROJECT), { recursive: true });
  await assert.rejects(appendEvent(stateDir, PROJECT, EVENT, at), {
    name: 'HistoryFileError',
    message: /Could not read .*\.jsonl/,
  });
});

test(
  'a history folder that cannot be written fails with HistoryFileError',
  // The time limit turns a lock that waits forever on this error into a failure, not a hang.
  { skip: process.getuid?.() === 0 && 'root can write to any folder', timeout: 10_000 },
  async (t) => {
    const stateDir = await tempDir(t);
    const dir = path.dirname(historyPath(stateDir, PROJECT));
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o500);
    try {
      await assert.rejects(appendEvent(stateDir, PROJECT, EVENT, at), {
        name: 'HistoryFileError',
        message: /Could not write .*\.jsonl/,
      });
    } finally {
      // Restored here, not in t.after: those hooks run in order, after the folder is removed.
      await chmod(dir, 0o700);
    }
  },
);

/** Whether anything, even a dangling symlink, is at `file`. */
async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** A lock file as another writer would leave it, `ageMs` old. */
async function holdLock(file: string, ageMs = 0): Promise<string> {
  const lock = `${file}.lock`;
  await mkdir(path.dirname(lock), { recursive: true });
  await writeFile(lock, '');
  const time = new Date(Date.now() - ageMs);
  await utimes(lock, time, time);
  return lock;
}

test('appends made at the same moment in one process form one unbroken chain', async (t) => {
  const stateDir = await tempDir(t);
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      appendEvent(stateDir, PROJECT, { type: 'watch-started', data: { i } }, at),
    ),
  );
  const entries = await readEntries(historyPath(stateDir, PROJECT));
  assert.equal(entries.length, 11);
  assert.equal(entries.filter((entry) => entry.type === 'history-started').length, 1);
  assertChained(entries);
});

// The child processes load the compiled module next to this compiled test.
const HISTORY_MODULE = new URL('../src/history.js', import.meta.url).href;

const WRITER_SCRIPT = `
  import { appendEvent } from ${JSON.stringify(HISTORY_MODULE)};
  const [stateDir, project, writer, startAt] = process.argv.slice(1);
  await new Promise((resolve) => setTimeout(resolve, Number(startAt) - Date.now()));
  for (let i = 0; i < 5; i += 1) {
    await appendEvent(stateDir, project, { type: 'watch-started', data: { writer: Number(writer), i } });
  }
`;

test('appends from separate processes at the same moment form one unbroken chain', async (t) => {
  const stateDir = await tempDir(t);
  // Every writer waits until the same moment, so their appends overlap.
  const startAt = String(Date.now() + 800);
  const runs = [0, 1, 2, 3].map(async (writer) => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', WRITER_SCRIPT, stateDir, PROJECT, String(writer), startAt],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, `writer ${writer} failed: ${stderr}`);
  });
  await Promise.all(runs);

  const entries = await readEntries(historyPath(stateDir, PROJECT));
  assert.equal(entries.length, 21);
  assert.equal(entries.filter((entry) => entry.type === 'history-started').length, 1);
  assertChained(entries);
  for (const writer of [0, 1, 2, 3]) {
    const order = entries.filter((entry) => entry.data.writer === writer).map((entry) => entry.data.i);
    assert.deepEqual(order, [0, 1, 2, 3, 4], `writer ${writer}'s events`);
  }
});

test('a writer waits while the lock is held, then goes ahead once it is released', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  const lock = await holdLock(file);

  let finished = false;
  const append = appendEvent(stateDir, PROJECT, EVENT, { ...at, lock: { timeoutMs: 5_000, retryMs: 10 } });
  void append.then(() => (finished = true));
  await delay(200);
  assert.equal(finished, false, 'the append did not wait for the lock');
  assert.equal(await exists(file), false, 'the log was written while the lock was held');

  await rm(lock);
  await append;
  assertChained(await readEntries(file));
});

test('a lock held past the timeout fails with HistoryLockError and touches nothing', { timeout: 10_000 }, async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const before = await readFile(file, 'utf8');
  const lock = await holdLock(file);

  await assert.rejects(
    appendEvent(stateDir, PROJECT, EVENT, { ...at, lock: { timeoutMs: 100, retryMs: 10 } }),
    (error: Error) => {
      assert.equal(error.name, 'HistoryLockError');
      assert.ok(error.message.includes(lock), `the message should name ${lock}: ${error.message}`);
      return true;
    },
  );
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(await exists(lock), true, "the other writer's lock was removed");
});

test('a lock older than the abandoned age is removed, and the append goes ahead', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  const lock = await holdLock(file, 60_000);

  await appendEvent(stateDir, PROJECT, EVENT, { ...at, lock: { timeoutMs: 1_000 } });
  assertChained(await readEntries(file));
  assert.equal(await exists(lock), false);
});

test('a dangling symlink in place of the lock is waited on like a lock, then cleared, never spun on', { timeout: 10_000 }, async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  const lock = `${file}.lock`;
  await mkdir(path.dirname(lock), { recursive: true });
  await symlink(path.join(stateDir, 'nowhere'), lock);

  await assert.rejects(
    appendEvent(stateDir, PROJECT, EVENT, { ...at, lock: { timeoutMs: 100, retryMs: 10 } }),
    { name: 'HistoryLockError' },
  );

  const old = new Date(Date.now() - 60_000);
  await lutimes(lock, old, old);
  await appendEvent(stateDir, PROJECT, EVENT, { ...at, lock: { timeoutMs: 1_000 } });
  assertChained(await readEntries(file));
  assert.equal(await exists(lock), false);
});

test('an old folder in place of the lock fails with HistoryFileError, not a crash', { timeout: 10_000 }, async (t) => {
  const stateDir = await tempDir(t);
  const lock = `${historyPath(stateDir, PROJECT)}.lock`;
  await mkdir(lock, { recursive: true });
  const old = new Date(Date.now() - 60_000);
  await utimes(lock, old, old);

  await assert.rejects(appendEvent(stateDir, PROJECT, EVENT, { ...at, lock: { timeoutMs: 1_000 } }), {
    name: 'HistoryFileError',
    message: /Could not remove the abandoned lock/,
  });
});

test('the lock is removed after a successful append and after a failed one', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  assert.equal(await exists(`${file}.lock`), false, 'left behind after success');

  const broken = historyPath(stateDir, '/projects/broken');
  await mkdir(broken, { recursive: true });
  await assert.rejects(appendEvent(stateDir, '/projects/broken', EVENT, at), { name: 'HistoryFileError' });
  assert.equal(await exists(`${broken}.lock`), false, 'left behind after failure');
});

// checkHistory

/** A real log with `count` events after its start, and its lines. `count` must be at least 1. */
async function logOf(t: TestContext, count: number) {
  const stateDir = await tempDir(t);
  for (let i = 0; i < count; i += 1) {
    await appendEvent(stateDir, PROJECT, { type: 'watch-started', data: { i } }, at);
  }
  const file = historyPath(stateDir, PROJECT);
  return { stateDir, file, lines: linesOf(await readFile(file, 'utf8')) };
}

async function writeLines(file: string, lines: string[]): Promise<void> {
  await writeFile(file, lines.map((text) => `${text}\n`).join(''));
}

/** An entry's line with `changes` made and its hash recomputed, as a forger who knows the format would. */
function resealed(text: string, changes: Partial<Omit<HistoryEntry, 'hash'>>): string {
  const { hash: _replaced, ...unsealed } = { ...HistoryEntrySchema.parse(JSON.parse(text)), ...changes };
  return JSON.stringify({ ...unsealed, hash: hashEntry(unsealed) });
}

async function problemsOf(stateDir: string) {
  return (await checkHistory(stateDir, PROJECT)).problems;
}

const MOVED = ': two writers appended at once, or lines were moved';

test('a project with no log has no entries and no problems, and nothing is created for it', async (t) => {
  const stateDir = await tempDir(t);
  assert.deepEqual(await checkHistory(stateDir, PROJECT), { entries: [], problems: [] });
  assert.equal(await exists(path.join(stateDir, 'history')), false);
});

test('an empty log has no entries and no problems', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '');
  assert.deepEqual(await checkHistory(stateDir, PROJECT), { entries: [], problems: [] });
});

test('an intact log has every entry in order and no problems', async (t) => {
  const { stateDir, lines } = await logOf(t, 3);
  assert.deepEqual(await checkHistory(stateDir, PROJECT), { entries: parseEntries(lines), problems: [] });
});

test('a removal of rules that look like they hold a secret is an entry the log accepts', async (t) => {
  const stateDir = await tempDir(t);
  const data = { removed: 1, permissions: {}, baseline: { result: 'none' } };
  await appendEvent(stateDir, PROJECT, { type: 'secrets-removed', data }, at);
  const { entries, problems } = await checkHistory(stateDir, PROJECT);
  assert.deepEqual(problems, []);
  assert.deepEqual(entries.map((entry) => entry.type), ['history-started', 'secrets-removed']);
});

test('a log restarted after a crash reports only the damaged line, and keeps every readable entry', async (t) => {
  const { stateDir, file } = await logOf(t, 1);
  await appendFile(file, '{"cut off');
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const lines = linesOf(await readFile(file, 'utf8'));

  assert.deepEqual(await checkHistory(stateDir, PROJECT), {
    entries: parseEntries([...lines.slice(0, 2), ...lines.slice(3)]),
    problems: [{ line: 3, message: 'line 3 is not valid JSON' }],
  });
});

test('a valid last line missing its newline is not a problem', async (t) => {
  const { stateDir, file } = await logOf(t, 1);
  await writeFile(file, (await readFile(file, 'utf8')).slice(0, -1));
  assert.deepEqual(await problemsOf(stateDir), []);
});

/** Ways to damage the first event, line 2 of a log made by `logOf`, with the problem each causes. */
const DAMAGED_MIDDLE_LINES: [string, (text: string) => string, string][] = [
  ['emptied', () => '', 'is empty'],
  ['overwritten with text', () => 'not json', 'is not valid JSON'],
  ['given an extra key', (text) => JSON.stringify({ ...JSON.parse(text), extra: true }), 'is not a history entry'],
  ['edited', (text) => text.replace('"i":0', '"i":9'), "doesn't match its hash"],
];

for (const [name, damage, problem] of DAMAGED_MIDDLE_LINES) {
  test(`a middle line ${name} is reported, and so is the next line, which follows it without a restart`, async (t) => {
    const { stateDir, file, lines } = await logOf(t, 2);
    lines[1] = damage(lines[1] ?? '');
    await writeLines(file, lines);

    assert.deepEqual(await problemsOf(stateDir), [
      { line: 2, message: `line 2 ${problem}` },
      {
        line: 3,
        message: 'line 3 follows the damaged line 2 without a restart, so line 2 was changed after line 3 was written',
      },
    ]);
  });
}

test('a damaged last line that has not been restarted yet is reported', async (t) => {
  const { stateDir, file } = await logOf(t, 2);
  await appendFile(file, 'oops');
  assert.deepEqual(await problemsOf(stateDir), [{ line: 4, message: 'line 4 is not valid JSON' }]);
});

test('a log missing its first line is reported once: it must begin with history-started', async (t) => {
  const { stateDir, file, lines } = await logOf(t, 2);
  await writeLines(file, lines.slice(1));
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 1, message: 'line 1 is a "watch-started" entry, but a log must begin with "history-started"' },
  ]);
});

test('a start entry numbered other than 0, or linked to an earlier entry, is reported', async (t) => {
  const { stateDir, file, lines } = await logOf(t, 1);
  const start = lines[0] ?? '';

  await writeLines(file, [resealed(start, { seq: 5 })]);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 1, message: 'line 1 starts the log, but is numbered 5, not 0' },
  ]);
  await writeLines(file, [resealed(start, { prev: 'a'.repeat(64) })]);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 1, message: 'line 1 starts the log, but links to an earlier entry' },
  ]);
});

test('a second log joined onto the end of the first is reported where it begins', async (t) => {
  const first = await logOf(t, 2);
  const second = await logOf(t, 1);
  await writeLines(first.file, [...first.lines, ...second.lines]);
  assert.deepEqual(await problemsOf(first.stateDir), [
    { line: 4, message: 'line 4 starts a new log in the middle of this one' },
  ]);
});

test('a removed entry is reported once, on the line after the gap', async (t) => {
  const { stateDir, file, lines } = await logOf(t, 4);
  lines.splice(2, 1);
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 3, message: 'line 3 continues from an entry that is missing' },
  ]);
});

test('two swapped entries are each reported as continuing from the wrong line', async (t) => {
  const { stateDir, file, lines } = await logOf(t, 3);
  [lines[1], lines[2]] = [lines[2] ?? '', lines[1] ?? ''];
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 2, message: `line 2 continues from line 3, not line 1${MOVED}` },
    { line: 3, message: `line 3 continues from line 1, not line 2${MOVED}` },
    { line: 4, message: `line 4 continues from line 2, not line 3${MOVED}` },
  ]);
});

test('two entries continuing from the same one, as two writers at once would leave, are reported', async (t) => {
  const { stateDir, file, lines } = await logOf(t, 2);
  const otherWriter = resealed(lines[2] ?? '', { data: { i: 'other writer' } });
  await writeLines(file, [...lines, otherWriter]);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 4, message: `line 4 continues from line 2, not line 3${MOVED}` },
  ]);
});

test('an entry renumbered with its hash recomputed is reported', async (t) => {
  const { stateDir, file, lines } = await logOf(t, 2);
  lines[2] = resealed(lines[2] ?? '', { seq: 7 });
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 3, message: 'line 3 is numbered 7, but the entry before it is numbered 1' },
  ]);
});

test('a regular entry with no previous hash is reported', async (t) => {
  const { stateDir, file, lines } = await logOf(t, 2);
  lines[2] = resealed(lines[2] ?? '', { prev: null });
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    {
      line: 3,
      message: 'line 3 begins a new chain, but only "history-started" and "history-restarted" may',
    },
  ]);
});

test('entries that break the chain are still listed, in file order, so nothing readable is hidden', async (t) => {
  const { stateDir, file, lines } = await logOf(t, 3);
  [lines[1], lines[2]] = [lines[2] ?? '', lines[1] ?? ''];
  await writeLines(file, lines);
  assert.deepEqual((await checkHistory(stateDir, PROJECT)).entries, parseEntries(lines));
});

test('checking waits for a writer holding the lock, and gives up with HistoryLockError', { timeout: 10_000 }, async (t) => {
  const { stateDir, file } = await logOf(t, 1);
  const lock = await holdLock(file);
  await assert.rejects(checkHistory(stateDir, PROJECT, { lock: { timeoutMs: 100, retryMs: 10 } }), {
    name: 'HistoryLockError',
  });
  assert.equal(await exists(lock), true, "the other writer's lock was removed");

  await rm(lock);
  assert.deepEqual(await problemsOf(stateDir), []);
  assert.equal(await exists(lock), false, 'the check left its lock behind');
});

test('a file in place of the history folder fails with HistoryFileError when checked', async (t) => {
  const stateDir = await tempDir(t);
  await writeFile(path.join(stateDir, 'history'), '');
  await assert.rejects(checkHistory(stateDir, PROJECT), {
    name: 'HistoryFileError',
    message: /Could not read .*\.jsonl/,
  });
});

test('a log path that is a folder fails with HistoryFileError when checked', async (t) => {
  const stateDir = await tempDir(t);
  await mkdir(historyPath(stateDir, PROJECT), { recursive: true });
  await assert.rejects(checkHistory(stateDir, PROJECT), {
    name: 'HistoryFileError',
    message: /Could not read .*\.jsonl/,
  });
});

// checkHistory: start and restart entries

const CUT_OFF = '{"cut off';
const OTHER_PROJECT = '/projects/other';
const CUT_OFF_PROBLEM = { line: 3, message: 'line 3 is not valid JSON' };

/** A log restarted after a crash: a start, an event, the cut-off line 3, and the restart on line 4. */
async function restartLog(t: TestContext) {
  const { stateDir, file } = await logOf(t, 1);
  await appendFile(file, CUT_OFF);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  const lines = linesOf(await readFile(file, 'utf8')).slice(0, 4);
  await writeLines(file, lines);
  return { stateDir, file, lines };
}

type DataChange = (data: Record<string, unknown>) => Record<string, unknown>;

/** An entry's line with its data changed and its hash recomputed. */
function resealedData(text: string, change: DataChange): string {
  return resealed(text, { data: change(HistoryEntrySchema.parse(JSON.parse(text)).data) });
}

const without =
  (key: string): DataChange =>
  (data) =>
    Object.fromEntries(Object.entries(data).filter(([name]) => name !== key));

const setTo =
  (key: string, value: unknown): DataChange =>
  (data) => ({ ...data, [key]: value });

function hashOf(text: string): string {
  return HistoryEntrySchema.parse(JSON.parse(text)).hash;
}

test('a log restarted twice reports only its two damaged lines', async (t) => {
  const { stateDir, file } = await logOf(t, 1);
  await appendFile(file, 'not json\n');
  await appendEvent(stateDir, PROJECT, EVENT, at);
  await appendFile(file, CUT_OFF);
  await appendEvent(stateDir, PROJECT, EVENT, at);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 3, message: 'line 3 is not valid JSON' },
    { line: 6, message: 'line 6 is not valid JSON' },
  ]);
});

test('a log whose first line was damaged, then restarted, reports only that line', async (t) => {
  const stateDir = await tempDir(t);
  const file = historyPath(stateDir, PROJECT);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'garbage');
  await appendEvent(stateDir, PROJECT, EVENT, at);
  assert.deepEqual(await problemsOf(stateDir), [{ line: 1, message: 'line 1 is not valid JSON' }]);
});

/** Ways the last line of a two-line log can be damaged before a restart, and the problem each leaves. */
const RESTARTED_DAMAGE: { name: string; damage: (file: string) => Promise<void>; line: number; problem: string }[] = [
  { name: 'cut off', damage: (file) => appendFile(file, CUT_OFF), line: 3, problem: 'is not valid JSON' },
  { name: 'left empty', damage: (file) => appendFile(file, '\n'), line: 3, problem: 'is empty' },
  {
    name: 'not valid UTF-8',
    damage: (file) => appendFile(file, Buffer.from([0x7b, 0xff, 0xfe])),
    line: 3,
    problem: 'is not valid JSON',
  },
  {
    name: 'an entry edited so it no longer matches its hash',
    damage: async (file) => writeFile(file, (await readFile(file, 'utf8')).replace('"i":0', '"i":9')),
    line: 2,
    problem: "doesn't match its hash",
  },
];

for (const { name, damage, line: damagedLine, problem } of RESTARTED_DAMAGE) {
  test(`a restart after a last line ${name} passes, and only the damaged line is reported`, async (t) => {
    const { stateDir, file } = await logOf(t, 1);
    await damage(file);
    await appendEvent(stateDir, PROJECT, EVENT, at);
    assert.deepEqual(await problemsOf(stateDir), [
      { line: damagedLine, message: `line ${damagedLine} ${problem}` },
    ]);
  });
}

test('a restart after a line that is not damaged is reported, as when the damaged line is repaired', async (t) => {
  const { stateDir, file, lines } = await restartLog(t);
  const event = lines[1] ?? '';
  lines[2] = resealed(event, { seq: 2, prev: hashOf(event) });
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 4, message: "line 4 restarts the log after line 3, which isn't damaged" },
  ]);
});

test('a damaged line changed after its restart was written is reported at the restart', async (t) => {
  const { stateDir, file, lines } = await restartLog(t);
  lines[2] = '{"cut off, then changed';
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    CUT_OFF_PROBLEM,
    {
      line: 4,
      message: 'line 4 records different text for the damaged line 3, so line 3 was changed after line 4 was written',
    },
  ]);
});

test('a restart naming a damaged line other than the one before it is reported', async (t) => {
  const { stateDir, file, lines } = await restartLog(t);
  lines[3] = resealedData(lines[3] ?? '', setTo('damagedLine', 2));
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    CUT_OFF_PROBLEM,
    { line: 4, message: 'line 4 says line 2 was damaged, but it follows line 3' },
  ]);
});

test('a restart numbered other than its position is reported, as when lines before it are removed', async (t) => {
  const { stateDir, file, lines } = await restartLog(t);
  lines.splice(1, 1);
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 2, message: 'line 2 is not valid JSON' },
    {
      line: 3,
      message: 'line 3 restarts the log, but is numbered 3, not 2, so lines before it were added or removed',
    },
  ]);
});

test('a restart linked to an earlier entry is reported', async (t) => {
  const { stateDir, file, lines } = await restartLog(t);
  lines[3] = resealed(lines[3] ?? '', { prev: hashOf(lines[1] ?? '') });
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    CUT_OFF_PROBLEM,
    { line: 4, message: 'line 4 restarts the log, but links to an earlier entry' },
  ]);
});

/** Restart details a restart written by `appendEvent` never has. */
const MALFORMED_RESTART_DATA: [string, DataChange][] = [
  ['no projectDir', without('projectDir')],
  ['no damagedLine', without('damagedLine')],
  ['no problem', without('problem')],
  ['no damagedLineHash', without('damagedLineHash')],
  ['a projectDir that is not text', setTo('projectDir', 5)],
  ['a damagedLine that is text', setTo('damagedLine', '3')],
  ['a damagedLine of 0', setTo('damagedLine', 0)],
  ['a fractional damagedLine', setTo('damagedLine', 2.5)],
  ['a problem that is not text', setTo('problem', 5)],
  ['a damagedLineHash that is not a hash', setTo('damagedLineHash', 'abc')],
  ['an extra key', setTo('extra', true)],
];

for (const [name, change] of MALFORMED_RESTART_DATA) {
  test(`a restart with ${name} is reported`, async (t) => {
    const { stateDir, file, lines } = await restartLog(t);
    lines[3] = resealedData(lines[3] ?? '', change);
    await writeLines(file, lines);
    assert.deepEqual(await problemsOf(stateDir), [
      CUT_OFF_PROBLEM,
      { line: 4, message: 'line 4 is a "history-restarted" entry with missing or malformed details' },
    ]);
  });
}

test('a log that begins with a restart is reported once: it must begin with history-started', async (t) => {
  const { stateDir, file, lines } = await restartLog(t);
  await writeLines(file, lines.slice(3));
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 1, message: 'line 1 is a "history-restarted" entry, but a log must begin with "history-started"' },
  ]);
});

test('a log copied from another project is reported on its first line', async (t) => {
  const stateDir = await tempDir(t);
  await appendEvent(stateDir, OTHER_PROJECT, EVENT, at);
  await appendEvent(stateDir, OTHER_PROJECT, EVENT, at);
  await copyFile(historyPath(stateDir, OTHER_PROJECT), historyPath(stateDir, PROJECT));
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 1, message: 'line 1 belongs to the log for "/projects/other", not "/projects/demo"' },
  ]);
});

test('a restart for another project is reported', async (t) => {
  const { stateDir, file, lines } = await restartLog(t);
  lines[3] = resealedData(lines[3] ?? '', setTo('projectDir', OTHER_PROJECT));
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    CUT_OFF_PROBLEM,
    { line: 4, message: 'line 4 belongs to the log for "/projects/other", not "/projects/demo"' },
  ]);
});

test('a project path from the log is quoted, with terminal codes made visible', async (t) => {
  const { stateDir, file, lines } = await logOf(t, 1);
  await writeLines(file, [resealedData(lines[0] ?? '', setTo('projectDir', '/projects/\u001b[2J\u009bother'))]);
  assert.deepEqual(await problemsOf(stateDir), [
    { line: 1, message: 'line 1 belongs to the log for "/projects/\\u001b[2J\\u009bother", not "/projects/demo"' },
  ]);
});

/** Start details a start written by `appendEvent` never has. */
const MALFORMED_START_DATA: [string, DataChange][] = [
  ['no projectDir', without('projectDir')],
  ['a projectDir that is not text', setTo('projectDir', 5)],
  ['an extra key', setTo('extra', true)],
];

for (const [name, change] of MALFORMED_START_DATA) {
  test(`a start entry with ${name} is reported`, async (t) => {
    const { stateDir, file, lines } = await logOf(t, 1);
    await writeLines(file, [resealedData(lines[0] ?? '', change)]);
    assert.deepEqual(await problemsOf(stateDir), [
      { line: 1, message: 'line 1 is a "history-started" entry with missing or malformed details' },
    ]);
  });
}

test('a restart with several faults is reported once, for the first fault in a fixed order', async (t) => {
  const { stateDir, file, lines } = await restartLog(t);
  const restart = lines[3] ?? '';
  const faults: { add: (text: string) => string; message: string }[] = [
    {
      add: (text) => resealedData(text, setTo('extra', true)),
      message: 'line 4 is a "history-restarted" entry with missing or malformed details',
    },
    {
      add: (text) => resealedData(text, setTo('projectDir', OTHER_PROJECT)),
      message: 'line 4 belongs to the log for "/projects/other", not "/projects/demo"',
    },
    {
      add: (text) => resealed(text, { seq: 9 }),
      message: 'line 4 restarts the log, but is numbered 9, not 3, so lines before it were added or removed',
    },
    {
      add: (text) => resealed(text, { prev: hashOf(lines[1] ?? '') }),
      message: 'line 4 restarts the log, but links to an earlier entry',
    },
    {
      add: (text) => resealedData(text, setTo('damagedLine', 1)),
      message: 'line 4 says line 1 was damaged, but it follows line 3',
    },
  ];
  lines[2] = '{"cut off, then changed';
  // Each pass leaves out one more fault from the front, so the one now first is what is reported.
  for (const [index, { message }] of faults.entries()) {
    const faulty = faults.slice(index).reduce((text, fault) => fault.add(text), restart);
    await writeLines(file, [...lines.slice(0, 3), faulty]);
    assert.deepEqual(await problemsOf(stateDir), [CUT_OFF_PROBLEM, { line: 4, message }], `pass ${index + 1}`);
  }
  await writeLines(file, lines);
  assert.deepEqual(await problemsOf(stateDir), [
    CUT_OFF_PROBLEM,
    {
      line: 4,
      message: 'line 4 records different text for the damaged line 3, so line 3 was changed after line 4 was written',
    },
  ]);
});
