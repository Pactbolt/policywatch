import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NpmCheckError, npmExposure, type NpmExposure } from '../src/npm.js';

const LOCAL = path.join('.claude', 'settings.local.json');
const SHARED = path.join('.claude', 'settings.json');

/** A project with .claude/settings.local.json and `files`: each path's text, or null for a folder. */
async function project(t: TestContext, files: Record<string, string | null> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, '.claude'));
  await writeFile(path.join(dir, LOCAL), '{}');
  for (const [name, text] of Object.entries(files)) {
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

const LEFT_OUT: NpmExposure = { result: 'left out' };

// Each checked with a real `npm pack --dry-run` (npm 11.17), in a package with a name and a version.
const IGNORED: [what: string, files: Record<string, string | null>, file: string, expected: NpmExposure][] = [
  ['no ignore files', {}, LOCAL, PACKED],
  ['.npmignore leaves .claude out', { '.npmignore': '.claude\n' }, LOCAL, LEFT_OUT],
  ['.npmignore leaves the file out by its path', { '.npmignore': '.claude/settings.local.json\n' }, LOCAL, LEFT_OUT],
  ['.npmignore leaves the file out by its name, in any folder', { '.npmignore': 'settings.local.json\n' }, LOCAL, LEFT_OUT],
  ['.npmignore leaves out something else', { '.npmignore': 'node_modules\n' }, LOCAL, PACKED],
  ['.gitignore leaves .claude out when there is no .npmignore', { '.gitignore': '.claude\n' }, LOCAL, LEFT_OUT],
  ['an .npmignore without .claude replaces a .gitignore with it', { '.npmignore': 'node_modules\n', '.gitignore': '.claude\n' }, LOCAL, PACKED],
  ['an empty .npmignore replaces a .gitignore too', { '.npmignore': '', '.gitignore': '.claude\n' }, LOCAL, PACKED],
  ['.claude/.npmignore leaves the file out', { '.claude/.npmignore': 'settings.local.json\n' }, LOCAL, LEFT_OUT],
  ['.claude/.gitignore leaves the file out', { '.claude/.gitignore': 'settings.local.json\n' }, LOCAL, LEFT_OUT],
  [
    '.claude/.npmignore replaces .claude/.gitignore',
    { '.claude/.npmignore': 'other.json\n', '.claude/.gitignore': 'settings.local.json\n' },
    LOCAL,
    PACKED,
  ],
  [
    '.claude/.npmignore takes back what the top .gitignore leaves out',
    { '.gitignore': 'settings.local.json\n', '.claude/.npmignore': '!settings.local.json\n' },
    LOCAL,
    PACKED,
  ],
  [
    "the top .npmignore doesn't replace .claude/.gitignore",
    { '.npmignore': 'node_modules\n', '.claude/.gitignore': 'settings.local.json\n' },
    LOCAL,
    LEFT_OUT,
  ],
  ['.NPMIGNORE in capitals is not read', { '.NPMIGNORE': '.claude\n' }, LOCAL, PACKED],
  ['.claude/.ignore is not read', { '.claude/.ignore': 'settings.local.json\n' }, LOCAL, PACKED],
  [
    '.claude/.npmignore leaves out the local settings file, not the other one',
    { '.claude/settings.json': '{}', '.claude/.npmignore': 'settings.local.json\n' },
    SHARED,
    PACKED,
  ],
  // npm never enters a folder that the rules above it leave out, so it reads nothing in it.
  ['.claude is left out, so a folder named .claude/.npmignore is never read', { '.npmignore': '.claude\n', '.claude/.npmignore': null }, LOCAL, LEFT_OUT],
  // npm reads every ignore file in a folder, then follows only the first.
  [
    'a .gitignore that .npmignore overrides is read but never matched, so a rule too large to match is no error',
    { '.npmignore': 'node_modules\n', '.gitignore': `${'a'.repeat(65536)}\n` },
    LOCAL,
    PACKED,
  ],
  ['a file that is not there is not packed', {}, SHARED, LEFT_OUT],
];

for (const [what, files, file, expected] of IGNORED) {
  test(`what npm would publish, by its ignore files: ${what}`, async (t) => {
    const dir = await project(t, { 'package.json': PACKAGE, ...files });
    assert.deepEqual(await npmExposure(dir, path.join(dir, file)), expected);
  });
}

test("a private package's ignore files are never read", async (t) => {
  const dir = await project(t, { 'package.json': packageJson({ private: true }), '.npmignore': null });
  assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), PRIVATE);
});

// npm fails to pack with each of these.
const BAD_IGNORE_FILES: [what: string, files: Record<string, string | null>, message: string | RegExp][] = [
  ['a folder named .npmignore', { '.npmignore': null }, /^\.npmignore could not be read: EISDIR/],
  ['a folder named .claude/.gitignore', { '.claude/.gitignore': null }, /^\.claude\/\.gitignore could not be read: EISDIR/],
  [
    'an .npmignore with a rule too long for npm to read',
    { '.npmignore': `node_modules\n${'a'.repeat(65537)}\n` },
    ".npmignore line 2 is a rule npm can't read (pattern is too long), so npm would fail to pack",
  ],
  // npm reads every ignore file in a folder before it follows only the first.
  [
    'a folder named .gitignore, though .npmignore overrides it',
    { '.npmignore': 'node_modules\n', '.gitignore': null },
    /^\.gitignore could not be read: EISDIR/,
  ],
  [
    'a .claude/.gitignore with a rule too long for npm to read, though .claude/.npmignore overrides it',
    { '.claude/.npmignore': 'other.json\n', '.claude/.gitignore': `${'a'.repeat(65537)}\n` },
    ".claude/.gitignore line 1 is a rule npm can't read (pattern is too long), so npm would fail to pack",
  ],
  // npm fails on such a rule when it first matches it; the top .npmignore has a line 2 too.
  [
    'a .claude/.gitignore with a rule too large for npm to match',
    { '.npmignore': 'node_modules\ndist\n', '.claude/.gitignore': `other.json\n${'a'.repeat(65536)}\n` },
    ".claude/.gitignore line 2 is a rule npm can't match, so npm would fail to pack",
  ],
];

for (const [what, files, message] of BAD_IGNORE_FILES) {
  test(`${what} can't be checked`, async (t) => {
    const dir = await project(t, { 'package.json': PACKAGE, ...files });
    await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), { name: 'NpmCheckError', message });
  });
}

test("an .npmignore that is a link to nothing can't be checked", async (t) => {
  const dir = await project(t, { 'package.json': PACKAGE });
  await symlink(path.join(dir, 'nowhere'), path.join(dir, '.npmignore'));
  await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), {
    name: 'NpmCheckError',
    message: /^\.npmignore could not be read: ENOENT/,
  });
});

test("a .claude/.npmignore that can't be read can't be checked", { skip: AS_ROOT }, async (t) => {
  const dir = await project(t, { 'package.json': PACKAGE, '.claude/.npmignore': 'settings.local.json\n' });
  await chmod(path.join(dir, '.claude', '.npmignore'), 0o000);
  await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), {
    name: 'NpmCheckError',
    message: /^\.claude\/\.npmignore could not be read: EACCES/,
  });
});

/** Runs `check` while `folder` can be entered but not listed. */
async function unlisted(folder: string, check: () => Promise<void>): Promise<void> {
  await chmod(folder, 0o100);
  try {
    await check();
  } finally {
    await chmod(folder, 0o700);
  }
}

test("a .claude folder that can't be listed can't be checked", { skip: AS_ROOT }, async (t) => {
  const dir = await project(t, { 'package.json': PACKAGE });
  await unlisted(path.join(dir, '.claude'), () =>
    assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), { name: 'NpmCheckError', message: /^Could not list \.claude: EACCES/ }),
  );
});

test("a project folder that can't be listed can't be checked", { skip: AS_ROOT }, async (t) => {
  const dir = await project(t, { 'package.json': PACKAGE });
  await unlisted(dir, () =>
    assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), {
      name: 'NpmCheckError',
      message: /^Could not list the project's folder: EACCES/,
    }),
  );
});

test("a .claude folder that can't be listed is never listed when .claude is left out", { skip: AS_ROOT }, async (t) => {
  const dir = await project(t, { 'package.json': PACKAGE, '.npmignore': '.claude\n' });
  await unlisted(path.join(dir, '.claude'), async () => {
    assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), LEFT_OUT);
  });
});

/**
 * A package with `top` whose .claude is a link to a folder outside it, holding the settings file
 * and `inside`: npm would walk a folder inside the package for itself.
 */
async function linkedClaude(t: TestContext, top: Record<string, string | null>, inside: Record<string, string | null>): Promise<string> {
  const dir = await project(t, { 'package.json': PACKAGE, ...top });
  const real = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(real, { recursive: true, force: true }));
  await writeFile(path.join(real, 'settings.local.json'), '{}');
  for (const [name, text] of Object.entries(inside)) {
    await (text === null ? mkdir(path.join(real, name)) : writeFile(path.join(real, name), text));
  }
  await rm(path.join(dir, '.claude'), { recursive: true });
  await symlink(real, path.join(dir, '.claude'));
  return dir;
}

// npm walks only into real folders and packs only real files: it skips a link, wherever it leads.
test('a .claude that is a link to a folder is never walked into, so nothing in it is packed or read', async (t) => {
  const dir = await linkedClaude(t, {}, { '.npmignore': null });
  assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), LEFT_OUT);
});

test("a .claude that is a link is skipped only after the top folder's ignore files are read", async (t) => {
  const dir = await linkedClaude(t, { '.npmignore': null }, {});
  await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), {
    name: 'NpmCheckError',
    message: /^\.npmignore could not be read: EISDIR/,
  });
});

test('a settings file that is a link to a file is left out', async (t) => {
  const dir = await project(t, { 'package.json': PACKAGE, 'real.json': '{}' });
  await rm(path.join(dir, LOCAL));
  await symlink(path.join(dir, 'real.json'), path.join(dir, LOCAL));
  assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), LEFT_OUT);
});

test('an ignore file that is a link to a file is followed', async (t) => {
  const dir = await project(t, { 'package.json': PACKAGE, 'rules.txt': 'settings.local.json\n' });
  await symlink(path.join(dir, 'rules.txt'), path.join(dir, '.claude', '.npmignore'));
  assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), LEFT_OUT);
});

const DEEP = 'a/b/c.json';
const DEEP_FILES = { a: null, 'a/b': null, [DEEP]: '{}' };

// Each checked with a real `npm pack --dry-run` (npm 11.17). With a files list npm leaves out all
// but what it lists, and follows it in place of the top folder's ignore files.
const FILES_LISTS: [what: string, files: unknown, more: Record<string, string | null>, file: string, expected: NpmExposure][] = [
  ['a folder that is not .claude', ['dist'], { dist: null }, LOCAL, LEFT_OUT],
  ['a folder that is not there', ['dist'], {}, LOCAL, LEFT_OUT],
  ['nothing', [], {}, LOCAL, LEFT_OUT],
  ['null, which is no list', null, {}, LOCAL, PACKED],
  ['false, which is no list', false, {}, LOCAL, PACKED],
  ['.claude', ['.claude'], {}, LOCAL, PACKED],
  ['.claude/', ['.claude/'], {}, LOCAL, PACKED],
  ['./.claude', ['./.claude'], {}, LOCAL, PACKED],
  ['/.claude', ['/.claude'], {}, LOCAL, PACKED],
  ['.claude/*', ['.claude/*'], {}, LOCAL, PACKED],
  ['.c*, a pattern that lets in the folder but nothing in it', ['.c*'], {}, LOCAL, LEFT_OUT],
  ['*', ['*'], {}, LOCAL, PACKED],
  ['*.json', ['*.json'], {}, LOCAL, LEFT_OUT],
  ['the bare file name', ['settings.local.json'], {}, LOCAL, LEFT_OUT],
  ['**/ and the file name', ['**/settings.local.json'], {}, LOCAL, PACKED],
  ['the file', ['.claude/settings.local.json'], {}, LOCAL, PACKED],
  [
    'the file, which .claude/.npmignore cannot leave out',
    ['.claude/settings.local.json'],
    { '.claude/.npmignore': 'settings.local.json\n' },
    LOCAL,
    PACKED,
  ],
  [
    '/ and the file, which .claude/.npmignore cannot leave out either',
    ['/.claude/settings.local.json'],
    { '.claude/.npmignore': 'settings.local.json\n' },
    LOCAL,
    PACKED,
  ],
  ['.claude, whose own .npmignore still leaves the file out', ['.claude'], { '.claude/.npmignore': 'settings.local.json\n' }, LOCAL, LEFT_OUT],
  ['.claude, with a top .npmignore leaving .claude out, which npm skips', ['.claude'], { '.npmignore': '.claude\n' }, LOCAL, PACKED],
  [
    'a folder that is not .claude, with a top .npmignore taking .claude back, which npm skips',
    ['dist'],
    { dist: null, '.npmignore': '!.claude\n' },
    LOCAL,
    LEFT_OUT,
  ],
  ['.claude, then ! and the file', ['.claude', '!.claude/settings.local.json'], {}, LOCAL, LEFT_OUT],
  ['.claude, then ! and the bare file name', ['.claude', '!settings.local.json'], {}, LOCAL, LEFT_OUT],
  ['! and the file, then .claude: npm puts a file it finds last', ['!.claude/settings.local.json', '.claude'], {}, LOCAL, LEFT_OUT],
  ['#.claude, which npm reads as a comment', ['#.claude'], {}, LOCAL, LEFT_OUT],
  ['" .claude ", whose space after the ! npm keeps', [' .claude '], {}, LOCAL, LEFT_OUT],
  ['".claude" as text, which npm takes a character at a time', '.claude', {}, LOCAL, LEFT_OUT],
  ['an empty entry, which is the top folder', [''], {}, LOCAL, PACKED],
  // Seen only further down than .claude/settings.local.json.
  ['a file two folders down, then ! and it: npm puts the later file first', [DEEP, `!${DEEP}`], DEEP_FILES, DEEP, PACKED],
  [
    "a file two folders down, which its folder's .npmignore can leave out",
    [DEEP],
    { ...DEEP_FILES, 'a/b/.npmignore': 'c.json\n' },
    DEEP,
    LEFT_OUT,
  ],
  ['a/*, which npm reads as a/**', ['a/*'], DEEP_FILES, DEEP, PACKED],
];

for (const [what, files, more, file, expected] of FILES_LISTS) {
  test(`what npm would publish, by package.json's files: ${what}`, async (t) => {
    const dir = await project(t, { 'package.json': packageJson({ files }), ...more });
    assert.deepEqual(await npmExposure(dir, path.join(dir, file)), expected);
  });
}

test('a files entry that names a link is skipped, though it would read as a pattern letting everything in', async (t) => {
  const dir = await project(t, { 'package.json': packageJson({ files: ['*'] }), dist: null });
  await symlink(path.join(dir, 'dist'), path.join(dir, '*'));
  assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), LEFT_OUT);
});

test("with a files list, the top folder's ignore files are still read", async (t) => {
  const dir = await project(t, { 'package.json': packageJson({ files: ['dist'] }), '.npmignore': null });
  await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), {
    name: 'NpmCheckError',
    message: /^\.npmignore could not be read: EISDIR/,
  });
});

const NOT_A_LIST = `package.json's "files" is not a list, so npm would fail to pack`;
const NOT_TEXT = `package.json's "files" has an entry that is not text, so npm would fail to pack`;

// npm fails to pack with each of these.
const BAD_FILES_LISTS: [what: string, files: unknown, message: string][] = [
  ['an object', {}, NOT_A_LIST],
  ['true', true, NOT_A_LIST],
  ['a list with a number', ['.claude', 1], NOT_TEXT],
  ['a list with a list', [['.claude']], NOT_TEXT],
  [
    'an entry too long for npm to read',
    ['.claude', 'a'.repeat(65536)],
    `package.json's "files" has a pattern npm can't read (pattern is too long), so npm would fail to pack`,
  ],
  [
    'an entry too large for npm to match, before the one letting in .claude',
    ['a'.repeat(65535), '.claude'],
    `package.json's "files" has a pattern npm can't match, so npm would fail to pack`,
  ],
];

for (const [what, files, message] of BAD_FILES_LISTS) {
  test(`a files list of ${what} can't be checked`, async (t) => {
    const dir = await project(t, { 'package.json': packageJson({ files }) });
    await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), { name: 'NpmCheckError', message });
  });
}

const THE_FILE = '.claude/settings.local.json';
const CLAUDE_LEFT_OUT = { '.npmignore': '.claude\n' };

// Each checked with a real `npm pack --dry-run` (npm 11.17). npm lets in what main, browser and
// bin name at the top, after every other rule there; main and browser as written, bin tidied first.
const NAMED_FILES: [what: string, fields: Record<string, unknown>, more: Record<string, string | null>, expected: NpmExposure][] = [
  ['main as the file', { main: THE_FILE }, CLAUDE_LEFT_OUT, PACKED],
  ['main as ./ and the file, which npm keeps as written', { main: `./${THE_FILE}` }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['main as / and the file', { main: `/${THE_FILE}` }, CLAUDE_LEFT_OUT, PACKED],
  ['main with .. in it', { main: '.claude/../.claude/settings.local.json' }, CLAUDE_LEFT_OUT, PACKED],
  ['main with a \\, which npm reads as an escape', { main: '.claude\\settings.local.json' }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['main in capitals', { main: THE_FILE.toUpperCase() }, CLAUDE_LEFT_OUT, PACKED],
  ['main as a pattern', { main: '.claude/*.json' }, CLAUDE_LEFT_OUT, PACKED],
  ['main as the .claude folder', { main: '.claude' }, CLAUDE_LEFT_OUT, PACKED],
  [
    'main as another file in .claude, which lets in the folder but not the leaving out of it',
    { main: '.claude/hooks/x.js' },
    { ...CLAUDE_LEFT_OUT, '.claude/hooks': null, '.claude/hooks/x.js': 'x' },
    PACKED,
  ],
  ['main empty', { main: '' }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['main as a list of the file, which npm turns into text', { main: [THE_FILE] }, CLAUDE_LEFT_OUT, PACKED],
  ['main as a list of two, which npm joins with a comma', { main: ['dist/index.js', THE_FILE] }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['main as an object', { main: {} }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['main with a line break, whose second line npm reads as leaving out the file', { main: `dist/index.js\n${THE_FILE}` }, {}, LEFT_OUT],
  ['main with spaces around the file', { main: ` ${THE_FILE} ` }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['main as the file, which .claude/.npmignore still leaves out', { main: THE_FILE }, { '.claude/.npmignore': 'settings.local.json\n' }, LEFT_OUT],
  ['main as the bare file name, which npm reads only from the top', { main: 'settings.local.json' }, { '.npmignore': `${THE_FILE}\n` }, LEFT_OUT],
  ['a files list of dist, and main as the file', { files: ['dist'], main: THE_FILE }, { dist: null }, PACKED],
  ['a files list of dist, and main as another file in .claude', { files: ['dist'], main: '.claude/hooks/x.js' }, { dist: null }, LEFT_OUT],
  ['a files list of ! and the file, and main as the file, which npm puts after it', { files: [`!${THE_FILE}`], main: THE_FILE }, {}, PACKED],
  ['browser as the file', { browser: THE_FILE }, CLAUDE_LEFT_OUT, PACKED],
  ['browser as an object', { browser: { a: 'b' } }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['bin as text naming the file', { bin: THE_FILE }, CLAUDE_LEFT_OUT, PACKED],
  ['bin as ./ and the file, which npm tidies', { bin: `./${THE_FILE}` }, CLAUDE_LEFT_OUT, PACKED],
  ['bin as ../ and the file, which npm cuts back to the top', { bin: `../${THE_FILE}` }, CLAUDE_LEFT_OUT, PACKED],
  ['bin with a \\, which npm turns into /', { bin: '.claude\\settings.local.json' }, CLAUDE_LEFT_OUT, PACKED],
  ['bin as ..\\ and the file, which npm turns into / before cutting back', { bin: '..\\.claude\\settings.local.json' }, CLAUDE_LEFT_OUT, PACKED],
  ['bin as the bare file name, which npm reads only from the top', { bin: 'settings.local.json' }, { '.npmignore': `${THE_FILE}\n` }, LEFT_OUT],
  ['bin with a :, which npm turns into /', { bin: '.claude:settings.local.json' }, CLAUDE_LEFT_OUT, PACKED],
  ['bin as a list of ./ and the file', { bin: [`./${THE_FILE}`] }, CLAUDE_LEFT_OUT, PACKED],
  ['bin as an object naming the file', { bin: { x: THE_FILE } }, CLAUDE_LEFT_OUT, PACKED],
  ['bin true, which npm drops', { bin: true }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['bin naming a number, which npm drops', { bin: { x: 1, y: 'dist/index.js' } }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['bin naming the file with no name, which npm drops', { bin: { '': THE_FILE } }, CLAUDE_LEFT_OUT, LEFT_OUT],
  ['bin naming the top, which npm drops', { bin: { x: '/' } }, CLAUDE_LEFT_OUT, LEFT_OUT],
  [
    'bin naming the top as a/x, then the file as x: npm drops a/x before renaming it',
    { bin: { 'a/x': '/', x: THE_FILE } },
    CLAUDE_LEFT_OUT,
    PACKED,
  ],
  [
    'bin naming the file as a/x, then dist as x: npm renames a/x to x over dist',
    { bin: { 'a/x': THE_FILE, x: 'dist/index.js' } },
    CLAUDE_LEFT_OUT,
    PACKED,
  ],
  [
    'bin naming the file as x, then dist as a/x: npm renames a/x to x over the file',
    { bin: { x: THE_FILE, 'a/x': 'dist/index.js' } },
    CLAUDE_LEFT_OUT,
    LEFT_OUT,
  ],
  [
    'bin naming the file as a/x, then dist as b/x: npm renames both to x, the last over the first',
    { bin: { 'a/x': THE_FILE, 'b/x': 'dist/index.js' } },
    CLAUDE_LEFT_OUT,
    LEFT_OUT,
  ],
  ['bin with a line break, whose second line npm reads as leaving out the file', { bin: { x: `dist/index.js\n${THE_FILE}` } }, {}, LEFT_OUT],
];

for (const [what, fields, more, expected] of NAMED_FILES) {
  test(`what npm would publish, by package.json's ${what}`, async (t) => {
    const dir = await project(t, { 'package.json': packageJson(fields), dist: null, 'dist/index.js': 'x', ...more });
    assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), expected);
  });
}

test('main false lets in nothing, not even a file named false', async (t) => {
  const dir = await project(t, { 'package.json': packageJson({ main: false }), false: 'x', '.npmignore': 'false\n' });
  assert.deepEqual(await npmExposure(dir, path.join(dir, 'false')), LEFT_OUT);
});

// npm fails to pack with each of these.
const BAD_NAMED_FILES: [what: string, fields: Record<string, unknown>, more: Record<string, string | null>, message: string][] = [
  [
    'a main npm cannot turn into text',
    { main: { toString: 1 } },
    {},
    `package.json's "main" can't be turned into text, so npm would fail to pack`,
  ],
  [
    'a browser npm cannot turn into text',
    { browser: [{ toString: 1 }] },
    {},
    `package.json's "browser" can't be turned into text, so npm would fail to pack`,
  ],
  ['a bin list with a number', { bin: [THE_FILE, 1] }, {}, `package.json's "bin" has an entry that is not text, so npm would fail to pack`],
  [
    'a main too long for npm to read',
    { main: 'a'.repeat(65535) },
    {},
    `package.json's "main" has a pattern npm can't read (pattern is too long), so npm would fail to pack`,
  ],
  [
    'a bin too large for npm to match, once .claude is left out',
    { bin: { x: 'a'.repeat(65533) } },
    CLAUDE_LEFT_OUT,
    `package.json's "bin" has a pattern npm can't match, so npm would fail to pack`,
  ],
];

for (const [what, fields, more, message] of BAD_NAMED_FILES) {
  test(`${what} can't be checked`, async (t) => {
    const dir = await project(t, { 'package.json': packageJson(fields), ...more });
    await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), { name: 'NpmCheckError', message });
  });
}

const binIn = (folder: unknown): Record<string, unknown> => ({ directories: { bin: folder } });
const DOT_IN_SUB = { '.npmignore': 'sub\n', 'dist/sub': null, 'dist/sub/.y.js': 'x' };

// Each checked with a real `npm pack --dry-run` (npm 11.17). With no bin, npm makes one of all
// that glob's `**` finds in the folder directories.bin names, and lets each in as bin.
const BIN_FOLDERS: [what: string, fields: Record<string, unknown>, more: Record<string, string | null>, file: string, expected: NpmExposure][] = [
  ['.claude', binIn('.claude'), CLAUDE_LEFT_OUT, LOCAL, PACKED],
  ['./.claude', binIn('./.claude'), CLAUDE_LEFT_OUT, LOCAL, PACKED],
  ['.claude/, whose / npm keeps', binIn('.claude/'), CLAUDE_LEFT_OUT, LOCAL, PACKED],
  ['dist/../.claude', binIn('dist/../.claude'), CLAUDE_LEFT_OUT, LOCAL, PACKED],
  ['.claude, with bin empty', { ...binIn('.claude'), bin: '' }, CLAUDE_LEFT_OUT, LOCAL, PACKED],
  ['.claude, with bin set, which npm follows instead', { ...binIn('.claude'), bin: { x: 'dist/index.js' } }, CLAUDE_LEFT_OUT, LOCAL, LEFT_OUT],
  ['.claude, with bin true, which npm follows instead and drops', { ...binIn('.claude'), bin: true }, CLAUDE_LEFT_OUT, LOCAL, LEFT_OUT],
  ['a number, with bin set, so npm never reads it', { ...binIn(1), bin: { x: 'dist/index.js' } }, CLAUDE_LEFT_OUT, LOCAL, LEFT_OUT],
  ['empty', binIn(''), CLAUDE_LEFT_OUT, LOCAL, LEFT_OUT],
  ['.claude as directories itself, not its bin', { directories: '.claude' }, CLAUDE_LEFT_OUT, LOCAL, LEFT_OUT],
  ['null as directories', { directories: null }, CLAUDE_LEFT_OUT, LOCAL, LEFT_OUT],
  ['a folder that is not there', binIn('nope'), CLAUDE_LEFT_OUT, LOCAL, LEFT_OUT],
  ['the top, where glob skips .claude as it starts with .', binIn('.'), CLAUDE_LEFT_OUT, LOCAL, LEFT_OUT],
  ['.claude, which .claude/.npmignore still leaves out', binIn('.claude'), { '.claude/.npmignore': 'settings.local.json\n' }, LOCAL, LEFT_OUT],
  [
    '?claude, a folder whose name npm reads as a pattern',
    binIn('?claude'),
    { ...CLAUDE_LEFT_OUT, '?claude': null, '?claude/settings.local.json': '{}' },
    LOCAL,
    PACKED,
  ],
  ['dist, where glob finds a folder, letting in a file in it starting with .', binIn('dist'), DOT_IN_SUB, 'dist/sub/.y.js', PACKED],
  ['nothing, the same project without it', {}, DOT_IN_SUB, 'dist/sub/.y.js', LEFT_OUT],
  [
    'dist, where glob finds a file a folder down named with a :, which npm turns into /',
    binIn('dist'),
    { '.npmignore': '.b\n', 'dist/n': null, 'dist/n/q': null, 'dist/n/q/.b': 'x', 'dist/n/q:.b': 'x' },
    'dist/n/q/.b',
    PACKED,
  ],
];

for (const [what, fields, more, file, expected] of BIN_FOLDERS) {
  test(`what npm would publish, by package.json's directories.bin: ${what}`, async (t) => {
    const dir = await project(t, { 'package.json': packageJson(fields), dist: null, 'dist/index.js': 'x', ...more });
    assert.deepEqual(await npmExposure(dir, path.join(dir, file)), expected);
  });
}

test('directories.bin naming a link to .claude lets in nothing, as npm never walks into a link', async (t) => {
  const dir = await project(t, { 'package.json': packageJson(binIn('link')), ...CLAUDE_LEFT_OUT });
  await symlink(path.join(dir, '.claude'), path.join(dir, 'link'));
  assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), LEFT_OUT);
});

test('a link in the directories.bin folder is not walked into, as glob does not', async (t) => {
  const dir = await project(t, {
    'package.json': packageJson(binIn('dist')),
    '.npmignore': 'y.js\n',
    dist: null,
    'dist/.a': null,
    'dist/.a/y.js': 'x',
    other: null,
    'other/y.js': 'x',
  });
  // Walked into, it would let in dist/??/y.js, which dist/.a/y.js matches.
  await symlink(path.join(dir, 'other'), path.join(dir, 'dist', '??'));
  assert.deepEqual(await npmExposure(dir, path.join(dir, 'dist', '.a', 'y.js')), LEFT_OUT);
});

test("a directories.bin folder that can't be listed is taken as empty, as glob takes it", { skip: AS_ROOT }, async (t) => {
  const dir = await project(t, { 'package.json': packageJson(binIn('locked')), locked: null, '.npmignore': 'locked\n.claude\n' });
  await unlisted(path.join(dir, 'locked'), async () => {
    assert.deepEqual(await npmExposure(dir, path.join(dir, LOCAL)), LEFT_OUT);
  });
});

test("a directories.bin that is not text can't be checked", async (t) => {
  const dir = await project(t, { 'package.json': packageJson(binIn(1)) });
  await assert.rejects(npmExposure(dir, path.join(dir, LOCAL)), {
    name: 'NpmCheckError',
    message: `package.json's "directories.bin" is not text, so npm would fail to pack`,
  });
});
