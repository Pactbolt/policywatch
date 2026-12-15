import { z } from 'zod';
import {
  BaselineFileError,
  BaselineMissingError,
  readBaseline,
  readSettingsObject,
  saveBaseline,
  SettingsFileError,
  settingsPath,
  writeFileAtomic,
  type Baseline,
} from './baseline.js';
import type { HistoryEntry, HistoryEvent } from './history.js';
import { secretKinds } from './secrets.js';
import { SettingsSchema, type Permissions } from './types.js';

/** What `removeSecretRules` took out of a project's `.claude/settings.local.json`. */
export interface SettingsRemoval {
  settingsFile: string;
  /** Where the removed rules were in `allow`, counted from 0, in file order. Empty when none were. */
  removed: number[];
  /** The text of each rule removed, once each, to find its copies elsewhere. Never to be printed. */
  rules: string[];
  /** The file's permissions afterwards, or undefined when it has none. */
  permissions: Permissions | undefined;
}

/**
 * Removes every `allow` rule that looks like it holds a secret from the
 * project's `.claude/settings.local.json`, keeping the rest of the file, its
 * keys in their order. Deny and ask rules stay, since removing one would loosen
 * the rules, and so do env entries. The file is only written when a rule goes,
 * and a file that can't be read as settings is never changed.
 */
export async function removeSecretRules(project: string): Promise<SettingsRemoval> {
  const settingsFile = settingsPath(project);
  const { settings, corruption } = await readSettingsObject(settingsFile);
  if (corruption !== undefined) {
    throw new SettingsFileError(`${settingsFile} is ${corruption}`);
  }
  const permissions = checkedPermissions(settingsFile, settings);
  const { removed, kept, rules } = splitAllow(permissions?.allow ?? []);
  if (removed.length === 0) {
    return { settingsFile, removed, rules, permissions };
  }
  // The block as found, not as checked, which would put its keys in the schema's order.
  const block = { ...(settings.permissions as Record<string, unknown>), allow: kept };
  await writeFileAtomic(settingsFile, `${JSON.stringify({ ...settings, permissions: block }, null, 2)}\n`);
  return { settingsFile, removed, rules, permissions: { ...permissions, allow: kept } };
}

/** What `removeSecretRulesFromBaseline` did to a project's baseline. */
export type BaselineRemoval =
  | { result: 'none' }
  /** It fails its checks, so it was left alone. `revert` and `watch` refuse it until `accept` replaces it. */
  | { result: 'unchecked'; reason: string }
  | { result: 'unchanged' }
  /** `removed` and `rules` as in `SettingsRemoval`; `baseline` is the one now saved. */
  | { result: 'updated'; removed: number[]; rules: string[]; baseline: Baseline };

/**
 * Removes every `allow` rule that looks like it holds a secret from the
 * project's baseline, so `revert` can't put one back, even one already removed
 * from the settings file by hand. Nothing else in it changes, so a change not
 * yet accepted still shows. `project` is the resolved path, as the baseline
 * names it.
 */
export async function removeSecretRulesFromBaseline(project: string, stateDir: string): Promise<BaselineRemoval> {
  let baseline: Baseline;
  try {
    baseline = await readBaseline(project, stateDir);
  } catch (error) {
    if (error instanceof BaselineMissingError) {
      return { result: 'none' };
    }
    if (error instanceof BaselineFileError) {
      return { result: 'unchecked', reason: error.message };
    }
    throw error;
  }
  const { removed, kept, rules } = splitAllow(baseline.permissions.allow ?? []);
  if (removed.length === 0) {
    return { result: 'unchanged' };
  }
  const saved = await saveBaseline(stateDir, project, { ...baseline.permissions, allow: kept });
  return { result: 'updated', removed, rules, baseline: saved.baseline };
}

/**
 * The history entry for a removal: how many rules left the settings file and
 * the baseline, and the permissions each holds now. Never the rules removed,
 * which would put new copies in the log, nor why a baseline couldn't be
 * checked, which can quote the file.
 */
export function secretsRemoved(settings: SettingsRemoval, baseline: BaselineRemoval): HistoryEvent {
  return {
    type: 'secrets-removed',
    data: {
      removed: settings.removed.length,
      permissions: settings.permissions ?? null,
      baseline:
        baseline.result === 'updated'
          ? { result: 'updated', removed: baseline.removed.length, permissions: baseline.baseline.permissions }
          : { result: baseline.result },
    },
  };
}

/**
 * How many of the log's entries hold a copy of any of `rules`, wherever in
 * their details: each such entry counts once. Only a whole rule is a copy.
 */
export function entriesHolding(entries: readonly HistoryEntry[], rules: readonly string[]): number {
  const wanted = new Set(rules);
  return entries.filter((entry) => holdsAny(entry.data, wanted)).length;
}

function holdsAny(value: unknown, rules: ReadonlySet<string>): boolean {
  if (typeof value === 'string') {
    return rules.has(value);
  }
  // Arrays too: their values are their items.
  return typeof value === 'object' && value !== null && Object.values(value).some((item) => holdsAny(item, rules));
}

/** Which allow rules look like they hold a secret: their places from 0, the rules left, and each one's text once. */
function splitAllow(allow: readonly string[]): { removed: number[]; kept: string[]; rules: string[] } {
  const removed = allow.flatMap((rule, index) => (secretKinds(rule).length > 0 ? [index] : []));
  return {
    removed,
    kept: allow.filter((_, index) => !removed.includes(index)),
    rules: [...new Set(allow.filter((_, index) => removed.includes(index)))],
  };
}

/** The settings' permissions, checked as every command checks them. */
function checkedPermissions(file: string, settings: Record<string, unknown>): Permissions | undefined {
  const result = SettingsSchema.safeParse(settings);
  if (!result.success) {
    throw new SettingsFileError(`${file} is not a valid Claude Code settings file:\n${z.prettifyError(result.error)}`, {
      cause: result.error,
    });
  }
  return result.data.permissions;
}
