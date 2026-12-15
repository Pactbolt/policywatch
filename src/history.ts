import { appendFile, lstat, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { canonicalJson, isMissingFile, messageOf, PolicywatchError, sha256 } from './baseline.js';
import { escapeForTerminal } from './diff.js';

/** The history log can't be read or written. */
export class HistoryFileError extends PolicywatchError {}

/** Another writer held the log's lock for longer than the timeout. */
export class HistoryLockError extends PolicywatchError {}

/** Every kind of event the log records. The log writes the `history-*` ones itself. */
export const EVENT_TYPES = [
  'history-started',
  'history-restarted',
  'baseline-saved',
  'baseline-loaded',
  'baseline-tampered',
  'settings-checked',
  'settings-restored',
  'secrets-removed',
  'watch-started',
  'watch-stopped',
] as const;

export type HistoryEventType = (typeof EVENT_TYPES)[number];

const HashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * One line of a project's history log. `seq` counts entries from 0, `prev` is
 * the hash of the entry before (null for the first), and `hash` seals the
 * entry. Editing, removing or reordering entries therefore breaks the chain.
 */
export const HistoryEntrySchema = z.strictObject({
  v: z.literal(1),
  seq: z.number().int().nonnegative(),
  /** When it was written, by the local clock, in UTC. Order comes from `seq`, not from this. */
  at: z.iso.datetime({ offset: true }),
  type: z.enum(EVENT_TYPES),
  data: z.record(z.string(), z.unknown()),
  prev: HashSchema.nullable(),
  hash: HashSchema,
});

export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

/** An event for `appendEvent` to record. */
export interface HistoryEvent {
  type: Exclude<HistoryEventType, 'history-started' | 'history-restarted'>;
  /** Stored as JSON, so values JSON can't hold, such as undefined, are dropped. */
  data: Record<string, unknown>;
}

export interface AppendOptions {
  /** The clock for `at`. Defaults to the system clock. */
  now?: () => Date;
  /** Timings for the lock. The defaults suit normal use; tests shorten them. */
  lock?: LockOptions;
}

export interface LockOptions {
  /** How long to wait for another writer's lock before giving up. */
  timeoutMs?: number;
  /** How old a lock must be to count as abandoned by a writer that crashed. */
  staleMs?: number;
  /** How long to wait between attempts to take the lock. */
  retryMs?: number;
}

// A writer holds the lock for a few milliseconds, so one this old was left by a writer that crashed.
const LOCK_STALE_MS = 5_000;
// Longer than LOCK_STALE_MS, so an abandoned lock is cleared before a waiting writer gives up.
const LOCK_TIMEOUT_MS = 8_000;
const LOCK_RETRY_MS = 25;

/** Each project's log is named by the same hash of its path as its baseline. */
export function historyPath(stateDir: string, project: string): string {
  return path.join(stateDir, 'history', `${sha256(project)}.jsonl`);
}

/** SHA-256 of an entry as sorted-key JSON, without its hash. */
export function hashEntry(entry: Omit<HistoryEntry, 'hash'>): string {
  return sha256(canonicalJson(entry));
}

/**
 * Adds an event to the end of a project's history log, chained to the last
 * entry. The first event for a project starts the log with a `history-started`
 * entry. If the last line is damaged, for example cut off by a crash, it is
 * kept, and a `history-restarted` entry starts a new chain after it, saying
 * which line and why, so the break stays visible. Lines already in the log are
 * never changed, and a lock stops two writers from appending at once.
 * `project` is the resolved project path, as stored in the baseline.
 */
export async function appendEvent(
  stateDir: string,
  project: string,
  event: HistoryEvent,
  options: AppendOptions = {},
): Promise<HistoryEntry> {
  const file = historyPath(stateDir, project);
  const at = (options.now ?? (() => new Date()))().toISOString();
  return withLock(file, options.lock ?? {}, () => appendLocked(file, project, event, at));
}

async function appendLocked(
  file: string,
  project: string,
  event: HistoryEvent,
  at: string,
): Promise<HistoryEntry> {
  const end = await readLogEnd(file);
  const previous = end.kind === 'entry' ? end.last : openingEntry(end, project, at);
  const entry = seal({
    v: 1,
    seq: previous.seq + 1,
    at,
    type: event.type,
    data: asStoredJson(event.data),
    prev: previous.hash,
  });
  const entries = end.kind === 'entry' ? [entry] : [previous, entry];
  await writeEntries(file, entries, end.kind !== 'new' && end.missingNewline);
  return entry;
}

/**
 * Runs `work` while holding the log's lock: a file next to the log, created
 * only if it doesn't exist. Two writers therefore never read the same last
 * entry and split the chain in two.
 */
async function withLock<T>(file: string, options: LockOptions, work: () => Promise<T>): Promise<T> {
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new HistoryFileError(`Could not write ${file}: ${messageOf(error)}`, { cause: error });
  }
  const lock = `${file}.lock`;
  await acquireLock(file, lock, options);
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

async function acquireLock(file: string, lock: string, options: LockOptions): Promise<void> {
  const { timeoutMs = LOCK_TIMEOUT_MS, staleMs = LOCK_STALE_MS, retryMs = LOCK_RETRY_MS } = options;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await createLock(file, lock)) {
      return;
    }
    const age = await ageOf(lock);
    if (age !== undefined && age > staleMs) {
      // Its writer crashed. If two writers clear it at the same instant, both
      // may append and split the chain; checking the log will report that.
      await removeAbandonedLock(lock);
      continue;
    }
    // Every other way round the loop waits and checks the deadline, so nothing
    // at the lock's path can keep a writer spinning.
    if (Date.now() >= deadline) {
      throw new HistoryLockError(
        `Timed out after ${timeoutMs} ms waiting for another policywatch process to finish ` +
          `writing ${file}. If no policywatch command is running, delete ${lock}.`,
      );
    }
    await delay(retryMs);
  }
}

/** Takes the lock if no one holds it. False if another writer does. */
async function createLock(file: string, lock: string): Promise<boolean> {
  try {
    await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      return false;
    }
    throw new HistoryFileError(`Could not write ${file}: ${messageOf(error)}`, { cause: error });
  }
}

async function removeAbandonedLock(lock: string): Promise<void> {
  try {
    await rm(lock, { force: true });
  } catch (error) {
    throw new HistoryFileError(`Could not remove the abandoned lock ${lock}: ${messageOf(error)}`, {
      cause: error,
    });
  }
}

/**
 * How long ago the lock was taken, or undefined if it is gone. Looks at the
 * lock itself, not what it may link to: creating the lock fails on any
 * symlink, even a dangling one, so its age must be read the same way.
 */
async function ageOf(lock: string): Promise<number | undefined> {
  try {
    return Date.now() - (await lstat(lock)).mtimeMs;
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw new HistoryFileError(`Could not read ${lock}: ${messageOf(error)}`, { cause: error });
  }
}

/** What appending needs to know about the end of the log. */
type LogEnd =
  | { kind: 'new' }
  | { kind: 'entry'; last: HistoryEntry; missingNewline: boolean }
  | DamagedEnd;

/** A log whose last line, line `lineCount`, can't be chained to. */
interface DamagedEnd {
  kind: 'damaged';
  lineCount: number;
  text: string;
  problem: string;
  missingNewline: boolean;
}

async function readLogEnd(file: string): Promise<LogEnd> {
  const text = await readLogText(file);
  if (text === undefined || text === '') {
    return { kind: 'new' };
  }
  const missingNewline = !text.endsWith('\n');
  const lines = splitLines(text);
  const lastLine = lines.at(-1) ?? '';
  const parsed = parseEntry(lastLine);
  if ('problem' in parsed) {
    return {
      kind: 'damaged',
      lineCount: lines.length,
      text: lastLine,
      problem: parsed.problem,
      missingNewline,
    };
  }
  return { kind: 'entry', last: parsed.entry, missingNewline };
}

/**
 * The entry that begins a chain: `history-started` for a new log, or
 * `history-restarted` after a damaged last line. A restart is numbered by its
 * position in the file, and records the damaged line's hash, so a later swap of
 * that line can be spotted.
 */
function openingEntry(end: { kind: 'new' } | DamagedEnd, project: string, at: string): HistoryEntry {
  if (end.kind === 'new') {
    return seal({ v: 1, seq: 0, at, type: 'history-started', data: { projectDir: project }, prev: null });
  }
  return seal({
    v: 1,
    seq: end.lineCount,
    at,
    type: 'history-restarted',
    data: {
      projectDir: project,
      damagedLine: end.lineCount,
      problem: end.problem,
      damagedLineHash: sha256(end.text),
    },
    prev: null,
  });
}

/** The log's text, or undefined if there is no log. */
async function readLogText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw new HistoryFileError(`Could not read ${file}: ${messageOf(error)}`, { cause: error });
  }
}

/** The log's lines, without their newlines. A last line missing its newline still counts. */
function splitLines(text: string): string[] {
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
}

/** A break in a history log: its 1-based line number, and what is wrong there. */
export interface HistoryProblem {
  line: number;
  message: string;
}

/** What checking a history log found. An intact log has no problems. */
export interface HistoryCheck {
  /** Every entry that could be read, in file order. */
  entries: HistoryEntry[];
  /** Every break in the log, in file order, each reported once. */
  problems: HistoryProblem[];
}

export interface CheckOptions {
  /** Timings for the lock, as for `appendEvent`. */
  lock?: LockOptions;
}

/**
 * Reads a project's whole history log and reports every break in its chain:
 * damaged lines, entries removed, added, moved or renumbered, and start or
 * restart entries that don't fit their place or the project. It can't tell
 * when entries were removed from the end, or when the whole log was rewritten
 * with a valid chain: that needs the last hash kept somewhere else. Reads under
 * the lock, so an entry being written is never mistaken for damage.
 */
export async function checkHistory(
  stateDir: string,
  project: string,
  options: CheckOptions = {},
): Promise<HistoryCheck> {
  const file = historyPath(stateDir, project);
  // With no log there is nothing to read, and taking the lock would create its folder.
  if (!(await logExists(file))) {
    return { entries: [], problems: [] };
  }
  const text = await withLock(file, options.lock ?? {}, () => readLogText(file));
  return checkLines(text === undefined || text === '' ? [] : splitLines(text), project);
}

async function logExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (isMissingFile(error)) {
      return false;
    }
    throw new HistoryFileError(`Could not read ${file}: ${messageOf(error)}`, { cause: error });
  }
}

/** What comes before the line being checked: a readable entry, a damaged line, or nothing. */
type Before = { entry: HistoryEntry; line: number } | 'damaged' | 'none';

/** What checking one entry needs to know about the whole log. */
interface LogContext {
  project: string;
  lines: string[];
  /** The line each readable entry is on, by its hash, so a broken link can say where it really leads. */
  lineOfHash: Map<string, number>;
}

/** What a `history-started` entry records. */
const StartDataSchema = z.strictObject({ projectDir: z.string() });

/** What a `history-restarted` entry records about the damaged line before it. */
const RestartDataSchema = z.strictObject({
  projectDir: z.string(),
  damagedLine: z.number().int().positive(),
  problem: z.string(),
  damagedLineHash: HashSchema,
});

function checkLines(lines: string[], project: string): HistoryCheck {
  const parsed = lines.map(parseEntry);
  const log: LogContext = { project, lines, lineOfHash: new Map() };
  for (const [index, result] of parsed.entries()) {
    if ('entry' in result) {
      log.lineOfHash.set(result.entry.hash, index + 1);
    }
  }
  const entries: HistoryEntry[] = [];
  const problems: HistoryProblem[] = [];
  let before: Before = 'none';
  for (const [index, result] of parsed.entries()) {
    const line = index + 1;
    if ('problem' in result) {
      problems.push({ line, message: `line ${line} ${result.problem}` });
      before = 'damaged';
      continue;
    }
    const message = chainProblem(result.entry, line, before, log);
    if (message !== undefined) {
      problems.push({ line, message });
    }
    entries.push(result.entry);
    // Later lines are checked against this one, so each break is reported once.
    before = { entry: result.entry, line };
  }
  return { entries, problems };
}

/** What is wrong with how an entry continues the log, if anything. */
function chainProblem(entry: HistoryEntry, line: number, before: Before, log: LogContext): string | undefined {
  if (entry.type === 'history-started') {
    return startProblem(entry, line, before, log.project);
  }
  if (before === 'none') {
    return `line 1 is a "${entry.type}" entry, but a log must begin with "history-started"`;
  }
  if (entry.type === 'history-restarted') {
    return restartProblem(entry, line, before, log);
  }
  if (before === 'damaged') {
    // A crash only damages the last line, and the next write restarts after it.
    return (
      `line ${line} follows the damaged line ${line - 1} without a restart, ` +
      `so line ${line - 1} was changed after line ${line} was written`
    );
  }
  if (entry.prev === null) {
    return `line ${line} begins a new chain, but only "history-started" and "history-restarted" may`;
  }
  if (entry.prev !== before.entry.hash) {
    const from = log.lineOfHash.get(entry.prev);
    return from === undefined
      ? `line ${line} continues from an entry that is missing`
      : `line ${line} continues from line ${from}, not line ${before.line}: ` +
          'two writers appended at once, or lines were moved';
  }
  if (entry.seq !== before.entry.seq + 1) {
    return `line ${line} is numbered ${entry.seq}, but the entry before it is numbered ${before.entry.seq}`;
  }
  return undefined;
}

function startProblem(entry: HistoryEntry, line: number, before: Before, project: string): string | undefined {
  if (before !== 'none') {
    return `line ${line} starts a new log in the middle of this one`;
  }
  const details = openingDetails(entry, line, StartDataSchema, project);
  if ('problem' in details) {
    return details.problem;
  }
  if (entry.seq !== 0) {
    return `line 1 starts the log, but is numbered ${entry.seq}, not 0`;
  }
  return entry.prev === null ? undefined : 'line 1 starts the log, but links to an earlier entry';
}

/**
 * `appendEvent` writes a restart only straight after a damaged last line,
 * numbered by its position and recording that line's hash. A restart that
 * doesn't fit means lines before it were changed, added or removed. Which
 * problem a broken restart reports first is fixed, so the same log always
 * reads the same way.
 */
function restartProblem(
  entry: HistoryEntry,
  line: number,
  before: Exclude<Before, 'none'>,
  log: LogContext,
): string | undefined {
  const details = openingDetails(entry, line, RestartDataSchema, log.project);
  if ('problem' in details) {
    return details.problem;
  }
  const { damagedLine, damagedLineHash } = details.data;
  const previous = line - 1;
  if (entry.seq !== previous) {
    return (
      `line ${line} restarts the log, but is numbered ${entry.seq}, not ${previous}, ` +
      'so lines before it were added or removed'
    );
  }
  if (entry.prev !== null) {
    return `line ${line} restarts the log, but links to an earlier entry`;
  }
  if (damagedLine !== previous) {
    return `line ${line} says line ${damagedLine} was damaged, but it follows line ${previous}`;
  }
  if (before !== 'damaged') {
    return `line ${line} restarts the log after line ${previous}, which isn't damaged`;
  }
  if (sha256(log.lines[previous - 1] ?? '') !== damagedLineHash) {
    return (
      `line ${line} records different text for the damaged line ${previous}, ` +
      `so line ${previous} was changed after line ${line} was written`
    );
  }
  return undefined;
}

/** A start or restart entry's details, checked against the project, or what is wrong with them. */
function openingDetails<T extends { projectDir: string }>(
  entry: HistoryEntry,
  line: number,
  schema: z.ZodType<T>,
  project: string,
): { data: T } | { problem: string } {
  const result = schema.safeParse(entry.data);
  if (!result.success) {
    return { problem: `line ${line} is a "${entry.type}" entry with missing or malformed details` };
  }
  if (result.data.projectDir !== project) {
    return {
      problem: `line ${line} belongs to the log for ${quoted(result.data.projectDir)}, not ${quoted(project)}`,
    };
  }
  return { data: result.data };
}

/** Text for a message, quoted, with anything a terminal could act on made visible. */
function quoted(text: string): string {
  return escapeForTerminal(JSON.stringify(text));
}

/** One line of the log, read and checked, or what is wrong with it. */
function parseEntry(line: string): { entry: HistoryEntry } | { problem: string } {
  if (line === '') {
    return { problem: 'is empty' };
  }
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { problem: 'is not valid JSON' };
    }
    throw error;
  }
  const result = HistoryEntrySchema.safeParse(json);
  if (!result.success) {
    return { problem: 'is not a history entry' };
  }
  // Hash the line's own JSON rather than the parsed copy, so nothing parsing changes can hide an edit.
  const { hash, ...unsealed } = json as Record<string, unknown>;
  if (sha256(canonicalJson(unsealed)) !== hash) {
    return { problem: "doesn't match its hash" };
  }
  return { entry: result.data };
}

function seal(unsealed: Omit<HistoryEntry, 'hash'>): HistoryEntry {
  return { ...unsealed, hash: hashEntry(unsealed) };
}

/** `data` as it will read back from the log, so the hash covers exactly what is written. */
function asStoredJson(data: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
}

// JSON allows these two characters unescaped, but many tools treat them as line breaks.
const LINE_SEPARATORS = /[\u{2028}\u{2029}]/gu;

/** Appends entries as one write, each on its own line, flushed to disk. Owner-only. Its folder exists. */
async function writeEntries(file: string, entries: HistoryEntry[], newlineFirst: boolean): Promise<void> {
  const lines = entries.map((entry) => {
    const json = JSON.stringify(entry).replace(
      LINE_SEPARATORS,
      (char) => `\\u${char.charCodeAt(0).toString(16)}`,
    );
    return `${json}\n`;
  });
  try {
    await appendFile(file, `${newlineFirst ? '\n' : ''}${lines.join('')}`, { mode: 0o600, flush: true });
  } catch (error) {
    throw new HistoryFileError(`Could not write ${file}: ${messageOf(error)}`, { cause: error });
  }
}
