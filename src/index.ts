#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import chalk from 'chalk';
import { Command } from 'commander';
import {
  acceptBaseline,
  defaultStateDir,
  initBaseline,
  PolicywatchError,
  readBaseline,
  restoreSettings,
} from './baseline.js';
import { checkHistory, historyPath, type HistoryEvent } from './history.js';
import { formatHistory, formatHistoryJson, formatHistoryProblems, historyProblems } from './historyReport.js';
import { findingsLeft, formatRemoval, removalHint, removalLeftWork } from './removalReport.js';
import { scanSettings, type FileScan } from './scan.js';
import { entriesHolding, removeSecretRules, removeSecretRulesFromBaseline, secretsRemoved } from './secretRemoval.js';
import { formatScan, scanFailed } from './scanReport.js';
import type { Permissions } from './types.js';
import {
  baselineSaved,
  formatCorruptionWarning,
  formatError,
  printApprovedChanges,
  recordEvent,
  settingsRestored,
  warnIfNothingToProtect,
  watchProject,
} from './watcher.js';

// This file runs as dist/src/index.js, both locally and when installed,
// so package.json is two directories up.
const PACKAGE_JSON_URL = new URL('../../package.json', import.meta.url);

/** A text field of policywatch's own package.json, so `--version` and `--help` always match the package. */
function readPackageField(field: 'version' | 'description'): string {
  const parsed: unknown = JSON.parse(readFileSync(PACKAGE_JSON_URL, 'utf8'));
  const value: unknown = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)[field] : undefined;
  if (typeof value === 'string') {
    return value;
  }
  throw new Error(`policywatch: no "${field}" string in ${PACKAGE_JSON_URL.pathname}`);
}

function ruleCounts(permissions: Permissions): string {
  const { allow = [], deny = [], ask = [] } = permissions;
  return `${deny.length} deny, ${ask.length} ask, ${allow.length} allow rules`;
}

/**
 * Adds an action that has already happened to the project's history log. If
 * the log can't be written, the action still stands: the command says what
 * wasn't recorded and exits 1, so a gap in the log never goes unnoticed.
 */
async function record(project: string, event: HistoryEvent, done: string): Promise<void> {
  if (!(await recordEvent(defaultStateDir(), project, event, done))) {
    process.exitCode = 1;
  }
}

const program = new Command()
  .name('policywatch')
  .description(readPackageField('description'))
  .version(readPackageField('version'));

program
  .command('init')
  .description("Save this project's current permissions as its trusted baseline")
  .action(async () => {
    const { baseline } = await initBaseline(process.cwd(), defaultStateDir());
    console.log(
      chalk.green(`✔ Baseline saved for ${baseline.projectDir}: ${ruleCounts(baseline.permissions)}.`),
    );
    warnIfNothingToProtect(baseline.permissions);
    await record(baseline.projectDir, baselineSaved('init', baseline.permissions), 'The baseline was saved');
  });

program
  .command('watch')
  .description("Alert when this project's permissions drift from its baseline")
  .action(async () => {
    await watchProject(process.cwd(), defaultStateDir());
  });

program
  .command('revert')
  .description("Restore this project's permissions from its baseline, keeping its other settings")
  .action(async () => {
    const baseline = await readBaseline(process.cwd(), defaultStateDir());
    const result = await restoreSettings(baseline);
    if (result.corruption !== undefined) {
      console.error(formatCorruptionWarning(result.settingsFile, result.corruption));
    }
    console.log(chalk.green(`✔ Restored the baseline permissions in ${result.settingsFile}.`));
    await record(baseline.projectDir, settingsRestored('revert', baseline, result), 'The permissions were restored');
  });

program
  .command('accept')
  .description("Save this project's current permissions as its new baseline")
  .action(async () => {
    const { baseline } = await acceptBaseline(
      process.cwd(),
      defaultStateDir(),
      printApprovedChanges,
    );
    console.log(
      chalk.green(`✔ Baseline updated for ${baseline.projectDir}: ${ruleCounts(baseline.permissions)}.`),
    );
    warnIfNothingToProtect(baseline.permissions);
    console.log("If 'policywatch watch' is running, press [l] there to load the new baseline.");
    await record(baseline.projectDir, baselineSaved('accept', baseline.permissions), 'The baseline was saved');
  });

program
  .command('history')
  .description("Show this project's permission history: what happened, when, and what changed")
  .option('--json', 'Print the history as JSON, with every entry exactly as the log stores it')
  .action(async (options: { json?: boolean }) => {
    const project = await realpath(process.cwd());
    const check = await checkHistory(defaultStateDir(), project);
    console.log(options.json === true ? formatHistoryJson(project, check) : formatHistory(project, check.entries));
    // A gap or an edit in the log must not pass unnoticed, so it fails the command,
    // and is shown on stderr even with --json, where a script reading stdout could drop it.
    const problems = historyProblems(check);
    if (problems.length > 0) {
      console.error(chalk.red(formatHistoryProblems(problems)));
      process.exitCode = 1;
    }
  });

/**
 * How many of the history log's entries hold copies of `rules`. A log that
 * can't be read is reported and fails the command, but the removal stands, so
 * its report still follows, without the count.
 */
async function copiesInLog(stateDir: string, project: string, rules: readonly string[]): Promise<number> {
  // With nothing removed there are no copies to count, so a log that can't be read doesn't matter.
  if (rules.length === 0) {
    return 0;
  }
  try {
    return entriesHolding((await checkHistory(stateDir, project)).entries, rules);
  } catch (error) {
    if (!(error instanceof PolicywatchError)) {
      throw error;
    }
    const message = `Couldn't count the copies of the removed rules in the history log: ${error.message}`;
    console.error(formatError(new PolicywatchError(message, { cause: error })));
    process.exitCode = 1;
    return 0;
  }
}

/**
 * `scan --remove`, after the scan's report: takes allow rules that look like
 * they hold a secret out of the local settings file and the baseline, says what
 * it did and what is left, and records it. It fails the command only when work
 * is left for the user.
 */
async function removeSecrets(project: string, scans: readonly FileScan[]): Promise<void> {
  const stateDir = defaultStateDir();
  const settings = await removeSecretRules(project);
  const baseline = await removeSecretRulesFromBaseline(project, stateDir);
  const rules = [...settings.rules, ...(baseline.result === 'updated' ? baseline.rules : [])];
  const copies = await copiesInLog(stateDir, project, rules);
  const log = historyPath(stateDir, project);
  console.log(`\n${formatRemoval({ settings, baseline, log, copies, left: findingsLeft(scans) })}`);
  if (removalLeftWork(scans, baseline)) {
    process.exitCode = 1;
  }
  if (settings.removed.length > 0 || baseline.result === 'updated') {
    await record(project, secretsRemoved(settings, baseline), 'The rules were removed');
  }
}

program
  .command('scan')
  .description("Check this project's settings files for secrets in permission rules and env")
  .option('--remove', 'Remove allow rules that look like they hold a secret from .claude/settings.local.json and the baseline')
  .action(async (options: { remove?: boolean }) => {
    const project = await realpath(process.cwd());
    const scans = await scanSettings(project);
    console.log(formatScan(scans));
    if (options.remove === true) {
      await removeSecrets(project, scans);
      return;
    }
    const hint = removalHint(scans);
    if (hint !== undefined) {
      console.log(`\n${hint}`);
    }
    if (scanFailed(scans)) {
      process.exitCode = 1;
    }
  });

try {
  await program.parseAsync();
} catch (error) {
  if (!(error instanceof PolicywatchError)) {
    throw error;
  }
  console.error(formatError(error));
  process.exitCode = 1;
}
