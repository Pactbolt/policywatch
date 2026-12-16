import { escapeForTerminal } from './diff.js';
import type { BaselineRemoval, SettingsRemoval } from './secretRemoval.js';

/** What `scan --remove` did, for its report. */
export interface RemovalDone {
  settings: SettingsRemoval;
  baseline: BaselineRemoval;
  /** The project's history log. */
  log: string;
  /** How many of the log's entries still hold copies of the rules removed. */
  copies: number;
}

/**
 * What `scan --remove` did, as text: what left the settings file and the
 * baseline, a baseline it couldn't check, the copies the history log keeps, and
 * a reminder to rotate the secrets. Never a rule. Paths and reasons are
 * escaped, so they can't act on the terminal.
 */
export function formatRemoval({ settings, baseline, log, copies }: RemovalDone): string {
  const removedAny = settings.removed.length > 0 || baseline.result === 'updated';
  return [
    settingsLine(settings),
    ...baselineLines(baseline),
    ...(copies > 0 ? [copiesLine(copies, log)] : []),
    ...(removedAny ? ['Rotate the secrets in the removed rules, so that any copy left anywhere is useless.'] : []),
  ].join('\n');
}

function settingsLine({ settingsFile, removed }: SettingsRemoval): string {
  const file = escapeForTerminal(settingsFile);
  return removed.length > 0
    ? `✔ Removed ${counted(removed.length, 'allow rule', 'allow rules')} from ${file}.`
    : `Nothing removed from ${file}: no allow rule there looks like it holds a secret.`;
}

function baselineLines(baseline: BaselineRemoval): string[] {
  switch (baseline.result) {
    case 'updated':
      return [
        `✔ Removed ${counted(baseline.removed.length, 'allow rule', 'allow rules')} from the baseline.`,
        "If 'policywatch watch' is running, press [l] there to load the new baseline.",
      ];
    case 'unchecked': {
      // A reason may run over several lines. Each is escaped on its own, so the breaks stay.
      const [first = '', ...rest] = baseline.reason.split('\n').map(escapeForTerminal);
      return [
        `⚠ Could not check the baseline, so it was left as it was: ${first}`,
        ...rest,
        "Run 'policywatch accept' to replace it with the settings as they are now.",
      ];
    }
    case 'none':
    case 'unchanged':
      return [];
  }
}

/** The log keeps its copies, since removing them would break its chain. */
function copiesLine(copies: number, log: string): string {
  return (
    `The history log still holds copies of the removed rules in ${counted(copies, 'entry', 'entries')}. ` +
    `It is only on this machine: deleting ${escapeForTerminal(log)} removes them, along with this project's history.`
  );
}

function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
