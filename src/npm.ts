import { lstatSync, readdirSync, readFileSync, type Dirent, type Stats } from 'node:fs';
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

/** Where npm got a rule: an ignore file, by path from the top, or a field of package.json. */
type RuleSource = { readonly file: string } | { readonly field: string };

/** package.json's fields, of a package npm can pack. */
type Manifest = Record<string, unknown> & { readonly name: string };

/** The rules npm makes of package.json's files list. */
interface FilesRules {
  /** Followed in the top folder in place of its ignore files; undefined if there is no list. */
  readonly top: readonly NpmignoreRule[] | undefined;
  /** Followed in the top folder after all its other rules. */
  readonly last: readonly NpmignoreRule[];
  /** The files listed by name, by path from the top. */
  readonly required: readonly string[];
}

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
  // Where each rule is from, to name it if npm can't match the rule.
  const sources = new Map<NpmignoreRule, RuleSource>();
  const list = filesRules(project, manifest['files'], sources);
  const named = namedRules(project, manifest, sources);
  // Called only for the folders the rules let npm into, so as npm it reads nothing in the others.
  const rulesIn = (folder: string): NpmignoreRule[] => {
    if (folder !== '' && listed.get(folder)?.isDirectory() !== true) {
      return [];
    }
    const followed = ignoreRules(project, folder, listed, sources);
    return folder === ''
      ? [...(list.top ?? followed), ...list.last, ...named]
      : [...followed, ...requiredRules(folder, list.required, sources)];
  };
  let leftOut: boolean;
  try {
    leftOut = npmignoreLeavesOut(rulesIn, packagePath);
  } catch (error) {
    const source = error instanceof NpmignoreError && error.rule !== undefined ? sources.get(error.rule) : undefined;
    if (source !== undefined) {
      throw new NpmCheckError(cantMatch(source, messageOf(error)), { cause: error });
    }
    throw error;
  }
  return !leftOut && listed.get(packagePath)?.isFile() === true ? { result: 'packed' } : { result: 'left out' };
}

/** What to say of a rule npm can't match, given where it is from and the walk's message about it. */
function cantMatch(source: RuleSource, message: string): string {
  return 'file' in source
    ? `${source.file} ${message}`
    : `package.json's "${source.field}" has a pattern npm can't match, so npm would fail to pack`;
}

/**
 * The rules npm makes of package.json's files list, `files`: `*` to leave out everything, then
 * each entry let back in, as a folder and all in it if it is one. A file listed is let in again
 * last, and in its own folder too, so no ignore file can leave it out.
 */
function filesRules(project: string, files: unknown, sources: Map<NpmignoreRule, RuleSource>): FilesRules {
  if (!files) {
    return { top: undefined, last: [], required: [] };
  }
  if (typeof files !== 'string' && !Array.isArray(files)) {
    throw new NpmCheckError(`package.json's "files" is not a list, so npm would fail to pack`);
  }
  const top = ['*'];
  const last: string[] = [];
  const required: string[] = [];
  // Text is taken a character at a time, as npm takes it.
  for (const entry of files as Iterable<unknown>) {
    if (typeof entry !== 'string') {
      throw new NpmCheckError(`package.json's "files" has an entry that is not text, so npm would fail to pack`);
    }
    let name = entry.startsWith('./') ? entry.slice(1) : entry;
    if (name.endsWith('/*')) {
      name += '*';
    }
    const rule = `!${name}`;
    const kind = entryKind(path.join(project, name.replace(/^!+/u, '')));
    if (kind === 'file') {
      last.unshift(rule);
      required.push(name.startsWith('/') ? name.slice(1) : name);
    } else if (kind === 'folder') {
      top.push(rule, `${rule}/**`);
    } else if (kind === 'pattern') {
      top.push(rule);
    }
  }
  return { top: compileRules('files', top, sources), last: compileRules('files', last, sources), required };
}

/**
 * The rules npm adds at the top, after all others there, to let in what package.json's browser,
 * main and bin name: browser and main as written, bin as npm tidies it first. With no bin, npm
 * makes one of the folder directories.bin names.
 */
function namedRules(project: string, manifest: Manifest, sources: Map<NpmignoreRule, RuleSource>): NpmignoreRule[] {
  const directories = manifest['directories'];
  const binFolder = typeof directories === 'object' && directories !== null ? (directories as Record<string, unknown>)['bin'] : undefined;
  const [field, targets] =
    binFolder && !manifest['bin']
      ? ['directories.bin', binsInFolder(project, binFolder)]
      : ['bin', binTargets(manifest['bin'], manifest.name)];
  return [
    ...compileRules('browser', asWritten('browser', manifest['browser']), sources),
    ...compileRules('main', asWritten('main', manifest['main']), sources),
    ...compileRules(
      field,
      targets.map((target) => `!/${target}`),
      sources,
    ),
  ];
}

/**
 * The bins npm makes of `folder`, package.json's directories.bin: all that glob's `**` finds in
 * it, each by its path from the top. npm keys each by its file name, so of two with one name it
 * keeps the one glob finds last; glob doesn't say which that is, so both are kept.
 */
function binsInFolder(project: string, folder: unknown): string[] {
  if (typeof folder !== 'string') {
    throw new NpmCheckError(`package.json's "directories.bin" is not text, so npm would fail to pack`);
  }
  const top = tidyPath(folder);
  return globAll(path.resolve(project, top), '').map((found) => `${top}/${tidyPath(found)}`);
}

/**
 * What glob's `**` finds below `folder`, in `top`, by path from `top`: it skips any name starting
 * with ., and lists a link but doesn't walk into it.
 */
function globAll(top: string, folder: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(path.join(top, folder), { withFileTypes: true });
  } catch {
    // Not an error: glob takes a folder it can't list, whatever the reason, as empty.
    return [];
  }
  return entries
    .filter((entry) => !entry.name.startsWith('.'))
    .flatMap((entry) => {
      const found = fromTop(folder, entry.name);
      return entry.isDirectory() ? [found, ...globAll(top, found)] : [found];
    });
}

/** The rule npm makes of `value`, package.json's `field`, turned into text as written: none if it isn't set. */
function asWritten(field: string, value: unknown): string[] {
  if (!value) {
    return [];
  }
  try {
    return [`!/${value}`];
  } catch (error) {
    // Such as an object with a "toString" that isn't a function.
    if (error instanceof TypeError) {
      throw new NpmCheckError(`package.json's "${field}" can't be turned into text, so npm would fail to pack`, { cause: error });
    }
    throw error;
  }
}

/**
 * What package.json's `bin` names, as npm tidies it before packing: text alone is named after the
 * package, a list by each file's name; then any entry not text or naming nothing is dropped, and
 * a name with folders in it is cut to its last part, in place, over any entry of that name.
 */
function binTargets(bin: unknown, name: string): unknown[] {
  let named: Record<string, unknown>;
  if (!bin) {
    return [];
  } else if (typeof bin === 'string') {
    named = { [name]: bin };
  } else if (Array.isArray(bin)) {
    named = {};
    for (const entry of bin as unknown[]) {
      if (typeof entry !== 'string') {
        throw new NpmCheckError(`package.json's "bin" has an entry that is not text, so npm would fail to pack`);
      }
      named[path.basename(entry)] = entry;
    }
  } else if (typeof bin === 'object') {
    named = { ...(bin as Record<string, unknown>) };
  } else {
    return [];
  }
  // As npm does it, changing the object while going through it.
  for (const key in named) {
    const target = named[key];
    const base = path.basename(tidyPath(key));
    const tidied = typeof target === 'string' ? tidyPath(target) : '';
    if (!base || !tidied) {
      delete named[key];
      continue;
    }
    if (base !== key) {
      delete named[key];
    }
    named[base] = tidied;
  }
  return Object.values(named);
}

/** `ref` as npm tidies a bin: \ and : as /, from the top with no . or .., and empty if that is the top. */
function tidyPath(ref: string): string {
  const tidied = unixify(path.join('.', path.join('/', unixify(ref))));
  return tidied.startsWith('./') ? '' : tidied;
}

function unixify(ref: string): string {
  return ref.replace(/\\|:/gu, '/');
}

/** How npm takes a files entry naming `target`: a link, or anything else not a file or folder, it skips. */
function entryKind(target: string): 'file' | 'folder' | 'pattern' | 'skipped' {
  let stats: Stats;
  try {
    stats = lstatSync(target);
  } catch {
    // Not an error: npm takes an entry it can't look at, whatever the reason, for a pattern.
    return 'pattern';
  }
  return stats.isFile() ? 'file' : stats.isDirectory() ? 'folder' : 'skipped';
}

/** The rules npm adds in `folder` for the listed files straight inside it, which it does only one folder down. */
function requiredRules(folder: string, required: readonly string[], sources: Map<NpmignoreRule, RuleSource>): NpmignoreRule[] {
  if (folder.includes('/')) {
    return [];
  }
  const inside = required.filter((name) => path.posix.relative(name, folder) === '..');
  return compileRules(
    'files',
    inside.map((name) => `!${path.posix.relative(folder, name)}`),
    sources,
  );
}

/**
 * `lines`, made from package.json's `field`, read as npm reads them: joined into one text, so a
 * line break in a field makes two rules.
 */
function compileRules(field: string, lines: readonly string[], sources: Map<NpmignoreRule, RuleSource>): NpmignoreRule[] {
  let rules: NpmignoreRule[];
  try {
    rules = readNpmignore(lines.join('\n'));
  } catch (error) {
    if (error instanceof NpmignoreError) {
      throw new NpmCheckError(
        `package.json's "${field}" has a pattern npm can't read (${messageOf(error.cause)}), so npm would fail to pack`,
        { cause: error },
      );
    }
    throw error;
  }
  for (const rule of rules) {
    sources.set(rule, { field });
  }
  return rules;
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
  sources: Map<NpmignoreRule, RuleSource>,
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
function readIgnoreFile(project: string, name: string, sources: Map<NpmignoreRule, RuleSource>): NpmignoreRule[] {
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
    sources.set(rule, { file: name });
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
function hasNameAndVersion(manifest: Record<string, unknown>): manifest is Manifest {
  return typeof manifest['name'] === 'string' && manifest['name'] !== '' && Boolean(manifest['version']);
}
