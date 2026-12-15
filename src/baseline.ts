import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { findChanges, type Change } from './diff.js';
import { PermissionsSchema, SettingsSchema, type Permissions, type Settings } from './types.js';

/** An expected failure. The CLI prints its message without a stack trace. */
export class PolicywatchError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The settings file is missing, unreadable, not JSON, or not shaped like Claude Code settings. */
export class SettingsFileError extends PolicywatchError {}

/** `init` found a baseline already saved for the project. */
export class BaselineExistsError extends PolicywatchError {}

/** No baseline has been saved for the project yet. */
export class BaselineMissingError extends PolicywatchError {}

/** The baseline file can't be read, isn't valid, or no longer matches its hash. */
export class BaselineFileError extends PolicywatchError {}

/** The trusted copy of a project's permissions, saved by `init`. */
const BaselineSchema = z.object({
  version: z.literal(1),
  /** Absolute path of the project, with symlinks resolved. */
  projectDir: z.string(),
  /** `hashPermissions(permissions)`, to spot a damaged or hand-edited baseline. */
  hash: z.string(),
  permissions: PermissionsSchema,
});

export type Baseline = z.infer<typeof BaselineSchema>;

/** policywatch's own state directory, `~/.policywatch`. */
export function defaultStateDir(): string {
  return path.join(homedir(), '.policywatch');
}

export function settingsPath(projectDir: string): string {
  return path.join(projectDir, '.claude', 'settings.local.json');
}

/** Each baseline is named by a hash of its project's path, so projects never share one. */
export function baselinePath(stateDir: string, projectDir: string): string {
  return path.join(stateDir, 'baselines', `${sha256(projectDir)}.json`);
}

/** SHA-256 of the permissions as JSON with object keys sorted, so key order doesn't change it. */
export function hashPermissions(permissions: Permissions): string {
  return sha256(canonicalJson(permissions));
}

/** JSON with object keys sorted at every level and no spaces, so key order never changes a hash. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

/** Reads a Claude Code settings file and checks its shape. */
export async function readSettings(file: string): Promise<Settings> {
  const settings = await readSettingsIfPresent(file);
  if (settings === undefined) {
    throw new SettingsFileError(`No settings file at ${file}`);
  }
  return settings;
}

/** Like `readSettings`, but returns undefined if the file doesn't exist. */
export async function readSettingsIfPresent(file: string): Promise<Settings | undefined> {
  return readJsonFile(file, SettingsSchema, 'Claude Code settings file', SettingsFileError);
}

/**
 * Saves a project's current permissions as its baseline. Refuses to replace
 * an existing baseline, so running init again can't quietly approve drift.
 */
export async function initBaseline(
  projectDir: string,
  stateDir: string,
): Promise<{ file: string; baseline: Baseline }> {
  const project = await realpath(projectDir);
  const file = baselinePath(stateDir, project);
  if (await exists(file)) {
    throw new BaselineExistsError(
      `A baseline already exists for ${project} at ${file}. Run 'policywatch accept' to replace it.`,
    );
  }
  const settings = await readSettings(settingsPath(project));
  return saveBaseline(stateDir, project, settings.permissions ?? {});
}

/**
 * Saves a project's current permissions as its new baseline. Works whether or
 * not the old baseline exists or passes its checks, so it is also the way to
 * recover from a damaged one. A deleted settings file is accepted as no rules.
 *
 * Before writing, calls `review` with the changes being approved: the drift,
 * then any deny or ask rules the old baseline lacked. It gets undefined when
 * there is no valid old baseline to compare with. The settings file is read
 * once, so what `review` sees is exactly what gets saved.
 */
export async function acceptBaseline(
  projectDir: string,
  stateDir: string,
  review: (changes: Change[] | undefined) => void = () => {},
): Promise<{ file: string; baseline: Baseline }> {
  const project = await realpath(projectDir);
  const settings = await readSettingsIfPresent(settingsPath(project));
  const permissions = settings?.permissions ?? {};
  const previous = await readValidBaseline(project, stateDir);
  review(previous === undefined ? undefined : findChanges(previous.permissions, permissions));
  return saveBaseline(stateDir, project, permissions);
}

/** The project's baseline, or undefined if there is none or it fails its checks. */
async function readValidBaseline(project: string, stateDir: string): Promise<Baseline | undefined> {
  try {
    return await readBaseline(project, stateDir);
  } catch (error) {
    if (error instanceof BaselineMissingError || error instanceof BaselineFileError) {
      return undefined;
    }
    throw error;
  }
}

/** What `revertSettings` did. */
export interface RevertResult {
  settingsFile: string;
  /** Why the old file couldn't be kept, when it was replaced whole. */
  corruption: string | undefined;
  /**
   * The `permissions` value the file held before, exactly as found, even if
   * malformed. Undefined if the file was missing, had none, or wasn't a JSON object.
   */
  replaced: unknown;
}

/**
 * Writes the saved baseline's permissions back into the project's settings
 * file. Refuses if the baseline is missing or fails its checks.
 */
export async function revertSettings(projectDir: string, stateDir: string): Promise<RevertResult> {
  return restoreSettings(await readBaseline(projectDir, stateDir));
}

/**
 * Writes `baseline`'s permissions into its project's settings file, keeping
 * the file's other keys. A missing file is recreated. A file that isn't a JSON
 * object can't be merged into, so it is replaced with just the permissions and
 * the reason is returned.
 */
export async function restoreSettings(baseline: Baseline): Promise<RevertResult> {
  const settingsFile = settingsPath(baseline.projectDir);
  const { settings, corruption } = await readSettingsObject(settingsFile);
  const restored = { ...settings, permissions: baseline.permissions };
  await writeFileAtomic(settingsFile, `${JSON.stringify(restored, null, 2)}\n`);
  return { settingsFile, corruption, replaced: settings.permissions };
}

/** Saves `permissions` as the project's baseline, replacing any baseline file already there. */
export async function saveBaseline(
  stateDir: string,
  project: string,
  permissions: Permissions,
): Promise<{ file: string; baseline: Baseline }> {
  const file = baselinePath(stateDir, project);
  const baseline: Baseline = {
    version: 1,
    projectDir: project,
    hash: hashPermissions(permissions),
    permissions,
  };
  await writeFileAtomic(file, `${JSON.stringify(baseline, null, 2)}\n`);
  return { file, baseline };
}

/**
 * Reads the settings file as a plain JSON object, without checking its shape,
 * for revert to merge into. A missing file gives `{}`. A file that isn't a
 * JSON object also gives `{}`, with the reason as `corruption`.
 */
export async function readSettingsObject(
  file: string,
): Promise<{ settings: Record<string, unknown>; corruption: string | undefined }> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return { settings: {}, corruption: undefined };
    }
    throw new SettingsFileError(`Could not read ${file}: ${messageOf(error)}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not the parser's message: it can quote the text around the error, which may be a secret.
    return { settings: {}, corruption: 'not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { settings: {}, corruption: 'valid JSON, but not an object' };
  }
  return { settings: parsed as Record<string, unknown>, corruption: undefined };
}

/**
 * Reads a project's baseline and checks it: the right shape, the right
 * project, and permissions that still match the saved hash.
 */
export async function readBaseline(projectDir: string, stateDir: string): Promise<Baseline> {
  const project = await realpath(projectDir);
  const file = baselinePath(stateDir, project);
  const baseline = await readJsonFile(file, BaselineSchema, 'policywatch baseline', BaselineFileError);
  if (baseline === undefined) {
    throw new BaselineMissingError(`No baseline for ${project}. Run 'policywatch init' first.`);
  }
  if (baseline.projectDir !== project) {
    throw new BaselineFileError(`${file} is the baseline for ${baseline.projectDir}, not ${project}.`);
  }
  if (hashPermissions(baseline.permissions) !== baseline.hash) {
    throw new BaselineFileError(
      `The permissions in ${file} don't match its hash, so it was damaged or edited outside ` +
        `policywatch. Check your settings by hand, then run 'policywatch accept' to save a new baseline.`,
    );
  }
  return baseline;
}

type PolicywatchErrorClass = new (message: string, options?: ErrorOptions) => PolicywatchError;

/**
 * Reads a JSON file and checks it against `schema`. Returns undefined if the
 * file doesn't exist; any other problem throws `ErrorClass`, naming the file.
 */
async function readJsonFile<T>(
  file: string,
  schema: z.ZodType<T>,
  description: string,
  ErrorClass: PolicywatchErrorClass,
): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw new ErrorClass(`Could not read ${file}: ${messageOf(error)}`, { cause: error });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Neither the parser's message nor its error, which Node prints as the cause of an uncaught
    // error: it can quote the text around the error, which may be a secret.
    throw new ErrorClass(`${file} is not valid JSON`);
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new ErrorClass(`${file} is not a valid ${description}:\n${z.prettifyError(result.error)}`, {
      cause: result.error,
    });
  }
  return result.data;
}

/** Writes through a temporary file and a rename, so no reader sees half a file. Owner-only. */
export async function writeFileAtomic(file: string, contents: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, contents, { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (isMissingFile(error)) {
      return false;
    }
    throw error;
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, sortKeys(item)]),
    );
  }
  return value;
}

/** Lowercase hex SHA-256 of `text`'s UTF-8 bytes. */
export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
