import { escapeForTerminal } from './diff.js';
import type { FileScan } from './scan.js';
import { scanFailed } from './scanReport.js';
import type { BaselineRemoval, SettingsRemoval } from './secretRemoval.js';
import type { SecretFinding } from './settingsSecrets.js';

/** What `scan --remove` did, for its report. */
export interface RemovalDone {
  settings: SettingsRemoval;
  baseline: BaselineRemoval;
  /** The project's history log. */
  log: string;
  /** How many of the log's entries still hold copies of the rules removed. */
  copies: number;
  /** How many possible secrets the scan found that `scan --remove` leaves alone. */
  left: number;
}

/**
 * What `scan --remove` did, as text: what left the settings file and the
 * baseline, a baseline it couldn't check, the copies the history log keeps, a
 * reminder to rotate the secrets, and the possible secrets it left for the user.
 * Never a rule. Paths and reasons are escaped, so they can't act on the
 * terminal.
 */
export function formatRemoval({ settings, baseline, log, copies, left }: RemovalDone): string {
  const removedAny = settings.removed.length > 0 || baseline.result === 'updated';
  return [
    settingsLine(settings),
    ...baselineLines(baseline),
    ...(copies > 0 ? [copiesLine(copies, log)] : []),
    ...(removedAny ? ['Rotate the secrets in the removed rules, so that any copy left anywhere is useless.'] : []),
    ...(left > 0 ? leftLines(left, settings.settingsFile) : []),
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

/** The possible secrets left for the user, and why `scan --remove` left them. */
function leftLines(left: number, settingsFile: string): string[] {
  const them = left === 1 ? 'it' : 'them';
  return [
    `Left for you: ${counted(left, 'possible secret', 'possible secrets')} listed above. Remove ${them} by hand, then rotate ${them}.`,
    `policywatch removes only allow rules from ${escapeForTerminal(settingsFile)}: ` +
      'removing a deny or ask rule would loosen your rules, and your setup may need an env entry.',
  ];
}

/**
 * How many of the possible secrets the scan found `scan --remove` leaves for
 * the user: all but the allow rules in the local settings file.
 */
export function findingsLeft(scans: readonly FileScan[]): number {
  return scans.map(withoutRemovable).reduce((sum, scan) => sum + (scan.result === 'checked' ? scan.findings.length : 0), 0);
}

/**
 * Whether `scan --remove` fails the command because work is left for the user:
 * a possible secret it doesn't remove, a file or baseline it couldn't check, or
 * a question about a file that couldn't be answered. As for plain scan, what
 * git, Docker and npm say about a file is advice, and doesn't fail it.
 */
export function removalLeftWork(scans: readonly FileScan[], baseline: BaselineRemoval): boolean {
  return baseline.result === 'unchecked' || scanFailed(scans.map(withoutRemovable));
}

/** The line plain `scan` ends with when `--remove` would take something out: allow rules in the local file. */
export function removalHint(scans: readonly FileScan[]): string | undefined {
  const local = scans.find((scan) => scan.result === 'checked' && !scan.shared && scan.findings.some(isRemovable));
  return local === undefined ? undefined : `To remove the allow rules listed under ${escapeForTerminal(local.file)}: policywatch scan --remove`;
}

/** A file's scan without the possible secrets `scan --remove` takes out. */
function withoutRemovable(scan: FileScan): FileScan {
  return scan.result === 'checked' && !scan.shared
    ? { ...scan, findings: scan.findings.filter((finding) => !isRemovable(finding)) }
    : scan;
}

function isRemovable(finding: SecretFinding): boolean {
  return finding.field === 'allow';
}

function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
