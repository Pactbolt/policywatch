import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

/** An isolated environment whose git is a shell script running `script`. */
async function fakeGitEnv(root: string, script: string): Promise<NodeJS.ProcessEnv> {
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const git = path.join(bin, 'git');
  await writeFile(git, `#!/bin/sh\n${script}\n`);
  await chmod(git, 0o755);
  return { ...isolatedEnv(root), PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` };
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

test('a file a tracked .gitignore lists is ignored by the repository', async (t) => {
  const { repo, file, env, git } = await repoWithSettings(t);
  await writeFile(path.join(repo, '.gitignore'), 'project/.claude/settings.local.json\n');
  git('add', '.gitignore');
  assert.equal(await gitExposure(file, env), 'ignored by the repository');
});

test("a tracked .gitignore in the project's own folder counts too", async (t) => {
  // git names this one from the top of the repository, as project/.gitignore.
  const { repo, file, env, git } = await repoWithSettings(t);
  await writeFile(path.join(repo, 'project', '.gitignore'), '.claude/settings.local.json\n');
  git('add', 'project/.gitignore');
  assert.equal(await gitExposure(file, env), 'ignored by the repository');
});

const MACHINE_ONLY: [what: string, ignore: (repo: string, home: string) => Promise<void>][] = [
  ['a .gitignore the repository does not track', (repo) => writeFile(path.join(repo, '.gitignore'), 'settings.local.json\n')],
  ["the repository's .git/info/exclude", (repo) => writeFile(path.join(repo, '.git', 'info', 'exclude'), 'settings.local.json\n')],
  [
    'your global ignore file',
    async (_repo, home) => {
      await mkdir(path.join(home, '.config', 'git'), { recursive: true });
      await writeFile(path.join(home, '.config', 'git', 'ignore'), '**/.claude/settings.local.json\n');
    },
  ],
  [
    'a ~/.gitignore set as core.excludesFile',
    async (_repo, home) => {
      await mkdir(home, { recursive: true });
      await writeFile(path.join(home, '.gitignore'), 'settings.local.json\n');
      await writeFile(path.join(home, 'gitconfig'), '[core]\n\texcludesFile = ~/.gitignore\n');
    },
  ],
];

for (const [what, ignore] of MACHINE_ONLY) {
  test(`a file ignored only by ${what} is ignored on this machine only`, async (t) => {
    const { repo, file, env } = await repoWithSettings(t);
    await ignore(repo, env.HOME ?? '');
    assert.equal(await gitExposure(file, env), 'ignored on this machine only');
  });
}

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

test('git stopped by a signal is an error, not an answer', async (t) => {
  const root = await tempDir(t);
  const env = await fakeGitEnv(root, 'kill -KILL $$');
  await assert.rejects(gitExposure(path.join(root, 'settings.local.json'), env), {
    name: 'GitCheckError',
    message: 'git was stopped by SIGKILL',
  });
});

test('only git check-ignore, which reads the file name, is given input to read', async (t) => {
  // A git given input can exit before reading it, as git does at once where there's no repository.
  // Writing to it then failed with EPIPE, which nothing caught, and policywatch crashed.
  const root = await tempDir(t);
  const log = path.join(root, 'git.log');
  const env = await fakeGitEnv(root, [
    // Logs each command and whether it was given input, and answers as a repository whose
    // untracked .gitignore ignores the file.
    'if [ -S /dev/stdin ] || [ -p /dev/stdin ]; then given=input; else given=none; fi',
    `echo "$3 $given" >> '${log}'`,
    `if [ "$3" = check-ignore ]; then cat > /dev/null; printf '%s\\0' .gitignore 1 settings.local.json settings.local.json; fi`,
  ].join('\n'));
  await gitExposure(path.join(root, 'settings.local.json'), env);
  assert.deepEqual((await readFile(log, 'utf8')).split('\n'), ['ls-files none', 'check-ignore input', 'ls-files none', '']);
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
