import { z } from 'zod';
import { comparePermissions, escapeForTerminal, formatDriftReport } from './diff.js';
import type { HistoryCheck, HistoryEntry } from './history.js';
import { PermissionsSchema, type Permissions } from './types.js';

const RuleCount = z.number().int().nonnegative();

/**
 * Each kind of entry, with the details it must hold to be shown. These come
 * from a file, so they are checked rather than trusted. Details a later
 * version adds are ignored.
 */
const EventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('history-started'), data: z.object({}) }),
  z.object({ type: z.literal('history-restarted'), data: z.object({ damagedLine: z.number().int().positive() }) }),
  z.object({
    type: z.literal('baseline-saved'),
    data: z.object({ via: z.enum(['init', 'accept', 'watch']), permissions: PermissionsSchema }),
  }),
  z.object({ type: z.literal('baseline-loaded'), data: z.object({ permissions: PermissionsSchema }) }),
  z.object({
    type: z.literal('baseline-tampered'),
    data: z.object({ file: z.enum(['valid', 'missing', 'invalid']), permissions: PermissionsSchema.nullable() }),
  }),
  z.object({
    type: z.literal('settings-checked'),
    data: z.object({ result: z.enum(['ok', 'drift', 'invalid-settings']), permissions: PermissionsSchema.nullable() }),
  }),
  z.object({
    type: z.literal('settings-restored'),
    data: z.object({ via: z.enum(['revert', 'watch']), permissions: PermissionsSchema, corrupted: z.boolean() }),
  }),
  z.object({
    type: z.literal('secrets-removed'),
    // How many rules left the settings file, its permissions after, and what happened to the baseline.
    data: z.object({
      removed: RuleCount,
      permissions: PermissionsSchema.nullable(),
      baseline: z.discriminatedUnion('result', [
        z.object({ result: z.enum(['none', 'unchecked', 'unchanged']) }),
        z.object({ result: z.literal('updated'), removed: RuleCount, permissions: PermissionsSchema }),
      ]),
    }),
  }),
  z.object({ type: z.literal('watch-started'), data: z.object({ permissions: PermissionsSchema }) }),
  z.object({
    type: z.literal('watch-stopped'),
    data: z.object({ by: z.enum(['q', 'ctrl-c', 'SIGINT', 'SIGTERM', 'SIGHUP']) }),
  }),
]);

type Event = z.infer<typeof EventSchema>;

/**
 * A project's history as text: a heading, then one line per entry in the
 * log's order, oldest first, with its time in `timeZone` (the system's by
 * default) and what happened. Under each entry that shows the settings file's
 * permissions, it lists what changed in them since the last entry that did,
 * so the first lists every rule. An entry whose details don't fit its type
 * says so instead, and shows no changes.
 */
export function formatHistory(project: string, entries: readonly HistoryEntry[], timeZone?: string): string {
  const where = escapeForTerminal(project);
  if (entries.length === 0) {
    return `No history recorded for ${where} yet.`;
  }
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  });
  // The settings file's permissions as the entries so far show them: none before the first.
  let settings: Permissions = {};
  const lines = entries.flatMap((entry) => {
    const event = parseEvent(entry);
    const line = `${formatTime(clock, entry.at)}  ${event === undefined ? malformed(entry) : describe(event)}`;
    const shown = event === undefined ? undefined : settingsShown(event);
    if (shown === undefined) {
      return [line];
    }
    const changes = comparePermissions(settings, shown);
    settings = shown;
    if (changes.length === 0) {
      return [line];
    }
    return [line, ...formatDriftReport(changes).split('\n').map((change) => `    ${change}`)];
  });
  return [`History for ${where}`, '', ...lines].join('\n');
}

/**
 * The settings file's permissions an entry shows: what a baseline was saved
 * from, what a restore wrote, what a check read, or what a removal left, where
 * a missing file or block means no rules. Undefined when the entry says nothing
 * about them.
 */
function settingsShown(event: Event): Permissions | undefined {
  switch (event.type) {
    case 'baseline-saved':
    case 'settings-restored':
      return event.data.permissions;
    case 'settings-checked':
      return event.data.result === 'invalid-settings' ? undefined : (event.data.permissions ?? {});
    case 'secrets-removed':
      return event.data.permissions ?? {};
    default:
      return undefined;
  }
}

/**
 * What is wrong with a project's history log, one message each, made safe
 * for a terminal: every break `checkHistory` found, in order, then every entry
 * whose details don't fit its type. Empty for a sound log.
 */
export function historyProblems({ entries, problems }: HistoryCheck): string[] {
  const malformed = entries
    .filter((entry) => parseEvent(entry) === undefined)
    .map((entry) => `the "${entry.type}" entry numbered ${entry.seq} has details that don't fit its type`);
  return [...problems.map(({ message }) => message), ...malformed].map(escapeForTerminal);
}

/** The problems from `historyProblems`, under a warning, ready to print after the history. */
export function formatHistoryProblems(problems: readonly string[]): string {
  return [
    '⚠ The history log has problems, so this history may be incomplete or altered:',
    ...problems.map((problem) => `- ${problem}`),
  ].join('\n');
}

/**
 * A project's history as indented JSON, for scripts: the project, every entry
 * exactly as the log stores it, and the problems from `historyProblems`.
 * Characters a terminal could act on are written as `\uXXXX` escapes, so it is
 * safe to print and still reads back as the same values.
 */
export function formatHistoryJson(project: string, check: HistoryCheck): string {
  const json = JSON.stringify({ project, entries: check.entries, problems: historyProblems(check) }, null, 2);
  // JSON already escapes line breaks inside strings, so the ones left are layout and must stay.
  return json.split('\n').map(escapeForTerminal).join('\n');
}

/** `at` on `clock`, such as `2026-12-05 05:00:00 +05:30`. */
function formatTime(clock: Intl.DateTimeFormat, at: string): string {
  const parts = clock.formatToParts(new Date(at));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  // The offset reads "GMT+05:30", or "GMT" alone in some versions of ICU when it is zero.
  const offset = part('timeZoneName').replace('GMT', '') || '+00:00';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}:${part('second')} ${offset}`;
}

/** The entry with its details checked against its type, or undefined if they don't fit. */
function parseEvent(entry: HistoryEntry): Event | undefined {
  const event = EventSchema.safeParse({ type: entry.type, data: entry.data });
  return event.success ? event.data : undefined;
}

function malformed(entry: HistoryEntry): string {
  return `A "${entry.type}" entry whose details don't fit its type`;
}

function describe(event: Event): string {
  switch (event.type) {
    case 'history-started':
      return 'History started';
    case 'history-restarted':
      return `History restarted after line ${event.data.damagedLine}, which was damaged`;
    case 'baseline-saved':
      return `Baseline saved by ${event.data.via === 'watch' ? 'a in watch' : event.data.via}`;
    case 'baseline-loaded':
      return 'Baseline loaded by l then y in watch';
    case 'baseline-tampered':
      return {
        valid: 'Baseline file changed outside policywatch',
        missing: 'Baseline file deleted outside policywatch',
        invalid: 'Baseline file changed outside policywatch, and is no longer valid',
      }[event.data.file];
    case 'settings-checked':
      return `Settings checked: ${describeCheck(event.data)}`;
    case 'settings-restored':
      return (
        `Settings restored by ${event.data.via === 'watch' ? 'r in watch' : 'revert'}` +
        (event.data.corrupted ? ', replacing a corrupted file' : '')
      );
    case 'secrets-removed':
      return `Rules that look like they hold a secret removed by scan --remove: ${describeRemoval(event.data)}`;
    case 'watch-started':
      return 'watch started';
    case 'watch-stopped':
      return `watch stopped by ${event.data.by === 'ctrl-c' ? 'Ctrl+C' : event.data.by}`;
  }
}

function describeCheck({ result, permissions }: Extract<Event, { type: 'settings-checked' }>['data']): string {
  if (result === 'invalid-settings') {
    return "the settings file can't be read";
  }
  if (permissions === null) {
    return `no permissions found, which ${result === 'ok' ? 'matches' : 'drifts from'} the baseline`;
  }
  return `they ${result === 'ok' ? 'match' : 'drift from'} the baseline`;
}

function describeRemoval({ removed, baseline }: Extract<Event, { type: 'secrets-removed' }>['data']): string {
  const fromSettings = `${removed} from the settings file`;
  switch (baseline.result) {
    case 'updated':
      return `${fromSettings}, ${baseline.removed} from the baseline`;
    case 'unchanged':
      return `${fromSettings}, 0 from the baseline`;
    case 'none':
      return `${fromSettings}; there is no baseline`;
    case 'unchecked':
      return `${fromSettings}; the baseline couldn't be checked, so it was left alone`;
  }
}
