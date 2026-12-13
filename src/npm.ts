import { readdirSync, readFileSync, type Dirent } from 'node:fs';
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
  /** The ignore files npm follows leave it out, or it or a folder on the way is a link, or it isn't there. */
  | { result: 'left out' }
  /** npm would put it in the package it publishes. */
  | { result: 'packed' };

/** package.json or an ignore file couldn't be read or followed, so the answer is unknown. */
export class NpmCheckError extends PolicywatchError {}

// In each folder npm reads each of these it finds, by its exact name, and follows the first.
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
  // What npm has listed so far, by path from the top. npm walks only into real folders and packs
  // only real files: it skips a link, wherever it leads.
  const listed = new Map<string, Dirent>();
  // The ignore file each rule is from, by path from the top, to name it if npm can't match the rule.
  const sources = new Map<NpmignoreRule, string>();
  let leftOut: boolean;
  try {
    // Called only for the folders the rules let npm into, so as npm it reads nothing in the others.
    leftOut = npmignoreLeavesOut(
      (folder) =>
        folder === '' || listed.get(folder)?.isDirectory() === true ? ignoreRules(project, folder, listed, sources) : [],
      packagePath,
    );
  } catch (error) {
    const source = error instanceof NpmignoreError && error.rule !== undefined ? sources.get(error.rule) : undefined;
    if (source !== undefined) {
      throw new NpmCheckError(`${source} ${messageOf(error)}`, { cause: error });
    }
    throw error;
  }
  return !leftOut && listed.get(packagePath)?.isFile() === true ? { result: 'packed' } : { result: 'left out' };
}

/**
 * The rules of the ignore file npm follows in `folder`, a path from the top, after reading every
 * ignore file there as npm does: none if it has none. Adds what is in the folder to `listed`, and
 * the file of each rule read to `sources`.
 */
function ignoreRules(
  project: string,
  folder: string,
  listed: Map<string, Dirent>,
  sources: Map<NpmignoreRule, string>,
): NpmignoreRule[] {
  const entries = listFolder(project, folder);
  for (const entry of entries) {
    listed.set(fromTop(folder, entry.name), entry);
  }
  const names = entries.map((entry) => entry.name);
  const read = IGNORE_FILES.filter((name) => names.includes(name)).map((name) =>
    readIgnoreFile(project, fromTop(folder, name), sources),
  );
  return read[0] ?? [];
}

function listFolder(project: string, folder: string): Dirent[] {
  try {
    return readdirSync(path.join(project, folder), { withFileTypes: true });
  } catch (error) {
    throw new NpmCheckError(`Could not list ${folder === '' ? "the project's folder" : folder}: ${messageOf(error)}`, {
      cause: error,
    });
  }
}

/** The rules of the ignore file `name`, a path from the top, each added to `sources`. */
function readIgnoreFile(project: string, name: string, sources: Map<NpmignoreRule, string>): NpmignoreRule[] {
  let text: string;
  try {
    // A folder or a link to nothing by this name fails npm too; a link to a file is followed.
    text = readFileSync(path.join(project, name), 'utf8');
  } catch (error) {
    throw new NpmCheckError(`${name} could not be read: ${messageOf(error)}`, { cause: error });
  }
  let rules: NpmignoreRule[];
  try {
    rules = readNpmignore(text);
  } catch (error) {
    if (error instanceof NpmignoreError) {
      throw new NpmCheckError(`${name} ${error.message}`, { cause: error });
    }
    throw error;
  }
  for (const rule of rules) {
    sources.set(rule, name);
  }
  return rules;
}

function fromTop(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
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
