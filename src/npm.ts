import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissingFile, messageOf, PolicywatchError } from './baseline.js';
import { NpmignoreError, npmignoreLeavesOut, readNpmignore, type NpmignoreRule } from './npmignore.js';

/** Whether `npm publish` from the project's top folder would include a file. */
export type NpmExposure =
  /** No package.json at the top, so the project is no npm package. */
  | { result: 'no package' }
  /** package.json marks the package private, so npm refuses to publish it. */
  | { result: 'private' }
  /** package.json has no name or no version, so npm can't pack or publish the package. */
  | { result: 'no name or version' }
  /** The ignore files npm follows leave it out. */
  | { result: 'left out' }
  /** npm would put it in the package it publishes. */
  | { result: 'packed' };

/** package.json or an ignore file couldn't be read or followed, so the answer is unknown. */
export class NpmCheckError extends PolicywatchError {}

// In each folder npm uses the first of these it finds, by its exact name.
const IGNORE_FILES = ['.npmignore', '.gitignore'];

/**
 * Whether `npm publish` from the project's top folder would include `file`, a path inside the
 * project. Throws an NpmCheckError when package.json can't be read or isn't a JSON object, or
 * an ignore file in a folder npm enters on the way to `file` can't be read or followed.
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
  const packagePath = path.relative(project, file).split(path.sep).join('/');
  // Called only for the folders npm enters, so as npm it reads nothing in a folder it leaves out.
  const leftOut = npmignoreLeavesOut((folder) => ignoreRules(project, folder), packagePath);
  return leftOut ? { result: 'left out' } : { result: 'packed' };
}

/** The rules of the ignore file npm follows in `folder`, a path from the top: none if it has none. */
function ignoreRules(project: string, folder: string): NpmignoreRule[] {
  const folderPath = path.join(project, folder);
  let names: string[];
  try {
    names = readdirSync(folderPath);
  } catch (error) {
    throw new NpmCheckError(`Could not list ${folder === '' ? "the project's folder" : folder}: ${messageOf(error)}`, {
      cause: error,
    });
  }
  const name = IGNORE_FILES.find((candidate) => names.includes(candidate));
  if (name === undefined) {
    return [];
  }
  const shown = folder === '' ? name : `${folder}/${name}`;
  let text: string;
  try {
    // A folder or a link to nothing by this name fails npm too.
    text = readFileSync(path.join(folderPath, name), 'utf8');
  } catch (error) {
    throw new NpmCheckError(`${shown} could not be read: ${messageOf(error)}`, { cause: error });
  }
  try {
    return readNpmignore(text);
  } catch (error) {
    if (error instanceof NpmignoreError) {
      throw new NpmCheckError(`${shown} ${error.message}`, { cause: error });
    }
    throw error;
  }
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
