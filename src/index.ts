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
import { checkHistory, type HistoryEvent } from './history.js';
import { formatHistory, formatHistoryJson, formatHistoryProblems, historyProblems } from './historyReport.js';
import { scanSettings } from './scan.js';
import { formatScan } from './scanReport.js';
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

function readPackageVersion(): string {
  const parsed: unknown = JSON.parse(readFileSync(PACKAGE_JSON_URL, 'utf8'));
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'version' in parsed &&
    typeof parsed.version === 'string'
  ) {
    return parsed.version;
  }
  throw new Error(`policywatch: no "version" string in ${PACKAGE_JSON_URL.pathname}`);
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
  .description('Detects and reverts unauthorised changes to Claude Code permission rules.')
  .version(readPackageVersion());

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

program
  .command('scan')
  .description("Check this project's settings files for secrets in permission rules and env")
  .action(async () => {
    const scans = await scanSettings(await realpath(process.cwd()));
    console.log(formatScan(scans));
    // A possible secret, or a file that couldn't be checked, fails the command, so a script notices.
    if (scans.some((scan) => scan.result === 'unchecked' || (scan.result === 'checked' && scan.findings.length > 0))) {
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
