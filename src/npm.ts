import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissingFile, messageOf, PolicywatchError } from './baseline.js';

/** Whether `npm publish` from the project's top folder would include a file. */
export type NpmExposure =
  /** No package.json at the top, so the project is no npm package. */
  | { result: 'no package' }
  /** package.json marks the package private, so npm refuses to publish it. */
  | { result: 'private' }
  /** package.json has no name or no version, so npm can't pack or publish the package. */
  | { result: 'no name or version' }
  /** npm would put it in the package it publishes. */
  | { result: 'packed' };

/** package.json couldn't be read or isn't one npm can use, so the answer is unknown. */
export class NpmCheckError extends PolicywatchError {}

/**
 * Whether `npm publish` from the project's top folder would include `file`, a path inside the
 * project. Throws an NpmCheckError when package.json can't be read or isn't a JSON object.
 */
export async function npmExposure(project: string, file: string): Promise<NpmExposure> {
  const manifest = await readManifest(project);
  if (manifest === undefined) {
    return { result: 'no package' };
  }
  // npm refuses to publish anything with a truthy `private`, so it answers even without a name.
  if (manifest['private']) {
    return { result: 'private' };
  }
  if (!hasNameAndVersion(manifest)) {
    return { result: 'no name or version' };
  }
  return { result: 'packed' };
}

/** package.json's fields, parsed as npm parses them, or undefined if there is no package.json. */
async function readManifest(project: string): Promise<Record<string, unknown> | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(project, 'package.json'), 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw new NpmCheckError(`package.json could not be read: ${messageOf(error)}`, { cause: error });
  }
  let manifest: unknown;
  try {
    // npm skips a byte order mark at the start.
    manifest = JSON.parse(text.replace(/^﻿/u, ''));
  } catch {
    // Neither the parser's message nor its error: it can quote the text around the error, which may be a secret.
    throw new NpmCheckError('package.json is not valid JSON, so npm would fail to pack');
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new NpmCheckError('package.json is not a JSON object, so npm would fail to pack');
  }
  return manifest as Record<string, unknown>;
}

/** npm packs only with a name that is text and a version that is set; it checks neither further. */
function hasNameAndVersion(manifest: Record<string, unknown>): boolean {
  return typeof manifest['name'] === 'string' && manifest['name'] !== '' && Boolean(manifest['version']);
}
