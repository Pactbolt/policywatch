import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitExposure } from '../src/git.js';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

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

/** A repository with a project in a subfolder, and that project's settings file. */
async function repoWithSettings(t: TestContext) {
  const root = await tempDir(t);
  const env = isolatedEnv(root);
  const repo = path.join(root, 'repo');
  const claude = path.join(repo, 'project', '.claude');
  await mkdir(claude, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
  git('init', '-q');
  const file = path.join(claude, 'settings.local.json');
  await writeFile(file, '{}');
  return { root, repo, file, env, git };
}

test('a file outside any repository has no repository to leave by', async (t) => {
  const root = await tempDir(t);
  const file = path.join(root, '.claude', 'settings.local.json');
  await mkdir(path.dirname(file));
  await writeFile(file, '{}');
  assert.equal(await gitExposure(file, isolatedEnv(root)), 'no repository');
});

test('a missing repository is recognised whatever language git speaks', async (t) => {
  // Where git has German messages installed, it would say "Kein Git-Repository" unless told to use English.
  const root = await tempDir(t);
  const file = path.join(root, '.claude', 'settings.local.json');
  await mkdir(path.dirname(file));
  await writeFile(file, '{}');
  const env = { ...isolatedEnv(root), LC_ALL: 'de_DE.UTF-8', LANGUAGE: 'de' };
  assert.equal(await gitExposure(file, env), 'no repository');
});

test('a file name is taken as it is, not as a pattern that could match other files', async (t) => {
  const { repo, env, git } = await repoWithSettings(t);
  await writeFile(path.join(repo, 'project', '.claude', 'settings-a.json'), '{}');
  git('add', 'project/.claude/settings-a.json');
  const file = path.join(repo, 'project', '.claude', 'settings*.json');
  await writeFile(file, '{}');
  assert.equal(await gitExposure(file, env), 'not ignored');
});

test('a file in a subfolder of a repository that nothing ignores is not ignored', async (t) => {
  const { file, env } = await repoWithSettings(t);
  assert.equal(await gitExposure(file, env), 'not ignored');
});

test('a tracked file is tracked, even when a .gitignore lists it', async (t) => {
  const { repo, file, env, git } = await repoWithSettings(t);
  git('add', 'project/.claude/settings.local.json');
  await writeFile(path.join(repo, '.gitignore'), 'settings.local.json\n');
  assert.equal(await gitExposure(file, env), 'tracked');
});

test('a file a .gitignore lists is ignored', async (t) => {
  const { repo, file, env } = await repoWithSettings(t);
  await writeFile(path.join(repo, '.gitignore'), 'project/.claude/settings.local.json\n');
  assert.equal(await gitExposure(file, env), 'ignored');
});

test('a file a later ! pattern takes back out of the ignored files is not ignored', async (t) => {
  // git still names the matching pattern, the one that starts with !, so it isn't enough that one matched.
  const { repo, file, env } = await repoWithSettings(t);
  await writeFile(path.join(repo, '.gitignore'), '*.json\n!settings.local.json\n');
  assert.equal(await gitExposure(file, env), 'not ignored');
});

test("checking never runs the repository's fsmonitor program", async (t) => {
  const { root, file, env, git } = await repoWithSettings(t);
  const marker = path.join(root, 'fsmonitor-ran');
  const program = path.join(root, 'fsmonitor.sh');
  await writeFile(program, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(program, 0o755);
  git('config', 'core.fsmonitor', program);
  await gitExposure(file, env);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('git that cannot be run is an error, not an answer', async (t) => {
  const { file, env } = await repoWithSettings(t);
  await assert.rejects(gitExposure(file, { ...env, PATH: '' }), {
    name: 'GitCheckError',
    message: /^Could not run git: /,
  });
});

test("git failing for another reason is an error with git's message, not a missing repository", async (t) => {
  const root = await tempDir(t);
  const project = path.join(root, 'project');
  await mkdir(path.join(project, '.claude'), { recursive: true });
  await writeFile(path.join(project, '.git'), `gitdir: ${path.join(root, 'nowhere')}\n`);
  const file = path.join(project, '.claude', 'settings.local.json');
  await writeFile(file, '{}');
  await assert.rejects(gitExposure(file, isolatedEnv(root)), {
    name: 'GitCheckError',
    message: /^git ls-files failed: fatal: not a git repository: /,
  });
});
