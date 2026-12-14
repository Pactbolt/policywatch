import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanSettings } from '../src/scan.js';

// Every secret here is fake. Tokens with a known prefix are joined at run time,
// so no secret scanner mistakes this file for a leak.
const GITHUB_TOKEN = ['gh', 'p_', 'notarealtoken00000000'].join('');
const SECRET = 'not-a-real-pass-1';

/** A project whose `.claude` folder holds `files`, named relative to it. */
async function project(t: TestContext, files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries(files)) {
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await writeFile(path.join(dir, '.claude', name), contents);
  }
  return dir;
}

const LOCAL = 'settings.local.json';
const SHARED = 'settings.json';

function inClaude(dir: string, name: string): string {
  return path.join(dir, '.claude', name);
}

// These temporary projects aren't in a repository, a Docker build context or an npm package, so
// those are the answers for each file that exists.
const NO_REPOSITORY = 'no repository';
const NOT_BUILT = { docker: { result: 'no docker' }, npm: { result: 'no package' } } as const;
const OUTSIDE = { git: NO_REPOSITORY, ...NOT_BUILT } as const;

test('a project with no settings files has both reported missing, the local file first, and only the other one shared', async (t) => {
  const dir = await project(t);
  assert.deepEqual(await scanSettings(dir), [
    { file: inClaude(dir, LOCAL), shared: false, result: 'missing' },
    { file: inClaude(dir, SHARED), shared: true, result: 'missing' },
  ]);
});

test('ordinary settings in both files are checked and hold no secrets', async (t) => {
  const settings = JSON.stringify({ permissions: { allow: ['Bash(npm test)'] }, env: { NODE_ENV: 'test' }, hooks: {} });
  const dir = await project(t, { [LOCAL]: settings, [SHARED]: settings });
  assert.deepEqual(await scanSettings(dir), [
    { file: inClaude(dir, LOCAL), shared: false, result: 'checked', findings: [], ...OUTSIDE },
    { file: inClaude(dir, SHARED), shared: true, result: 'checked', findings: [], ...OUTSIDE },
  ]);
});

test('secrets in either file are found by their place', async (t) => {
  const dir = await project(t, {
    [LOCAL]: JSON.stringify({ permissions: { allow: ['Bash(npm test)', `Bash(deploy ${GITHUB_TOKEN})`] } }),
    [SHARED]: JSON.stringify({ env: { DB_PASSWORD: SECRET } }),
  });
  const scans = await scanSettings(dir);
  assert.deepEqual(scans, [
    {
      file: inClaude(dir, LOCAL),
      shared: false,
      result: 'checked',
      findings: [{ field: 'allow', index: 1, kinds: ['known token prefix'] }],
      ...OUTSIDE,
    },
    {
      file: inClaude(dir, SHARED),
      shared: true,
      result: 'checked',
      findings: [{ field: 'env', name: 'DB_PASSWORD', kinds: ['credential assignment'] }],
      ...OUTSIDE,
    },
  ]);
  assert.ok(!JSON.stringify(scans).includes(SECRET));
});

test('an env value that is not a string is checked as the JSON it is written as', async (t) => {
  const env = { MAX_THINKING_TOKENS: 31999, DEPLOY: { token: GITHUB_TOKEN }, DEBUG: true, NOTHING: null };
  const dir = await project(t, { [LOCAL]: JSON.stringify({ env }) });
  assert.deepEqual((await scanSettings(dir))[0], {
    file: inClaude(dir, LOCAL),
    shared: false,
    result: 'checked',
    findings: [{ field: 'env', name: 'DEPLOY', kinds: ['known token prefix', 'credential assignment'] }],
    ...OUTSIDE,
  });
});

test('a file that is not valid JSON is not checked, and the reason never quotes it', async (t) => {
  const dir = await project(t, {
    // JSON.parse's own message for this quotes the text around the error: part of the secret.
    [LOCAL]: `{"env": {"DB_PASSWORD": ${SECRET}}}`,
    [SHARED]: JSON.stringify({ env: { DB_PASSWORD: SECRET } }),
  });
  assert.deepEqual(await scanSettings(dir), [
    { file: inClaude(dir, LOCAL), shared: false, result: 'unchecked', reason: 'not valid JSON', ...OUTSIDE },
    {
      file: inClaude(dir, SHARED),
      shared: true,
      result: 'checked',
      findings: [{ field: 'env', name: 'DB_PASSWORD', kinds: ['credential assignment'] }],
      ...OUTSIDE,
    },
  ]);
});

const NOT_SETTINGS: [what: string, json: unknown, place: string][] = [
  ['env is a list', { env: [`DB_PASSWORD=${SECRET}`] }, 'expected record, received array\n  → at env'],
  ['a rule is not a string', { permissions: { allow: ['Bash(npm test)', 12345678] } }, 'expected string, received number\n  → at permissions.allow[1]'],
  ['the file is a list', [`DB_PASSWORD=${SECRET}`], 'expected object, received array'],
];

for (const [what, json, place] of NOT_SETTINGS) {
  test(`a file is not checked when ${what}, and the reason names the place but not the value`, async (t) => {
    const dir = await project(t, { [LOCAL]: JSON.stringify(json) });
    const [scan] = await scanSettings(dir);
    assert.deepEqual(scan, {
      file: inClaude(dir, LOCAL),
      shared: false,
      result: 'unchecked',
      reason: `not a valid Claude Code settings file:\n✖ Invalid input: ${place}`,
      ...OUTSIDE,
    });
  });
}

test('a settings path that cannot be read as a file is not checked, with the reason', async (t) => {
  const dir = await project(t);
  await mkdir(inClaude(dir, LOCAL), { recursive: true });
  const [scan] = await scanSettings(dir);
  assert.deepEqual(scan, {
    file: inClaude(dir, LOCAL),
    shared: false,
    result: 'unchecked',
    reason: 'could not be read: EISDIR: illegal operation on a directory, read',
    ...OUTSIDE,
  });
});

/** An environment that runs git without the user's own config or ignore files. */
function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const home = path.join(root, 'home');
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

/** A project that is a git repository, with `files` in its `.claude` folder. */
async function repoProject(t: TestContext, files: Record<string, string>) {
  const dir = await project(t, files);
  const env = isolatedEnv(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
  git('init', '-q');
  return { dir, env, git };
}

test("each settings file in a repository gets git's answer about it", async (t) => {
  const { dir, env, git } = await repoProject(t, { [LOCAL]: '{}', [SHARED]: '{}' });
  git('add', '.claude/settings.local.json');
  assert.deepEqual(await scanSettings(dir, env), [
    { file: inClaude(dir, LOCAL), shared: false, result: 'checked', findings: [], git: 'tracked', ...NOT_BUILT },
    { file: inClaude(dir, SHARED), shared: true, result: 'checked', findings: [], git: 'not ignored', ...NOT_BUILT },
  ]);
});

test("a file that could not be checked for secrets still gets git's answer", async (t) => {
  const { dir, env } = await repoProject(t, { [LOCAL]: 'not json' });
  await writeFile(path.join(dir, '.gitignore'), '.claude/settings.local.json\n');
  const [scan] = await scanSettings(dir, env);
  assert.deepEqual(scan, {
    file: inClaude(dir, LOCAL),
    shared: false,
    result: 'unchecked',
    reason: 'not valid JSON',
    git: 'ignored on this machine only',
    ...NOT_BUILT,
  });
});

test('when git cannot answer, the scan still finishes and says why for each file', async (t) => {
  const { dir, env } = await repoProject(t, { [LOCAL]: '{}', [SHARED]: 'not json' });
  const scans = await scanSettings(dir, { ...env, PATH: '' });
  assert.deepEqual(
    scans.map((scan) => (scan.result === 'missing' ? scan.result : [scan.result, scan.git])),
    [
      ['checked', { error: 'Could not run git: spawn git ENOENT' }],
      ['unchecked', { error: 'Could not run git: spawn git ENOENT' }],
    ],
  );
});

/** A project with `top` at its top, such as a Dockerfile, and `files` in its `.claude` folder. */
async function builtProject(t: TestContext, top: Record<string, string>, files: Record<string, string>): Promise<string> {
  const dir = await project(t, files);
  for (const [name, contents] of Object.entries(top)) {
    await writeFile(path.join(dir, name), contents);
  }
  return dir;
}

test("each settings file in a Docker build context and an npm package gets their answers, even one not checked for secrets", async (t) => {
  const dir = await builtProject(
    t,
    {
      Dockerfile: 'FROM scratch\n',
      '.dockerignore': '.claude/settings.local.json\n',
      'package.json': JSON.stringify({ name: 'probe', version: '1.0.0' }),
      '.npmignore': 'settings.local.json\n',
    },
    { [LOCAL]: '{}', [SHARED]: 'not json' },
  );
  assert.deepEqual(await scanSettings(dir), [
    {
      file: inClaude(dir, LOCAL),
      shared: false,
      result: 'checked',
      findings: [],
      git: NO_REPOSITORY,
      docker: { result: 'left out' },
      npm: { result: 'left out' },
    },
    {
      file: inClaude(dir, SHARED),
      shared: true,
      result: 'unchecked',
      reason: 'not valid JSON',
      git: NO_REPOSITORY,
      docker: { result: 'sent', ignoreFiles: ['.dockerignore'] },
      npm: { result: 'packed' },
    },
  ]);
});

test("when Docker's or npm's answer is unknown, the scan still finishes and says why for each file", async (t) => {
  const dir = await builtProject(t, { Dockerfile: 'FROM scratch\n', '.dockerignore': '!\n', 'package.json': 'not json' }, {
    [LOCAL]: '{}',
    [SHARED]: 'not json',
  });
  const docker = { error: '.dockerignore line 1 is not a pattern Docker accepts, so Docker would refuse to build' };
  const npm = { error: 'package.json is not valid JSON, so npm would fail to pack' };
  assert.deepEqual(
    (await scanSettings(dir)).map((scan) => (scan.result === 'missing' ? scan.result : [scan.result, scan.docker, scan.npm])),
    [
      ['checked', docker, npm],
      ['unchecked', docker, npm],
    ],
  );
});
