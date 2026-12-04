#!/usr/bin/env node
import { readFileSync } from 'node:fs';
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
import { appendEvent, type HistoryEvent } from './history.js';
import type { Permissions } from './types.js';
import {
  formatCorruptionWarning,
  formatError,
  printApprovedChanges,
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
  try {
    await appendEvent(defaultStateDir(), project, event);
  } catch (error) {
    if (!(error instanceof PolicywatchError)) {
      throw error;
    }
    const message = `${done}, but it couldn't be recorded in the history log: ${error.message}`;
    console.error(formatError(new PolicywatchError(message, { cause: error })));
    process.exitCode = 1;
  }
}

function baselineSaved(via: 'init' | 'accept', permissions: Permissions): HistoryEvent {
  return { type: 'baseline-saved', data: { via, permissions } };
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
    const { settingsFile, corruption, replaced } = await restoreSettings(baseline);
    if (corruption !== undefined) {
      console.error(formatCorruptionWarning(settingsFile, corruption));
    }
    console.log(chalk.green(`✔ Restored the baseline permissions in ${settingsFile}.`));
    // Only the permissions block is kept: the rest of the file, or a parse error
    // quoting it, could hold secrets such as API keys in `env`.
    const event: HistoryEvent = {
      type: 'settings-restored',
      data: {
        via: 'revert',
        permissions: baseline.permissions,
        replaced: replaced ?? null,
        corrupted: corruption !== undefined,
      },
    };
    await record(baseline.projectDir, event, 'The permissions were restored');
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

try {
  await program.parseAsync();
} catch (error) {
  if (!(error instanceof PolicywatchError)) {
    throw error;
  }
  console.error(formatError(error));
  process.exitCode = 1;
}
