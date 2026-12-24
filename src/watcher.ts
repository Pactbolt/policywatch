import { once } from 'node:events';
import { constants } from 'node:os';
import path from 'node:path';
import chalk from 'chalk';
import { watch, type FSWatcher } from 'chokidar';
import {
  BaselineFileError,
  BaselineMissingError,
  baselinePath,
  canonicalJson,
  PolicywatchError,
  readBaseline,
  readSettingsIfPresent,
  restoreSettings,
  saveBaseline,
  settingsPath,
  SettingsFileError,
  type Baseline,
  type RevertResult,
} from './baseline.js';
import {
  escapeForTerminal,
  findChanges,
  findDrift,
  findUnprotectedRules,
  formatDriftReport,
  type Change,
  type DriftFinding,
  type UnprotectedRule,
} from './diff.js';
import { appendEvent, type HistoryEvent } from './history.js';
import type { Permissions, Settings } from './types.js';

/**
 * What one check of the settings file against the baseline found. Ok and
 * drift results carry the permissions block exactly as read, or undefined
 * when the file or its block is missing. An ok result lists the deny and ask
 * rules the baseline doesn't protect yet.
 */
export type CheckResult =
  | { kind: 'ok'; permissions: Permissions | undefined; unprotected: UnprotectedRule[] }
  | { kind: 'drift'; permissions: Permissions | undefined; findings: DriftFinding[]; settingsDeleted: boolean }
  | { kind: 'invalid-settings'; reason: string };

/** A check result that needs the user's attention. */
export type Problem = Exclude<CheckResult, { kind: 'ok' }>;

const ACTION =
  "Action required: Run 'policywatch revert' to restore safety, " +
  "or 'policywatch accept' to acknowledge the new state.";

/** How long to wait after the last file event before checking, so a write in progress can finish. */
const SETTLE_MS = 100;

const KEY_HELP = 'Press [r] to revert, [a] to accept, [q] to quit.';
const TAMPER_KEY_HELP =
  'Press [l] to review and load the new baseline, [r] to revert, [a] to accept, [q] to quit.';
const LOAD_KEYS = 'Press [y] to load it, or any other key to keep the current baseline.';

/** What raw terminal mode delivers for Ctrl+C instead of a signal. */
const CTRL_C = '\u{3}';

/** Signals that stop `watch`: Ctrl+C without raw mode, `kill`, and its terminal closing. */
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Adds an event to a project's history log. If the log can't be written,
 * prints that `done` wasn't recorded and returns false: what happened stands.
 */
export async function recordEvent(
  stateDir: string,
  project: string,
  event: HistoryEvent,
  done: string,
): Promise<boolean> {
  try {
    await appendEvent(stateDir, project, event);
    return true;
  } catch (error) {
    if (!(error instanceof PolicywatchError)) {
      throw error;
    }
    const message = `${done}, but it couldn't be recorded in the history log: ${error.message}`;
    console.error(formatError(new PolicywatchError(message, { cause: error })));
    return false;
  }
}

/** The event for a baseline saved by `init`, `accept`, or a in watch. */
export function baselineSaved(via: 'init' | 'accept' | 'watch', permissions: Permissions): HistoryEvent {
  return { type: 'baseline-saved', data: { via, permissions } };
}

/**
 * The event for settings restored from `baseline`, by `revert` or r in watch.
 * Only the permissions block is kept: the rest of the file, or a parse error
 * quoting it, could hold secrets such as API keys in `env`.
 */
export function settingsRestored(
  via: 'revert' | 'watch',
  baseline: Baseline,
  { replaced, corruption }: RevertResult,
): HistoryEvent {
  return {
    type: 'settings-restored',
    data: { via, permissions: baseline.permissions, replaced: replaced ?? null, corrupted: corruption !== undefined },
  };
}

/**
 * The event for a check of the settings file in watch: what it found, and the
 * permissions block it read, or null when there was none. An unreadable file's
 * reason is left out, since a parse error can quote the file's text.
 */
export function settingsChecked(result: CheckResult): HistoryEvent {
  const permissions = result.kind === 'invalid-settings' ? undefined : result.permissions;
  return { type: 'settings-checked', data: { result: result.kind, permissions: permissions ?? null } };
}

/** What the baseline file on disk holds: a baseline that passes its checks, or none. */
type BaselineFile = { kind: 'valid'; baseline: Baseline } | { kind: 'missing' } | { kind: 'invalid' };

/**
 * The event for a baseline file that watch didn't write and that no longer
 * holds its baseline: the permissions in it, if it passes its checks. Why it
 * doesn't is left out, since a parse error can quote the file's text.
 */
function baselineTampered(file: BaselineFile): HistoryEvent {
  const permissions = file.kind === 'valid' ? file.baseline.permissions : null;
  return { type: 'baseline-tampered', data: { file: file.kind, permissions } };
}

/**
 * Compares the settings file with the baseline. A deleted file counts as an
 * empty one, so its deny and ask rules show as removed. A file that can't be
 * parsed is its own problem, since Claude Code may not be applying it.
 */
export async function checkSettings(baseline: Baseline, settingsFile: string): Promise<CheckResult> {
  let settings: Settings | undefined;
  try {
    settings = await readSettingsIfPresent(settingsFile);
  } catch (error) {
    if (error instanceof SettingsFileError) {
      return { kind: 'invalid-settings', reason: error.message };
    }
    throw error;
  }
  const permissions = settings?.permissions;
  const current = permissions ?? {};
  const findings = findDrift(baseline.permissions, current);
  if (findings.length === 0) {
    return { kind: 'ok', permissions, unprotected: findUnprotectedRules(baseline.permissions, current) };
  }
  return { kind: 'drift', permissions, findings, settingsDeleted: settings === undefined };
}

/**
 * Watches a project's settings against the baseline loaded now, printing an
 * alert whenever they drift or the baseline file on disk stops matching it.
 * Keeping its own copy means rewriting the baseline file can't change what is
 * checked. With nothing to alert about, it still lists any deny or ask rules
 * the baseline doesn't protect yet. Checks once at the start, then SETTLE_MS
 * after the last change to either file. Keys: r reverts, a accepts, l reviews
 * and loads a baseline file changed elsewhere, q or Ctrl+C quits.
 *
 * Records in the history log when it starts, with the baseline it loaded;
 * the permissions each check finds, unless they and the result are the same as
 * the last check's; each new state of a baseline file it didn't write; and
 * when it stops, by key or signal. If an entry can't be recorded it says so
 * and keeps watching, then exits 1, so the gap in the log isn't missed.
 */
export async function watchProject(projectDir: string, stateDir: string): Promise<FSWatcher> {
  let baseline = await readBaseline(projectDir, stateDir);
  const settingsFile = settingsPath(baseline.projectDir);
  const baselineFile = baselinePath(stateDir, baseline.projectDir);
  let baselineFileEvent = false;
  let baselineChanged = false;
  let shown: string | undefined;
  /** The baseline file `l` showed, waiting for y to load it. */
  let pending: Baseline | undefined;
  /** Set once an entry couldn't be recorded. */
  let unrecorded = false;
  let stopping = false;

  async function record(event: HistoryEvent, done: string): Promise<boolean> {
    const recorded = await recordEvent(stateDir, baseline.projectDir, event, done);
    unrecorded ||= !recorded;
    return recorded;
  }

  /** The data of the last entry of each type watch tried to record with `recordNew`, in canonical form. */
  const lastTried = new Map<HistoryEvent['type'], string>();

  /**
   * Records an event, unless its data is the same as the last one of its type:
   * key order doesn't count. One that couldn't be recorded isn't tried again
   * until something changes. Returns false if it couldn't be recorded.
   */
  async function recordNew(event: HistoryEvent, done: string): Promise<boolean> {
    const data = canonicalJson(event.data);
    if (lastTried.get(event.type) === data) {
      return true;
    }
    lastTried.set(event.type, data);
    return record(event, done);
  }

  /**
   * Checks the baseline file after it changed. If it no longer holds the
   * baseline, that stays flagged until a or y, and each new state of the file is
   * recorded. Once the file holds the baseline again, the same change is new.
   * Returns false if it couldn't be recorded.
   */
  async function checkBaselineFile(): Promise<boolean> {
    const file = await readBaselineFile(stateDir, baseline.projectDir);
    if (holds(file, baseline)) {
      lastTried.delete('baseline-tampered');
      return true;
    }
    baselineChanged = true;
    return recordNew(baselineTampered(file), 'A change to the baseline file was noticed');
  }

  /**
   * Prints the current state if it changed. A new alert clears the screen,
   * unless what is on it must stay: a key action's messages, or an error.
   */
  async function report(keepScreen = false): Promise<void> {
    let fileRecorded = true;
    if (baselineFileEvent) {
      baselineFileEvent = false;
      fileRecorded = await checkBaselineFile();
    }
    const result = await checkSettings(baseline, settingsFile);
    // Recorded even when the screen stays the same, as for a removed allow rule.
    const checkRecorded = await recordNew(settingsChecked(result), 'The settings were checked');
    const alerts = [
      ...(baselineChanged ? [formatTamperAlert(baselineFile)] : []),
      ...(result.kind === 'ok' ? [] : [formatAlert(result)]),
    ];
    const text =
      alerts.length > 0
        ? [...alerts, chalk.bold(baselineChanged ? TAMPER_KEY_HELP : KEY_HELP)].join('\n\n')
        : formatNoAlert(baseline.projectDir, result.kind === 'ok' ? result.unprotected : []);
    if (text === shown) {
      return;
    }
    shown = text;
    // This replaces any load prompt on screen, so a y would no longer apply.
    pending = undefined;
    if (alerts.length > 0 && !keepScreen && fileRecorded && checkRecorded) {
      console.clear();
    }
    console.log(text);
  }

  /** r restores the settings from the baseline in memory, which a tampered baseline file can't affect. */
  async function revert(): Promise<void> {
    const result = await restoreSettings(baseline);
    if (result.corruption !== undefined) {
      console.error(formatCorruptionWarning(settingsFile, result.corruption));
    }
    console.log(chalk.green('✔ Restored the baseline permissions.'));
    await record(settingsRestored('watch', baseline, result), 'The permissions were restored');
  }

  /** a approves the current settings: it lists the changes, saves them, and makes them the baseline in memory too. */
  async function accept(): Promise<void> {
    const permissions = (await readSettingsIfPresent(settingsFile))?.permissions ?? {};
    printApprovedChanges(findChanges(baseline.permissions, permissions));
    ({ baseline } = await saveBaseline(stateDir, baseline.projectDir, permissions));
    baselineChanged = false;
    console.log(chalk.green('✔ Baseline updated.'));
    warnIfNothingToProtect(permissions);
    await record(baselineSaved('watch', permissions), 'The baseline was saved');
  }

  /** l shows what loading the changed baseline file would change, if it passes its checks. */
  async function offerLoad(): Promise<void> {
    const candidate = await readBaseline(baseline.projectDir, stateDir);
    console.log(formatLoadPrompt(findChanges(baseline.permissions, candidate.permissions)));
    pending = candidate;
  }

  /** After l: loads the baseline it showed, or keeps the current one when `candidate` is undefined. */
  async function finishLoad(candidate: Baseline | undefined): Promise<void> {
    pending = undefined;
    if (candidate === undefined) {
      console.log('Kept the current baseline.');
      return;
    }
    baseline = candidate;
    // If the file changed again after l, it no longer holds what was loaded, so it stays flagged.
    baselineChanged = !holds(await readBaselineFile(stateDir, baseline.projectDir), baseline);
    console.log(chalk.green('✔ Loaded the new baseline.'));
    await record(
      { type: 'baseline-loaded', data: { permissions: candidate.permissions } },
      'The baseline was loaded',
    );
  }

  /** What a key does now, if anything. After l, y loads and any other key keeps. */
  function actionFor(key: string): (() => Promise<void>) | undefined {
    if (pending !== undefined) {
      const candidate = pending;
      return () => finishLoad(key === 'y' ? candidate : undefined);
    }
    switch (key) {
      case 'r':
        return revert;
      case 'a':
        return accept;
      case 'l':
        return baselineChanged ? offerLoad : undefined;
      default:
        return undefined;
    }
  }

  async function act(key: string): Promise<void> {
    const action = actionFor(key);
    if (action === undefined) {
      return;
    }
    const status = shown;
    console.clear();
    shown = undefined;
    try {
      await action();
    } catch (error) {
      if (!(error instanceof PolicywatchError)) {
        throw error;
      }
      console.error(formatError(error));
    }
    if (pending === undefined) {
      await report(true);
    } else {
      // The load prompt stays until a key, or until a change makes report print something new.
      shown = status;
    }
  }

  // Watch from the project folder down, ignoring everything but these paths, so
  // a file, or the whole .claude folder, deleted and created again is still seen.
  const baselinesDir = path.dirname(baselineFile);
  const watched = new Set([
    baseline.projectDir,
    path.dirname(settingsFile),
    settingsFile,
    baselinesDir,
    baselineFile,
  ]);
  const watcher = watch([baseline.projectDir, baselinesDir], {
    ignoreInitial: true,
    depth: 1,
    // Polling compares each path with how it was when watching began. Native watching on macOS
    // shares one FSEvents stream that restarts as each folder is added and misses what changes
    // before it is running again, even after "Settings match" is printed.
    backend: 'polling',
    ignored: (candidate: string) => !watched.has(candidate),
  });
  await once(watcher, 'ready');

  const started = await record(
    { type: 'watch-started', data: { permissions: baseline.permissions } },
    'Watching started',
  );
  let checks = report(!started);
  let timer: NodeJS.Timeout | undefined;
  watcher.on('all', (_event, changedPath) => {
    if (stopping || (changedPath !== settingsFile && changedPath !== baselineFile)) {
      return;
    }
    if (changedPath === baselineFile) {
      baselineFileEvent = true;
    }
    clearTimeout(timer);
    // Checks and key actions run one at a time. A failure there is a bug: its
    // rejection goes unhandled and stops the process rather than leaving it
    // watching blind.
    timer = setTimeout(() => {
      checks = checks.then(() => report());
    }, SETTLE_MS);
  });
  const stopKeys = listenForKeys((key) => {
    if (key === 'q' || key === CTRL_C) {
      stop(key === 'q' ? 'q' : 'ctrl-c');
      return;
    }
    checks = checks.then(() => act(key));
  });

  /**
   * Stops after any check or action under way, recording why. A signal exits
   * with the usual 128 + its number; otherwise watch exits 1 if an entry went
   * unrecorded. A second signal while stopping ends the process at once.
   */
  function stop(by: string, signal?: (typeof STOP_SIGNALS)[number]): void {
    stopping = true;
    clearTimeout(timer);
    stopKeys();
    for (const name of STOP_SIGNALS) {
      process.off(name, onSignal);
    }
    checks = checks.then(async () => {
      await record({ type: 'watch-stopped', data: { by } }, 'Watching stopped');
      await watcher.close();
      process.exitCode = signal === undefined ? (unrecorded ? 1 : 0) : 128 + constants.signals[signal];
    });
  }
  function onSignal(signal: (typeof STOP_SIGNALS)[number]): void {
    stop(signal, signal);
  }
  for (const name of STOP_SIGNALS) {
    process.once(name, onSignal);
  }

  await checks;
  return watcher;
}

/** Reads a project's baseline file, saying why it holds no valid baseline instead of throwing. */
async function readBaselineFile(stateDir: string, projectDir: string): Promise<BaselineFile> {
  try {
    return { kind: 'valid', baseline: await readBaseline(projectDir, stateDir) };
  } catch (error) {
    if (error instanceof BaselineMissingError) {
      return { kind: 'missing' };
    }
    if (error instanceof BaselineFileError) {
      return { kind: 'invalid' };
    }
    throw error;
  }
}

/** Whether the baseline file holds `baseline`. */
function holds(file: BaselineFile, baseline: Baseline): boolean {
  return file.kind === 'valid' && file.baseline.hash === baseline.hash;
}

/** Calls `onKey` with each key typed on stdin. Returns a function that stops listening. */
function listenForKeys(onKey: (key: string) => void): () => void {
  const { stdin } = process;
  if (stdin.isTTY) {
    stdin.setRawMode(true);
  }
  stdin.setEncoding('utf8');
  const onData = (chunk: string): void => {
    for (const key of chunk) {
      onKey(key.toLowerCase());
    }
  };
  stdin.on('data', onData);
  return () => {
    stdin.off('data', onData);
    if (stdin.isTTY) {
      stdin.setRawMode(false);
    }
    // pause() isn't enough: the stream reads ahead again, and an open stdin
    // would keep the process running after q.
    stdin.destroy();
  };
}

/**
 * Lists the changes `accept` is approving, or says there are none, or no valid
 * baseline to compare with. None doesn't mean the rules are the same: a removed
 * `allow` rule, say, needs no approval, so it isn't among the changes.
 */
export function printApprovedChanges(changes: Change[] | undefined): void {
  if (changes === undefined) {
    console.log(
      chalk.yellow('No valid baseline to compare with, so there are no changes to show.'),
    );
  } else if (changes.length > 0) {
    console.log(chalk.yellow('Approving these changes:'));
    console.log(formatDriftReport(changes));
  } else {
    console.log('Nothing to approve: the settings are no looser than the baseline.');
  }
}

/** Without deny or ask rules in the baseline, no rule can ever be reported as removed. */
export function warnIfNothingToProtect(permissions: Permissions): void {
  const { deny = [], ask = [] } = permissions;
  if (deny.length === 0 && ask.length === 0) {
    console.error(
      chalk.yellow(
        '⚠ This baseline has no deny or ask rules, so there are none to protect from removal. ' +
          "To protect some, add them to .claude/settings.local.json and run 'policywatch accept'.",
      ),
    );
  }
}

/** The warning for a settings file that revert had to replace whole. */
export function formatCorruptionWarning(settingsFile: string, corruption: string): string {
  return chalk.red(
    `⚠ ${settingsFile} was corrupted (${escapeForTerminal(corruption)}), so it was ` +
      "replaced with only the baseline's permissions. Any other settings it held are gone.",
  );
}

/** An expected error, ready to print. Messages can quote file contents, so they are escaped. */
export function formatError(error: PolicywatchError): string {
  return chalk.red(`policywatch: ${error.message.split('\n').map(escapeForTerminal).join('\n')}`);
}

/** The red alert for a problem, ready to print. */
export function formatAlert(problem: Problem): string {
  return [
    banner('Policy Drift Detected'),
    '',
    chalk.red(summary(problem)),
    ...details(problem),
    '',
    chalk.red.bold(ACTION),
  ].join('\n');
}

/** What `watch` shows when there is nothing to alert about. */
function formatNoAlert(projectDir: string, unprotected: readonly UnprotectedRule[]): string {
  if (unprotected.length > 0) {
    return formatUnprotectedNotice(unprotected);
  }
  return chalk.green(
    `✔ Settings match the baseline for ${projectDir}. Watching for changes; press q to quit.`,
  );
}

/** The yellow notice for deny or ask rules the baseline doesn't protect yet. */
export function formatUnprotectedNotice(rules: readonly UnprotectedRule[]): string {
  return [
    chalk.yellow("⚠ These rules aren't in the baseline, so removing them won't raise an alert:"),
    formatDriftReport(rules),
    chalk.yellow('Press [a] to add them to the baseline, or [q] to quit.'),
  ].join('\n');
}

/** What loading the baseline file on disk would change, and how to confirm it. */
export function formatLoadPrompt(changes: readonly Change[]): string {
  const lines =
    changes.length > 0
      ? [
          chalk.yellow('Loading the baseline file from disk would make these changes:'),
          formatDriftReport(changes),
          chalk.yellow('Only load it if you made these changes yourself.'),
        ]
      : [chalk.yellow('Loading the baseline file from disk changes none of the rules policywatch checks.')];
  return [...lines, chalk.bold(LOAD_KEYS)].join('\n');
}

/** The red alert for a baseline file that changed on disk while `watch` was running. */
export function formatTamperAlert(baselineFile: string): string {
  return [
    banner('Baseline file tampered with on disk'),
    '',
    chalk.red(`${baselineFile} changed while policywatch was watching.`),
    chalk.red('policywatch is still checking against the baseline it already had.'),
    '',
    chalk.red.bold(
      "If you ran 'policywatch accept', press [l] to review the new baseline and load it. " +
        "If you didn't, find out what changed it before you trust it.",
    ),
  ].join('\n');
}

function banner(title: string): string {
  return chalk.bgRed.white.bold(` 🚨 [policywatch] SECURITY ALERT: ${title} `);
}

function summary(problem: Problem): string {
  switch (problem.kind) {
    case 'drift':
      return problem.settingsDeleted
        ? '.claude/settings.local.json was deleted, removing these rules:'
        : 'Permission rules changed since your baseline was saved:';
    case 'invalid-settings':
      return ".claude/settings.local.json can't be read, so Claude Code may not be applying its rules:";
  }
}

function details(problem: Problem): string[] {
  if (problem.kind === 'drift') {
    return formatDriftReport(problem.findings).split('\n');
  }
  return problem.reason.split('\n').map((line) => `  ${escapeForTerminal(line)}`);
}
