import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dockerExposure, type DockerExposure } from '../src/docker.js';

const LOCAL = path.join('.claude', 'settings.local.json');
const SHARED = path.join('.claude', 'settings.json');

/** A project with both settings files, and at its top `top`: a file's text, or null for a folder. */
async function project(t: TestContext, top: Record<string, string | null> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, '.claude'));
  await writeFile(path.join(dir, LOCAL), '{}');
  await writeFile(path.join(dir, SHARED), '{}');
  for (const [name, text] of Object.entries(top)) {
    await (text === null ? mkdir(path.join(dir, name)) : writeFile(path.join(dir, name), text));
  }
  return dir;
}

const SENT: DockerExposure = { result: 'sent', ignoreFiles: ['.dockerignore'] };
const LEFT_OUT: DockerExposure = { result: 'left out' };
const NO_DOCKER: DockerExposure = { result: 'no docker' };
// Root can read any file, so a file it can't read can't be made.
const AS_ROOT = process.getuid?.() === 0 && 'root can read any file';

// Each, alone at the top of a project, is a sign that it is a Docker build context.
const SIGNS = [
  'Dockerfile',
  'app.Dockerfile',
  'Dockerfile.dev',
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
  '.dockerignore',
];

for (const name of SIGNS) {
  test(`${name} is a sign of Docker, and with nothing left out a build sends the file`, async (t) => {
    const dir = await project(t, { [name]: '' });
    assert.deepEqual(await dockerExposure(dir, path.join(dir, LOCAL)), SENT);
  });
}

const NOT_SIGNS: [what: string, top: Record<string, string | null>][] = [
  ['nothing at the top but .claude', {}],
  ['a name that only starts like a Dockerfile', { Dockerfiles: '' }],
  ['a name that only ends like one', { 'my-Dockerfile': '' }],
  ['a compose file Docker Compose does not look for', { 'docker-compose.json': '' }],
  ["a Dockerfile's own ignore file, with no Dockerfile", { 'Dockerfile.dockerignore': '' }],
  ['a folder named like a Dockerfile', { 'Dockerfile.d': null }],
  ['a folder named .dockerignore', { '.dockerignore': null }],
];

for (const [what, top] of NOT_SIGNS) {
  test(`no sign of Docker: ${what}`, async (t) => {
    const dir = await project(t, top);
    assert.deepEqual(await dockerExposure(dir, path.join(dir, LOCAL)), NO_DOCKER);
  });
}

// Each checked with a real Docker build (Docker 27.4, BuildKit).
const WITH_A_DOCKERIGNORE: [what: string, top: Record<string, string | null>, file: string, expected: DockerExposure][] = [
  ['.dockerignore leaves .claude out', { Dockerfile: '', '.dockerignore': '.claude\n' }, LOCAL, LEFT_OUT],
  ['.dockerignore leaves the file out', { Dockerfile: '', '.dockerignore': '.claude/settings.local.json\n' }, LOCAL, LEFT_OUT],
  ['but not the other settings file', { Dockerfile: '', '.dockerignore': '.claude/settings.local.json\n' }, SHARED, SENT],
  ['.dockerignore leaves out something else', { Dockerfile: '', '.dockerignore': 'node_modules\n' }, LOCAL, SENT],
  ['a compose file and a .dockerignore that leaves .claude out', { 'compose.yaml': '', '.dockerignore': '.claude\n' }, LOCAL, LEFT_OUT],
  ['a folder named .dockerignore is as if there were none', { Dockerfile: '', '.dockerignore': null }, LOCAL, SENT],
  // A Dockerfile's own ignore file, next to it, replaces .dockerignore for a build with that Dockerfile.
  ["the Dockerfile's own file leaves .claude out", { Dockerfile: '', 'Dockerfile.dockerignore': '.claude\n' }, LOCAL, LEFT_OUT],
  ["app.Dockerfile's own file", { 'app.Dockerfile': '', 'app.Dockerfile.dockerignore': '.claude\n' }, LOCAL, LEFT_OUT],
  ["Dockerfile.dev's own file", { 'Dockerfile.dev': '', 'Dockerfile.dev.dockerignore': '.claude\n' }, LOCAL, LEFT_OUT],
  [
    'an empty own file replaces a .dockerignore that leaves .claude out',
    { Dockerfile: '', 'Dockerfile.dockerignore': '', '.dockerignore': '.claude\n' },
    LOCAL,
    { result: 'sent', ignoreFiles: ['Dockerfile.dockerignore'] },
  ],
  ["a Dockerfile doesn't use another's own file", { Dockerfile: '', 'Dockerfile.dev': '', 'Dockerfile.dev.dockerignore': '.claude\n' }, LOCAL, SENT],
  ['an own file with no Dockerfile is not used', { 'compose.yaml': '', 'Dockerfile.dockerignore': '.claude\n' }, LOCAL, SENT],
  [
    ".dockerignore isn't read when each Dockerfile has its own file",
    { Dockerfile: '', 'Dockerfile.dockerignore': '.claude\n', '.dockerignore': '[\n' },
    LOCAL,
    LEFT_OUT,
  ],
  [
    'a folder in place of an own file, so .dockerignore is used',
    { Dockerfile: '', 'Dockerfile.dockerignore': null, '.dockerignore': '.claude\n' },
    LOCAL,
    LEFT_OUT,
  ],
  [
    'each ignore file that would send it is named, in the order of the Dockerfiles',
    { 'app.Dockerfile': '', 'app.Dockerfile.dockerignore': '', Dockerfile: '', 'Dockerfile.dockerignore': '', '.dockerignore': '.claude\n' },
    LOCAL,
    { result: 'sent', ignoreFiles: ['Dockerfile.dockerignore', 'app.Dockerfile.dockerignore'] },
  ],
  ['.dockerignore is named once for two Dockerfiles', { Dockerfile: '', 'Dockerfile.dev': '' }, LOCAL, SENT],
  [
    'an own file that leaves it out is not named',
    { Dockerfile: '', 'Dockerfile.dockerignore': '.claude\n', 'Dockerfile.dev': '' },
    LOCAL,
    SENT,
  ],
];

for (const [what, top, file, expected] of WITH_A_DOCKERIGNORE) {
  test(`what a build sends: ${what}`, async (t) => {
    const dir = await project(t, top);
    assert.deepEqual(await dockerExposure(dir, path.join(dir, file)), expected);
  });
}

test('a Dockerfile is never read, so one that cannot be read changes nothing', { skip: AS_ROOT }, async (t) => {
  const dir = await project(t, { Dockerfile: 'FROM scratch\n', '.dockerignore': '.claude\n' });
  await chmod(path.join(dir, 'Dockerfile'), 0o000);
  assert.deepEqual(await dockerExposure(dir, path.join(dir, LOCAL)), LEFT_OUT);
});

const UNCHECKABLE: [what: string, ignore: string, message: string][] = [
  ['a pattern Docker refuses', 'a\n[\n', '.dockerignore line 2 is not a pattern Docker accepts, so Docker would refuse to build'],
  [
    "a pattern policywatch can't follow",
    '[[:alpha:]]\n',
    ".dockerignore line 1 uses a pattern policywatch can't follow, so it can't tell what Docker sends",
  ],
];

for (const [what, ignore, message] of UNCHECKABLE) {
  test(`a .dockerignore with ${what} can't be checked`, async (t) => {
    const dir = await project(t, { Dockerfile: '', '.dockerignore': ignore });
    await assert.rejects(dockerExposure(dir, path.join(dir, LOCAL)), { name: 'DockerCheckError', message });
  });
}

test("a Dockerfile's own file with a pattern policywatch can't follow can't be checked, and is named", async (t) => {
  const dir = await project(t, { Dockerfile: '', 'Dockerfile.dockerignore': '[[:alpha:]]\n' });
  await assert.rejects(dockerExposure(dir, path.join(dir, LOCAL)), {
    name: 'DockerCheckError',
    message: "Dockerfile.dockerignore line 1 uses a pattern policywatch can't follow, so it can't tell what Docker sends",
  });
});

test("a Dockerfile's own file that can't be read can't be checked", { skip: AS_ROOT }, async (t) => {
  const dir = await project(t, { Dockerfile: '', 'Dockerfile.dockerignore': '.claude\n', '.dockerignore': '.claude\n' });
  await chmod(path.join(dir, 'Dockerfile.dockerignore'), 0o000);
  await assert.rejects(dockerExposure(dir, path.join(dir, LOCAL)), {
    name: 'DockerCheckError',
    message: /^Dockerfile\.dockerignore could not be read: EACCES/,
  });
});

test("a .dockerignore that can't be read can't be checked", { skip: AS_ROOT }, async (t) => {
  const dir = await project(t, { Dockerfile: '', '.dockerignore': '.claude\n' });
  await chmod(path.join(dir, '.dockerignore'), 0o000);
  await assert.rejects(dockerExposure(dir, path.join(dir, LOCAL)), {
    name: 'DockerCheckError',
    message: /^\.dockerignore could not be read: EACCES/,
  });
});

test("a project folder that can't be listed can't be checked", async (t) => {
  const missing = path.join(await project(t), 'missing');
  await assert.rejects(dockerExposure(missing, path.join(missing, LOCAL)), {
    name: 'DockerCheckError',
    message: /^Could not list the project's folder: ENOENT/,
  });
});
