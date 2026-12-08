import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  acceptBaseline,
  BaselineExistsError,
  baselinePath,
  hashPermissions,
  initBaseline,
  readBaseline,
  revertSettings,
  settingsPath,
} from '../src/baseline.js';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A project directory whose `.claude/settings.local.json` holds `contents`. */
async function project(t: TestContext, contents: string): Promise<string> {
  const dir = await tempDir(t);
  await mkdir(path.join(dir, '.claude'));
  await writeFile(settingsPath(dir), contents);
  return dir;
}

const settings = {
  permissions: { allow: ['Bash(npm test)'], deny: ['Read(./secrets/**)'], ask: ['Read(./.env)'] },
  hooks: { PreToolUse: [] },
};

test('init saves only the permissions, with their hash, in a file for this project', async (t) => {
  const dir = await project(t, JSON.stringify(settings));
  const stateDir = await tempDir(t);
  const { file } = await initBaseline(dir, stateDir);

  const projectDir = await realpath(dir);
  assert.equal(file, baselinePath(stateDir, projectDir));
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    version: 1,
    projectDir,
    hash: hashPermissions(settings.permissions),
    permissions: settings.permissions,
  });
});

test('the baseline file and its directory are readable only by the owner', async (t) => {
  const { file } = await initBaseline(await project(t, JSON.stringify(settings)), await tempDir(t));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
});

test('each project gets its own baseline, and no temporary files are left', async (t) => {
  const stateDir = await tempDir(t);
  const a = await initBaseline(await project(t, '{"permissions":{"deny":["A"]}}'), stateDir);
  const b = await initBaseline(await project(t, '{"permissions":{"deny":["B"]}}'), stateDir);
  assert.notEqual(a.file, b.file);
  assert.deepEqual(
    (await readdir(path.dirname(a.file))).sort(),
    [path.basename(a.file), path.basename(b.file)].sort(),
  );
});

test('init refuses to replace an existing baseline', async (t) => {
  const dir = await project(t, JSON.stringify(settings));
  const stateDir = await tempDir(t);
  const { file } = await initBaseline(dir, stateDir);
  const saved = await readFile(file, 'utf8');

  await writeFile(settingsPath(dir), '{"permissions":{}}');
  await assert.rejects(initBaseline(dir, stateDir), BaselineExistsError);
  assert.equal(await readFile(file, 'utf8'), saved);
});

test('a settings file without permissions gives an empty baseline', async (t) => {
  const { baseline } = await initBaseline(await project(t, '{"model":"x"}'), await tempDir(t));
  assert.deepEqual(baseline.permissions, {});
});

test('the hash ignores key order but changes when a rule changes', () => {
  assert.equal(
    hashPermissions({ deny: ['A'], ask: ['B'] }),
    hashPermissions({ ask: ['B'], deny: ['A'] }),
  );
  assert.notEqual(hashPermissions({ deny: ['A'] }), hashPermissions({ deny: ['A2'] }));
});

test('the hash format is fixed, so baselines saved by earlier versions still pass their check', () => {
  const expected = createHash('sha256').update('{"ask":["B"],"deny":["A"]}').digest('hex');
  assert.equal(hashPermissions({ deny: ['A'], ask: ['B'] }), expected);
});

test('init rejects a missing settings file', async (t) => {
  await assert.rejects(initBaseline(await tempDir(t), await tempDir(t)), {
    name: 'SettingsFileError',
    message: /^No settings file at .*settings\.local\.json$/,
  });
});

const invalidSettings: [label: string, contents: string, message: RegExp][] = [
  ['not valid JSON', '{"permissions":', /is not valid JSON/],
  ['not a JSON object', '[]', /is not a valid Claude Code settings file/],
  ['a deny list that is not an array', '{"permissions":{"deny":"Read(./.env)"}}', /permissions\.deny/],
];

for (const [label, contents, message] of invalidSettings) {
  test(`init rejects a settings file that is ${label}`, async (t) => {
    await assert.rejects(initBaseline(await project(t, contents), await tempDir(t)), {
      name: 'SettingsFileError',
      message,
    });
  });
}

// A fake secret in a file that isn't valid JSON. The parser's own message
// quotes the text around the error, so it would print part of the secret.
const SECRET = 'not-a-real-pass-1';
const BROKEN_AROUND_SECRET = `{"permissions": {"allow": ["Bash(login password=${SECRET})"]}, "env": {"DB_PASSWORD": ${SECRET}}}`;

test("the parser's own message for the broken file quotes part of its secret", () => {
  assert.throws(() => JSON.parse(BROKEN_AROUND_SECRET), /not-a-real/);
});

test('init rejects a settings file that is not valid JSON without quoting it, even in its cause', async (t) => {
  const dir = await project(t, BROKEN_AROUND_SECRET);
  const error: unknown = await initBaseline(dir, await tempDir(t)).catch((reason: unknown) => reason);
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'SettingsFileError');
  assert.equal(error.message, `${settingsPath(await realpath(dir))} is not valid JSON`);
  assert.equal(error.cause, undefined);
});

test('readBaseline returns what init saved', async (t) => {
  const dir = await project(t, JSON.stringify(settings));
  const stateDir = await tempDir(t);
  const { baseline } = await initBaseline(dir, stateDir);
  assert.deepEqual(await readBaseline(dir, stateDir), baseline);
});

test('readBaseline says to run init when there is no baseline', async (t) => {
  await assert.rejects(readBaseline(await tempDir(t), await tempDir(t)), {
    name: 'BaselineMissingError',
    message: /^No baseline for .*\. Run 'policywatch init' first\.$/,
  });
});

test('readBaseline rejects a baseline whose permissions no longer match its hash', async (t) => {
  const dir = await project(t, JSON.stringify(settings));
  const stateDir = await tempDir(t);
  const { file, baseline } = await initBaseline(dir, stateDir);

  const edited = { ...baseline, permissions: { ...baseline.permissions, deny: [] } };
  await writeFile(file, JSON.stringify(edited));
  await assert.rejects(readBaseline(dir, stateDir), {
    name: 'BaselineFileError',
    message: /don't match its hash/,
  });
});

test("readBaseline rejects another project's baseline copied into place", async (t) => {
  const stateDir = await tempDir(t);
  const other = await initBaseline(await project(t, JSON.stringify(settings)), stateDir);
  const dir = await project(t, JSON.stringify(settings));

  await copyFile(other.file, baselinePath(stateDir, await realpath(dir)));
  await assert.rejects(readBaseline(dir, stateDir), {
    name: 'BaselineFileError',
    message: /is the baseline for .*, not /,
  });
});

test('readBaseline rejects a file that is not a baseline', async (t) => {
  const dir = await project(t, JSON.stringify(settings));
  const stateDir = await tempDir(t);
  const { file } = await initBaseline(dir, stateDir);

  await writeFile(file, '{"permissions":{}}');
  await assert.rejects(readBaseline(dir, stateDir), {
    name: 'BaselineFileError',
    message: /is not a valid policywatch baseline/,
  });
});

/** A project with `settings` saved as its baseline. */
async function projectWithBaseline(t: TestContext) {
  const dir = await project(t, JSON.stringify(settings));
  const stateDir = await tempDir(t);
  const { file } = await initBaseline(dir, stateDir);
  return { dir, stateDir, file };
}

test('readBaseline rejects a baseline that is not valid JSON without quoting it', async (t) => {
  const { dir, stateDir, file } = await projectWithBaseline(t);
  await writeFile(file, BROKEN_AROUND_SECRET);
  await assert.rejects(readBaseline(dir, stateDir), {
    name: 'BaselineFileError',
    message: `${file} is not valid JSON`,
  });
});

async function readSettingsJson(dir: string): Promise<unknown> {
  return JSON.parse(await readFile(settingsPath(dir), 'utf8'));
}

test('revert restores the baseline permissions and keeps the other settings', async (t) => {
  const { dir, stateDir } = await projectWithBaseline(t);
  const drifted = { ...settings, permissions: { allow: ['Bash(*)'] }, env: { MODE: 'x' } };
  await writeFile(settingsPath(dir), JSON.stringify(drifted));

  const { corruption } = await revertSettings(dir, stateDir);
  assert.equal(corruption, undefined);
  assert.deepEqual(await readSettingsJson(dir), { ...drifted, permissions: settings.permissions });
});

test('revert recreates a deleted settings file and its folder', async (t) => {
  const { dir, stateDir } = await projectWithBaseline(t);
  await rm(path.join(dir, '.claude'), { recursive: true });

  await revertSettings(dir, stateDir);
  assert.deepEqual(await readSettingsJson(dir), { permissions: settings.permissions });
});

const corruptSettings: [label: string, contents: string, reason: RegExp][] = [
  ['not valid JSON', '{"permissions":', /^not valid JSON$/],
  ['not valid JSON around a secret', BROKEN_AROUND_SECRET, /^not valid JSON$/],
  ['JSON but not an object', '["Read(./.env)"]', /^valid JSON, but not an object$/],
];

for (const [label, contents, reason] of corruptSettings) {
  test(`revert replaces a settings file that is ${label}, and says why`, async (t) => {
    const { dir, stateDir } = await projectWithBaseline(t);
    await writeFile(settingsPath(dir), contents);

    const { corruption } = await revertSettings(dir, stateDir);
    assert.match(corruption ?? '', reason);
    assert.deepEqual(await readSettingsJson(dir), { permissions: settings.permissions });
  });
}

test('revert keeps the other settings when only the permissions block is malformed', async (t) => {
  const { dir, stateDir } = await projectWithBaseline(t);
  await writeFile(settingsPath(dir), JSON.stringify({ ...settings, permissions: { deny: 'none' } }));

  const { corruption } = await revertSettings(dir, stateDir);
  assert.equal(corruption, undefined);
  assert.deepEqual(await readSettingsJson(dir), settings);
});

test('revert reports the permissions block it replaced, exactly as found', async (t) => {
  const { dir, stateDir } = await projectWithBaseline(t);
  const drifted = { allow: ['Bash(*)'], defaultMode: 'bypassPermissions' };
  await writeFile(settingsPath(dir), JSON.stringify({ ...settings, permissions: drifted }));

  const { replaced } = await revertSettings(dir, stateDir);
  assert.deepEqual(replaced, drifted);
});

test('revert reports a malformed permissions block exactly as found', async (t) => {
  const { dir, stateDir } = await projectWithBaseline(t);
  await writeFile(settingsPath(dir), JSON.stringify({ ...settings, permissions: { deny: 'none' } }));

  const { replaced } = await revertSettings(dir, stateDir);
  assert.deepEqual(replaced, { deny: 'none' });
});

/** Settings files that hold no permissions block for revert to replace. */
const NOTHING_TO_REPLACE: [label: string, prepare: (dir: string) => Promise<void>][] = [
  ['the file is missing', (dir) => rm(settingsPath(dir))],
  ['the file has no permissions key', (dir) => writeFile(settingsPath(dir), '{"model":"default"}')],
  ['the file is not valid JSON', (dir) => writeFile(settingsPath(dir), '{"permissions":')],
  ['the file is JSON but not an object', (dir) => writeFile(settingsPath(dir), '["Read(./.env)"]')],
];

for (const [label, prepare] of NOTHING_TO_REPLACE) {
  test(`revert reports nothing replaced when ${label}`, async (t) => {
    const { dir, stateDir } = await projectWithBaseline(t);
    await prepare(dir);

    const { replaced } = await revertSettings(dir, stateDir);
    assert.equal(replaced, undefined);
  });
}

test('revert refuses to restore from a baseline that fails its hash check', async (t) => {
  const { dir, stateDir, file } = await projectWithBaseline(t);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...saved, permissions: {} }));
  await writeFile(settingsPath(dir), '{"permissions":{}}');

  await assert.rejects(revertSettings(dir, stateDir), { name: 'BaselineFileError' });
  assert.equal(await readFile(settingsPath(dir), 'utf8'), '{"permissions":{}}');
});

test('accept replaces the baseline with the current permissions', async (t) => {
  const { dir, stateDir } = await projectWithBaseline(t);
  const current = { deny: ['Read(./secrets/**)'], allow: ['Bash(*)'] };
  await writeFile(settingsPath(dir), JSON.stringify({ permissions: current }));

  await acceptBaseline(dir, stateDir);
  assert.deepEqual((await readBaseline(dir, stateDir)).permissions, current);
});

test('accept shows the drift it approves, before it saves', async (t) => {
  const { dir, stateDir, file } = await projectWithBaseline(t);
  const before = await readFile(file, 'utf8');
  const drifted = { deny: settings.permissions.deny, allow: ['Bash(*)'] };
  await writeFile(settingsPath(dir), JSON.stringify({ permissions: drifted }));

  const reviews: unknown[] = [];
  await acceptBaseline(dir, stateDir, (changes) => {
    reviews.push(changes);
    assert.equal(readFileSync(file, 'utf8'), before, 'the baseline was saved before the review');
  });
  assert.deepEqual(reviews, [
    [
      { kind: 'removed', field: 'ask', value: 'Read(./.env)' },
      { kind: 'added', field: 'allow', value: 'Bash(*)' },
    ],
  ]);
  assert.deepEqual((await readBaseline(dir, stateDir)).permissions, drifted);
});

test('accept shows no changes when nothing drifted', async (t) => {
  const { dir, stateDir } = await projectWithBaseline(t);
  const reviews: unknown[] = [];
  await acceptBaseline(dir, stateDir, (changes) => reviews.push(changes));
  assert.deepEqual(reviews, [[]]);
});

test('accept recovers from a damaged baseline', async (t) => {
  const { dir, stateDir, file } = await projectWithBaseline(t);
  await writeFile(file, 'not json');

  const reviews: unknown[] = [];
  await acceptBaseline(dir, stateDir, (changes) => reviews.push(changes));
  assert.deepEqual(reviews, [undefined], 'a damaged baseline has nothing to compare with');
  assert.deepEqual((await readBaseline(dir, stateDir)).permissions, settings.permissions);
});

test('accept treats a deleted settings file as no rules', async (t) => {
  const { dir, stateDir } = await projectWithBaseline(t);
  await rm(settingsPath(dir));

  await acceptBaseline(dir, stateDir);
  assert.deepEqual((await readBaseline(dir, stateDir)).permissions, {});
});

test('accept refuses a settings file it cannot parse, and keeps the old baseline', async (t) => {
  const { dir, stateDir, file } = await projectWithBaseline(t);
  const saved = await readFile(file, 'utf8');
  await writeFile(settingsPath(dir), '{"permissions":');

  await assert.rejects(acceptBaseline(dir, stateDir), { name: 'SettingsFileError' });
  assert.equal(await readFile(file, 'utf8'), saved);
});
