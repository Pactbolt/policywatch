import { z } from 'zod';
import { readSettingsObject, SettingsFileError, settingsPath, writeFileAtomic } from './baseline.js';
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
  const allow = permissions?.allow ?? [];
  const removed = allow.flatMap((rule, index) => (secretKinds(rule).length > 0 ? [index] : []));
  if (removed.length === 0) {
    return { settingsFile, removed, rules: [], permissions };
  }
  const kept = allow.filter((_, index) => !removed.includes(index));
  // The block as found, not as checked, which would put its keys in the schema's order.
  const block = { ...(settings.permissions as Record<string, unknown>), allow: kept };
  await writeFileAtomic(settingsFile, `${JSON.stringify({ ...settings, permissions: block }, null, 2)}\n`);
  return {
    settingsFile,
    removed,
    rules: [...new Set(allow.filter((_, index) => removed.includes(index)))],
    permissions: { ...permissions, allow: kept },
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
