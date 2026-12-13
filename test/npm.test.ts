import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NpmCheckError, npmExposure, type NpmExposure } from '../src/npm.js';

const LOCAL = path.join('.claude', 'settings.local.json');

/** A project with .claude/settings.local.json and, at its top, `top`: a file's text, or null for a folder. */
async function project(t: TestContext, top: Record<string, string | null> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, '.claude'));
  await writeFile(path.join(dir, LOCAL), '{}');
  for (const [name, text] of Object.entries(top)) {
    await (text === null ? mkdir(path.join(dir, name)) : writeFile(path.join(dir, name), text));
  }
  return dir;
}

const PACKAGE = JSON.stringify({ name: 'probe', version: '1.0.0' });
const PACKED: NpmExposure = { result: 'packed' };
const PRIVATE: NpmExposure = { result: 'private' };
const NO_NAME: NpmExposure = { result: 'no name or version' };
// Root can read any file, so a file it can't read can't be made.
const AS_ROOT = process.getuid?.() === 0 && 'root can read any file';

/** A package.json's text with `fields`, after a name and a version unless `fields` changes them. */
function packageJson(fields: Record<string, unknown>): string {
  return JSON.stringify({ name: 'probe', version: '1.0.0', ...fields });
}

// Each checked with a real `npm pack --dry-run` (npm 11.17), apart from `private`, which npm pack
// ignores: `npm publish` refuses a package whose `private` is anything truthy.
const PACKAGES: [what: string, text: string | undefined, expected: NpmExposure][] = [
  ['no package.json', undefined, { result: 'no package' }],
  ['a name and a version', PACKAGE, PACKED],
  ['a byte order mark before the JSON, which npm skips', `﻿${PACKAGE}`, PACKED],
  ['private: true', packageJson({ private: true }), PRIVATE],
  ['private as the text "false", which is still set', packageJson({ private: 'false' }), PRIVATE],
  ['private: false', packageJson({ private: false }), PACKED],
  ['private: true and no name or version', JSON.stringify({ private: true }), PRIVATE],
  ['no name', JSON.stringify({ version: '1.0.0' }), NO_NAME],
  ['no version', JSON.stringify({ name: 'probe' }), NO_NAME],
  ['an empty name', packageJson({ name: '' }), NO_NAME],
  ['an empty version', packageJson({ version: '' }), NO_NAME],
  ['a name that is a number, which npm cannot pack', packageJson({ name: 123 }), NO_NAME],
  ['a version that is a number, which npm packs', packageJson({ version: 1 }), PACKED],
];

for (const [what, text, expected] of PACKAGES) {
  test(`what npm would publish, by package.json: ${what}`, async (t) => {
    const dir = await project(t, text === undefined ? {} : { 'package.json': text });
    assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), expected);
  });
}

const NOT_JSON = 'package.json is not valid JSON, so npm would fail to pack';
const NOT_AN_OBJECT = 'package.json is not a JSON object, so npm would fail to pack';

const UNUSABLE: [what: string, text: string, message: string][] = [
  // The parser's message is left out, as it can quote the text around the error, which may be a secret.
  ['text that is not JSON, which is never quoted', '{"scripts": {"x": "TOKEN=abc123', NOT_JSON],
  ['nothing', '', NOT_JSON],
  ['a JSON array', '[]', NOT_AN_OBJECT],
  ['JSON text', '"probe"', NOT_AN_OBJECT],
  ['JSON null', 'null', NOT_AN_OBJECT],
];

for (const [what, text, message] of UNUSABLE) {
  test(`a package.json of ${what} can't be checked`, async (t) => {
    const dir = await project(t, { 'package.json': text });
    await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), (error: unknown) => {
      assert.ok(error instanceof NpmCheckError);
      assert.equal(error.message, message);
      // Node prints the cause of an uncaught error, so the parser's error isn't kept either.
      assert.equal(error.cause, undefined);
      return true;
    });
  });
}

test("a folder named package.json can't be checked", async (t) => {
  const dir = await project(t, { 'package.json': null });
  await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), {
    name: 'NpmCheckError',
    message: /^package\.json could not be read: EISDIR/,
  });
});

test("a package.json that can't be read can't be checked", { skip: AS_ROOT }, async (t) => {
  const dir = await project(t, { 'package.json': PACKAGE });
  await chmod(path.join(dir, 'package.json'), 0o000);
  await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), {
    name: 'NpmCheckError',
    message: /^package\.json could not be read: EACCES/,
  });
});
