import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissingFile, messageOf } from './baseline.js';
import { GitCheckError, gitExposure, type GitExposure } from './git.js';
import { findSecrets, type SecretFinding } from './settingsSecrets.js';
import { SettingsSchema } from './types.js';

/**
 * The files the scan reads, relative to the project: the settings files there
 * that can hold permission rules and env, and whether Claude Code means the
 * file to be shared through the repository. Another source is one more entry.
 */
const SOURCES = [
  { name: path.join('.claude', 'settings.local.json'), shared: false },
  { name: path.join('.claude', 'settings.json'), shared: true },
];

/** Claude Code settings whose `env` is an object; its values are checked whatever their type. */
const ScannedSettingsSchema = SettingsSchema.extend({ env: z.record(z.string(), z.unknown()).optional() });

/** What git says about a file: how it could leave this machine, or why git couldn't say. */
export type GitAnswer = GitExposure | { error: string };

/**
 * What the scan made of one file, and, for a file that exists, what git says
 * about it. `shared` is whether Claude Code means it to be committed. Never any
 * of the file's text.
 */
export type FileScan =
  | { file: string; shared: boolean; result: 'missing' }
  | { file: string; shared: boolean; result: 'unchecked'; reason: string; git: GitAnswer }
  | { file: string; shared: boolean; result: 'checked'; findings: SecretFinding[]; git: GitAnswer };

/** What reading a file for secrets found. */
type SecretsRead =
  | { result: 'missing' }
  | { result: 'unchecked'; reason: string }
  | { result: 'checked'; findings: SecretFinding[] };

/** Checks each of the project's settings files for secrets, and asks git about each, in a fixed order. */
export async function scanSettings(project: string, env: NodeJS.ProcessEnv = process.env): Promise<FileScan[]> {
  return Promise.all(SOURCES.map((source) => scanSource(path.join(project, source.name), source.shared, env)));
}

async function scanSource(file: string, shared: boolean, env: NodeJS.ProcessEnv): Promise<FileScan> {
  const read = await readSecrets(file);
  if (read.result === 'missing') {
    return { file, shared, ...read };
  }
  return { file, shared, ...read, git: await askGit(file, env) };
}

/** What git says about `file`. When git can't say, why, so the rest of the scan still stands. */
async function askGit(file: string, env: NodeJS.ProcessEnv): Promise<GitAnswer> {
  try {
    return await gitExposure(file, env);
  } catch (error) {
    if (error instanceof GitCheckError) {
      return { error: error.message };
    }
    throw error;
  }
}

async function readSecrets(file: string): Promise<SecretsRead> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return { result: 'missing' };
    }
    return { result: 'unchecked', reason: `could not be read: ${messageOf(error)}` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Not the parser's message: it can quote the text around the error, which may be the secret.
    return { result: 'unchecked', reason: 'not valid JSON' };
  }
  const settings = ScannedSettingsSchema.safeParse(json);
  if (!settings.success) {
    // zod names the types and places that are wrong, never the values.
    return { result: 'unchecked', reason: `not a valid Claude Code settings file:\n${z.prettifyError(settings.error)}` };
  }
  const { permissions, env = {} } = settings.data;
  return { result: 'checked', findings: findSecrets({ permissions, env: envAsText(env) }) };
}

/** Env values as text: a value that isn't a string is checked as the JSON it is written as. */
function envAsText(env: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)]),
  );
}
