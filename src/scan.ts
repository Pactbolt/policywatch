import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissingFile, messageOf } from './baseline.js';
import { findSecrets, type SecretFinding } from './settingsSecrets.js';
import { SettingsSchema } from './types.js';

/**
 * The files the scan reads, relative to the project: the settings files there
 * that can hold permission rules and env. Another source is one more entry.
 */
const SOURCES = [path.join('.claude', 'settings.local.json'), path.join('.claude', 'settings.json')];

/** Claude Code settings whose `env` is an object; its values are checked whatever their type. */
const ScannedSettingsSchema = SettingsSchema.extend({ env: z.record(z.string(), z.unknown()).optional() });

/** What the scan made of one file. Never any of the file's text. */
export type FileScan =
  | { file: string; result: 'missing' }
  | { file: string; result: 'unchecked'; reason: string }
  | { file: string; result: 'checked'; findings: SecretFinding[] };

/** Checks each of the project's settings files for secrets, in a fixed order. */
export async function scanSettings(project: string): Promise<FileScan[]> {
  return Promise.all(SOURCES.map((source) => scanFile(path.join(project, source))));
}

async function scanFile(file: string): Promise<FileScan> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return { file, result: 'missing' };
    }
    return { file, result: 'unchecked', reason: `could not be read: ${messageOf(error)}` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Not the parser's message: it can quote the text around the error, which may be the secret.
    return { file, result: 'unchecked', reason: 'not valid JSON' };
  }
  const settings = ScannedSettingsSchema.safeParse(json);
  if (!settings.success) {
    // zod names the types and places that are wrong, never the values.
    return { file, result: 'unchecked', reason: `not a valid Claude Code settings file:\n${z.prettifyError(settings.error)}` };
  }
  const { permissions, env = {} } = settings.data;
  return { file, result: 'checked', findings: findSecrets({ permissions, env: envAsText(env) }) };
}

/** Env values as text: a value that isn't a string is checked as the JSON it is written as. */
function envAsText(env: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)]),
  );
}
