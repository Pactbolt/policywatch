import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { hashPermissions } from '../src/baseline.js';
import { checkHistory, hashEntry, historyPath, type HistoryEntry } from '../src/history.js';

// Tests run from dist/test/, next to the compiled CLI in dist/src/.
const CLI_PATH = fileURLToPath(new URL('../src/index.js', import.meta.url));
const PACKAGE_JSON_URL = new URL('../../package.json', import.meta.url);

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** The CLI's environment. Pass `home` so it uses a temporary `~/.policywatch`, never the real one. */
function cliEnv(home?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  if (home !== undefined) {
    env.HOME = home;
  }
  return env;
}

/** Runs the built CLI to completion. `env` adds to or overrides its environment. */
function runCli(args: string[], options: { cwd?: string; home?: string; env?: NodeJS.ProcessEnv } = {}): CliResult {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: options.cwd,
    env: { ...cliEnv(options.home), ...options.env },
    encoding: 'utf8',
    timeout: 10_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('--version prints the version from package.json', () => {
  const { version } = JSON.parse(readFileSync(PACKAGE_JSON_URL, 'utf8')) as { version: string };
  assert.equal(runCli(['--version']).stdout.trim(), version);
});

test('--help shows usage for policywatch', () => {
  assert.match(runCli(['--help']).stdout, /^Usage: policywatch/);
});

test("--help describes policywatch with package.json's description, which the README opens with too", () => {
  const { description } = JSON.parse(readFileSync(PACKAGE_JSON_URL, 'utf8')) as { description: string };
  const [, , described] = runCli(['--help']).stdout.split('\n');
  assert.equal(described, description);
  const [, , tagline] = readFileSync(new URL('../../README.md', import.meta.url), 'utf8').split('\n');
  assert.equal(tagline, `**${description}**`);
});

test('the build leaves the CLI executable, so a command linked to it keeps working after a rebuild', async () => {
  // The test script builds first, so this is the file a fresh build wrote.
  assert.equal(((await stat(CLI_PATH)).mode & 0o777).toString(8), '755');
});

test('init saves a baseline under HOME and reports the rules it protects', async (t) => {
  const home = await tempDir(t);
  const project = await tempDir(t);
  await mkdir(path.join(project, '.claude'));
  await writeFile(
    path.join(project, '.claude', 'settings.local.json'),
    JSON.stringify({ permissions: { deny: ['Read(./.env)'] } }),
  );

  const result = runCli(['init'], { cwd: project, home });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Baseline saved for .*: 1 deny, 0 ask, 0 allow rules\./);
  assert.equal(result.stderr, '');
  assert.equal((await readdir(path.join(home, '.policywatch', 'baselines'))).length, 1);
});

test('init warns when the baseline has no deny or ask rules to protect', async (t) => {
  const project = await tempDir(t);
  await mkdir(path.join(project, '.claude'));
  await writeFile(path.join(project, '.claude', 'settings.local.json'), '{"permissions":{"ask":[]}}');

  const result = runCli(['init'], { cwd: project, home: await tempDir(t) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /no deny or ask rules.*run 'policywatch accept'/);
});

test('init without a settings file exits 1 with a message and no stack trace', async (t) => {
  const result = runCli(['init'], { cwd: await tempDir(t), home: await tempDir(t) });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^policywatch: No settings file at .*settings\.local\.json/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

test("error messages escape terminal control characters in a file's path, and never quote the file", async (t) => {
  const project = path.join(await tempDir(t), 'project-\u{1b}[2J');
  await mkdir(path.join(project, '.claude'), { recursive: true });
  await writeFile(path.join(project, '.claude', 'settings.local.json'), '{"permissions": not-a-real-token}');

  const result = runCli(['init'], { cwd: project, home: await tempDir(t) });
  assert.equal(result.status, 1);
  assert.ok(!result.stderr.includes('\u{1b}[2J'), 'the crafted clear-screen sequence was printed');
  assert.match(result.stderr, /project-\\u001b\[2J/);
  assert.ok(!result.stderr.includes('not-a-real'), "the file's text was quoted");
});

const SETTINGS = JSON.stringify({ permissions: { deny: ['Read(./.env)'] } });
const NO_RULES = JSON.stringify({ permissions: {} });
/** SETTINGS plus a deny rule: stricter, so not drift. */
const STRICTER = JSON.stringify({ permissions: { deny: ['Read(./.env)', 'WebFetch'] } });

/** A project with a settings file and a saved baseline, under a temporary HOME. */
async function initProject(t: TestContext) {
  const home = await tempDir(t);
  const project = await tempDir(t);
  const settingsFile = path.join(project, '.claude', 'settings.local.json');
  await mkdir(path.dirname(settingsFile));
  await writeFile(settingsFile, SETTINGS);

  const init = runCli(['init'], { cwd: project, home });
  assert.equal(init.status, 0, init.stderr);
  const baselinesDir = path.join(home, '.policywatch', 'baselines');
  const [baselineName] = await readdir(baselinesDir);
  assert.ok(baselineName !== undefined);
  return { home, project, settingsFile, baselineFile: path.join(baselinesDir, baselineName) };
}

/** Starts `policywatch watch` in the background; it is stopped when the test ends. */
function startWatch(t: TestContext, cwd: string, home: string) {
  const child = spawn(process.execPath, [CLI_PATH, 'watch'], { cwd, env: cliEnv(home) });
  t.after(async () => {
    // A process ended by a signal has no exit code, only a signal code.
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  });
  let output = '';
  let searchFrom = 0;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));

  /** Resolves with the exit code once the process ends. */
  async function waitForExit(): Promise<number | null> {
    // A timeout started with nothing to wait for would fail later, with no test to catch it.
    if (child.exitCode !== null) {
      return child.exitCode;
    }
    const exit = once(child, 'exit').then(([code]) => code as number | null);
    const timeout = delay(5_000, undefined, { ref: false }).then(() =>
      assert.fail(`watch did not exit. Output so far:\n${output}`),
    );
    return Promise.race([exit, timeout]);
  }

  return {
    /** Waits for `pattern` in output printed after the previous match. */
    async waitFor(pattern: RegExp): Promise<void> {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const match = pattern.exec(output.slice(searchFrom));
        if (match) {
          searchFrom += match.index + match[0].length;
          return;
        }
        await delay(20);
      }
      assert.fail(`Timed out waiting for ${pattern}. Output so far:\n${output}`);
    },

    /** Types `keys` into the watch process. */
    press(keys: string): void {
      child.stdin.write(keys);
    },

    /** Everything printed so far, stdout and stderr together. */
    output: (): string => output,

    waitForExit,

    /** Sends `signal` to the watch process and resolves with its exit code. */
    async kill(signal: NodeJS.Signals): Promise<number | null> {
      child.kill(signal);
      return waitForExit();
    },
  };
}

test('watch alerts when a rule is removed, and clears once it is restored', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);

  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/Policy Drift Detected[\s\S]*- Removed from 'deny': "Read\(\.\/\.env\)"/);

  await writeFile(settingsFile, SETTINGS);
  await watch.waitFor(/Settings match the baseline/);
});

test('watch alerts when the settings file is deleted, and rechecks it when it returns', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);

  await rm(settingsFile);
  await watch.waitFor(/was deleted, removing these rules:\n- Removed from 'deny'/);

  await writeFile(settingsFile, SETTINGS);
  await watch.waitFor(/Settings match the baseline/);
});

test('watch keeps working when the whole .claude folder is deleted and re-created', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);

  await rm(path.dirname(settingsFile), { recursive: true });
  await watch.waitFor(/was deleted, removing these rules/);

  await mkdir(path.dirname(settingsFile));
  await writeFile(settingsFile, SETTINGS);
  await watch.waitFor(/Settings match the baseline/);

  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/Policy Drift Detected/);
});

test('watch alerts at startup when the settings have already drifted', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, NO_RULES);
  await startWatch(t, project, home).waitFor(/Policy Drift Detected/);
});

test('watch flags a rewritten baseline and keeps using the one it loaded', async (t) => {
  const { home, project, settingsFile, baselineFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);

  // A forger who knows the format: rules dropped, hash recomputed.
  const forged = { ...JSON.parse(await readFile(baselineFile, 'utf8')), permissions: {} };
  await writeFile(baselineFile, JSON.stringify({ ...forged, hash: hashPermissions({}) }));
  await watch.waitFor(/SECURITY ALERT: Baseline file tampered with on disk/);

  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/- Removed from 'deny': "Read\(\.\/\.env\)"/);

  // r restores the rules from the baseline in memory, not the forged file.
  watch.press('r');
  await watch.waitFor(/Restored the baseline permissions/);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, 'utf8')), JSON.parse(SETTINGS));
});

test('l in watch shows what a baseline accepted elsewhere changes, and y loads it', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);

  // In another terminal: a rule is removed, and the change accepted.
  await writeFile(settingsFile, NO_RULES);
  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  assert.match(accept.stdout, /If 'policywatch watch' is running, press \[l\] there to load the new baseline\./);
  await watch.waitFor(
    /tampered with on disk[\s\S]*If you ran 'policywatch accept', press \[l\][\s\S]*Press \[l\] to review and load the new baseline, \[r\] to revert/,
  );

  watch.press('l');
  await watch.waitFor(/would make these changes:\n- Removed from 'deny': "Read\(\.\/\.env\)"\n/);
  watch.press('y');
  await watch.waitFor(/Loaded the new baseline\.\n.*Settings match the baseline/);
});

test('any key but y after l keeps the current baseline', async (t) => {
  const { home, project, settingsFile, baselineFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  const forged = { ...JSON.parse(await readFile(baselineFile, 'utf8')), permissions: {} };
  await writeFile(baselineFile, JSON.stringify({ ...forged, hash: hashPermissions({}) }));
  await watch.waitFor(/Press \[l\] to review and load/);

  watch.press('l');
  await watch.waitFor(/would make these changes:\n- Removed from 'deny': "Read\(\.\/\.env\)"\n/);
  watch.press('n');
  await watch.waitFor(/Kept the current baseline\.[\s\S]*tampered with on disk/);
  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/- Removed from 'deny': "Read\(\.\/\.env\)"/);
});

test('l in watch refuses a damaged baseline file', async (t) => {
  const { home, project, baselineFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(baselineFile, 'not json');
  await watch.waitFor(/Press \[l\] to review and load/);

  watch.press('l');
  await watch.waitFor(/policywatch: .* is not valid JSON[\s\S]*tampered with on disk/);
});

test('watch shows the keys under an alert, and r restores the rules', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/Policy Drift Detected[\s\S]*Press \[r\] to revert, \[a\] to accept, \[q\] to quit\./);

  watch.press('r');
  await watch.waitFor(/Restored the baseline permissions\.\n.*Settings match the baseline/);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, 'utf8')), JSON.parse(SETTINGS));
});

test('a in watch lists the changes it approves, then checks against them, with no tamper alert', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/Policy Drift Detected/);

  watch.press('a');
  await watch.waitFor(
    /Approving these changes:\n- Removed from 'deny': "Read\(\.\/\.env\)"\n.*Baseline updated\./,
  );
  await watch.waitFor(/Settings match the baseline/);

  // New drift is measured against the accepted rules, so the old deny rule isn't reported again.
  await writeFile(settingsFile, JSON.stringify({ permissions: { allow: ['Bash(*)'] } }));
  await watch.waitFor(/Policy Drift Detected[\s\S]*- Added to 'allow': "Bash\(\*\)"/);
  await delay(300); // let the baseline file's own change event be handled too
  const output = watch.output();
  assert.doesNotMatch(output.slice(output.lastIndexOf('Policy Drift Detected')), /Removed from/);
  assert.doesNotMatch(output, /tampered/);
});

test('watch flags rules that are not in the baseline yet, without an alert', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, STRICTER);
  await watch.waitFor(/aren't in the baseline, .*\n- Added to 'deny': "WebFetch"\nPress \[a\]/);
  assert.doesNotMatch(watch.output(), /SECURITY ALERT/);

  // With the new rule gone again, there is nothing left to flag.
  await writeFile(settingsFile, SETTINGS);
  await watch.waitFor(/Settings match the baseline/);
});

test('a in watch lists rules it adds to the baseline, so removing them then alerts', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, STRICTER);

  watch.press('a');
  await watch.waitFor(/Approving these changes:\n- Added to 'deny': "WebFetch"\n.*Baseline updated\./);
  await watch.waitFor(/Settings match the baseline/);

  await writeFile(settingsFile, SETTINGS);
  await watch.waitFor(/Policy Drift Detected[\s\S]*- Removed from 'deny': "WebFetch"/);
});

test('a in watch reports a settings file it cannot parse and keeps watching', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, '{"permissions":');
  await watch.waitFor(/can't be read/);

  watch.press('a');
  await watch.waitFor(/policywatch: .*is not valid JSON/);
  watch.press('r');
  await watch.waitFor(/Settings match the baseline/);
});

test('q stops watch cleanly', async (t) => {
  const { home, project } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/press q to quit/);
  watch.press('q');
  assert.equal(await watch.waitForExit(), 0);
});

test('revert clears the alert in a running watch', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/Policy Drift Detected/);

  const revert = runCli(['revert'], { cwd: project, home });
  assert.equal(revert.status, 0, revert.stderr);
  assert.match(revert.stdout, /Restored the baseline permissions in .*settings\.local\.json\./);
  await watch.waitFor(/Settings match the baseline/);
});

test('revert warns when it has to replace a corrupted settings file', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, '{"permissions":');

  const result = runCli(['revert'], { cwd: project, home });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /was corrupted \(not valid JSON\), so it was replaced/);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, 'utf8')), JSON.parse(SETTINGS));
});

test('accept saves the drifted permissions, so a new watch has nothing to report', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, NO_RULES);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  assert.match(
    accept.stdout,
    /^Approving these changes:\n- Removed from 'deny': "Read\(\.\/\.env\)"\n. Baseline updated for /,
  );
  assert.match(accept.stdout, /Baseline updated for .*: 0 deny, 0 ask, 0 allow rules\./);
  assert.match(accept.stderr, /no deny or ask rules/);
  await startWatch(t, project, home).waitFor(/Settings match the baseline/);
});

test('accept lists rules it adds to the baseline', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, STRICTER);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  assert.match(
    accept.stdout,
    /^Approving these changes:\n- Added to 'deny': "WebFetch"\n. Baseline updated for .*: 2 deny, 0 ask, 0 allow rules\./,
  );
});

test('accept with nothing changed says there is nothing to approve, then saves', async (t) => {
  const { home, project } = await initProject(t);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  assert.match(
    accept.stdout,
    /^Nothing to approve: the settings are no looser than the baseline\.\n. Baseline updated for .*: 1 deny, 0 ask, 0 allow rules\./,
  );
  assert.equal(accept.stderr, '');
});

test('accept after an allow rule is removed says there is nothing to approve, and saves the baseline without it', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const { permissions } = JSON.parse(SETTINGS) as { permissions: object };
  await writeFile(settingsFile, JSON.stringify({ permissions: { ...permissions, allow: ['Bash(npm test)'] } }));
  assert.match(runCli(['accept'], { cwd: project, home }).stdout, /: 1 deny, 0 ask, 1 allow rules\./);
  await writeFile(settingsFile, SETTINGS);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  assert.match(
    accept.stdout,
    /^Nothing to approve: the settings are no looser than the baseline\.\n. Baseline updated for .*: 1 deny, 0 ask, 0 allow rules\./,
  );
});

test('watch without a baseline exits 1 and says to run init', async (t) => {
  const result = runCli(['watch'], { cwd: await tempDir(t), home: await tempDir(t) });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Run 'policywatch init' first\./);
});

// The history log

/** Settings with a rule of every kind, so a snapshot that drops one shows. */
const EVERY_KIND = { permissions: { allow: ['Bash(npm test)'], deny: ['Read(./.env)'], ask: ['WebFetch'] } };

/** The project's history log under a temporary HOME. Logs are named by the resolved project path. */
async function historyFileOf(home: string, project: string): Promise<string> {
  return historyPath(path.join(home, '.policywatch'), await realpath(project));
}

/** The project's history log, read and checked. */
async function historyOf(home: string, project: string) {
  return checkHistory(path.join(home, '.policywatch'), await realpath(project));
}

/** A project with a settings file and no baseline yet, under a temporary HOME. */
async function newProject(t: TestContext, settings: string) {
  const home = await tempDir(t);
  const project = await tempDir(t);
  const settingsFile = path.join(project, '.claude', 'settings.local.json');
  await mkdir(path.dirname(settingsFile));
  await writeFile(settingsFile, settings);
  return { home, project, settingsFile };
}

/** Puts a file where the history folder goes, so no log can be written. */
async function blockHistory(home: string): Promise<void> {
  const historyDir = path.join(home, '.policywatch', 'history');
  await rm(historyDir, { recursive: true, force: true });
  await mkdir(path.dirname(historyDir), { recursive: true });
  await writeFile(historyDir, '');
}

const NOT_RECORDED =
  /^policywatch: The baseline was saved, but it couldn't be recorded in the history log: Could not write .*\.jsonl/;
const RESTORE_NOT_RECORDED =
  /^policywatch: The permissions were restored, but it couldn't be recorded in the history log: Could not write .*\.jsonl/;
/** Stands in for a secret in the settings file. It must never reach the history log. */
const MARKER = 'not-a-real-token';
const BASELINE_PERMISSIONS = JSON.parse(SETTINGS).permissions as unknown;

test('init starts the history log with the baseline it saved, every rule included', async (t) => {
  const { home, project } = await newProject(t, JSON.stringify(EVERY_KIND));

  const init = runCli(['init'], { cwd: project, home });
  assert.equal(init.status, 0, init.stderr);
  const { entries, problems } = await historyOf(home, project);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    entries.map(({ type, data }) => ({ type, data })),
    [
      { type: 'history-started', data: { projectDir: await realpath(project) } },
      { type: 'baseline-saved', data: { via: 'init', permissions: EVERY_KIND.permissions } },
    ],
  );
});

test('accept records the new baseline after the entries already in the log', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, STRICTER);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  const { entries, problems } = await historyOf(home, project);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    entries.map(({ type }) => type),
    ['history-started', 'baseline-saved', 'baseline-saved'],
  );
  assert.deepEqual(entries[2]?.data, { via: 'accept', permissions: JSON.parse(STRICTER).permissions });
});

test('accept with no baseline yet starts the history log', async (t) => {
  const { home, project } = await newProject(t, SETTINGS);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  const { entries, problems } = await historyOf(home, project);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    entries.map(({ type, data }) => ({ type, via: data.via })),
    [
      { type: 'history-started', via: undefined },
      { type: 'baseline-saved', via: 'accept' },
    ],
  );
});

test('accept after the settings file is deleted records an empty set of rules', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await rm(settingsFile);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  const { entries } = await historyOf(home, project);
  assert.deepEqual(entries.at(-1)?.data, { via: 'accept', permissions: {} });
});

test('a command that fails records nothing', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const file = await historyFileOf(home, project);
  const before = await readFile(file, 'utf8');

  assert.equal(runCli(['init'], { cwd: project, home }).status, 1, 'init with a baseline already saved');
  await writeFile(settingsFile, '{"permissions":');
  assert.equal(runCli(['accept'], { cwd: project, home }).status, 1, 'accept with an unreadable settings file');
  assert.equal(await readFile(file, 'utf8'), before);
});

test('init that fails before saving creates no history log', async (t) => {
  const home = await tempDir(t);
  assert.equal(runCli(['init'], { cwd: await tempDir(t), home }).status, 1);
  assert.deepEqual(await readdir(home), []);
});

test('a damaged history log does not stop accept: the log restarts after the damaged line', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await appendFile(await historyFileOf(home, project), '{"cut off');
  await writeFile(settingsFile, STRICTER);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  assert.equal(accept.stderr, '');
  const { entries, problems } = await historyOf(home, project);
  assert.deepEqual(problems, [{ line: 3, message: 'line 3 is not valid JSON' }]);
  assert.deepEqual(
    entries.map(({ type }) => type),
    ['history-started', 'baseline-saved', 'history-restarted', 'baseline-saved'],
  );
});

test('init still saves the baseline when the history log cannot be written, then says so and exits 1', async (t) => {
  const { home, project } = await newProject(t, SETTINGS);
  await blockHistory(home);

  const init = runCli(['init'], { cwd: project, home });
  assert.equal(init.status, 1);
  assert.match(init.stdout, /Baseline saved for /);
  assert.match(init.stderr, NOT_RECORDED);
  assert.doesNotMatch(init.stderr, /\n\s+at /);
  assert.equal((await readdir(path.join(home, '.policywatch', 'baselines'))).length, 1);
});

test('accept still saves the baseline when the history log cannot be written, then says so and exits 1', async (t) => {
  const { home, project, settingsFile, baselineFile } = await initProject(t);
  await blockHistory(home);
  await writeFile(settingsFile, STRICTER);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 1);
  assert.match(accept.stdout, /Baseline updated for /);
  assert.match(accept.stderr, NOT_RECORDED);
  assert.doesNotMatch(accept.stderr, /\n\s+at /);
  const saved = JSON.parse(await readFile(baselineFile, 'utf8')) as { permissions: unknown };
  assert.deepEqual(saved.permissions, JSON.parse(STRICTER).permissions);
});

test('revert records the rules it restored and the block it replaced, and nothing else from the file', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, JSON.stringify({ permissions: { allow: ['Bash(*)'] }, env: { EXAMPLE: MARKER } }));

  const revert = runCli(['revert'], { cwd: project, home });
  assert.equal(revert.status, 0, revert.stderr);
  const { entries, problems } = await historyOf(home, project);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    entries.map(({ type }) => type),
    ['history-started', 'baseline-saved', 'settings-restored'],
  );
  assert.deepEqual(entries[2]?.data, {
    via: 'revert',
    permissions: BASELINE_PERMISSIONS,
    replaced: { allow: ['Bash(*)'] },
    corrupted: false,
  });
  assert.ok(!(await readFile(await historyFileOf(home, project), 'utf8')).includes(MARKER));
});

test('revert of a deleted settings file records that it replaced nothing', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await rm(settingsFile);

  const revert = runCli(['revert'], { cwd: project, home });
  assert.equal(revert.status, 0, revert.stderr);
  const { entries } = await historyOf(home, project);
  assert.deepEqual(entries.at(-1)?.data, {
    via: 'revert',
    permissions: BASELINE_PERMISSIONS,
    replaced: null,
    corrupted: false,
  });
});

test('revert of a corrupted settings file records that it was corrupted, but none of its text', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, MARKER);

  const revert = runCli(['revert'], { cwd: project, home });
  assert.equal(revert.status, 0, revert.stderr);
  assert.ok(!revert.stderr.includes(MARKER), 'the warning on screen quoted the file');
  const { entries } = await historyOf(home, project);
  assert.deepEqual(entries.at(-1)?.data, {
    via: 'revert',
    permissions: BASELINE_PERMISSIONS,
    replaced: null,
    corrupted: true,
  });
  assert.ok(!(await readFile(await historyFileOf(home, project), 'utf8')).includes(MARKER));
});

test('revert without a valid baseline records nothing', async (t) => {
  const { home, project, baselineFile } = await initProject(t);
  const file = await historyFileOf(home, project);
  const before = await readFile(file, 'utf8');
  const saved = JSON.parse(await readFile(baselineFile, 'utf8')) as Record<string, unknown>;
  await writeFile(baselineFile, JSON.stringify({ ...saved, permissions: {} }));

  assert.equal(runCli(['revert'], { cwd: project, home }).status, 1, 'revert from a damaged baseline');
  assert.equal(await readFile(file, 'utf8'), before);

  const fresh = await newProject(t, SETTINGS);
  assert.equal(runCli(['revert'], { cwd: fresh.project, home: fresh.home }).status, 1, 'revert with no baseline');
  assert.deepEqual(await readdir(fresh.home), []);
});

test('revert still restores the settings when the history log cannot be written, then says so and exits 1', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await blockHistory(home);
  await writeFile(settingsFile, NO_RULES);

  const revert = runCli(['revert'], { cwd: project, home });
  assert.equal(revert.status, 1);
  assert.match(revert.stdout, /Restored the baseline permissions in /);
  assert.match(revert.stderr, RESTORE_NOT_RECORDED);
  assert.doesNotMatch(revert.stderr, /\n\s+at /);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, 'utf8')), JSON.parse(SETTINGS));
});

// watch and the history log

/** The type and data of each entry `watch` added after init's two, once the chain checks clean. */
async function watchEntriesOf(home: string, project: string) {
  const { entries, problems } = await historyOf(home, project);
  assert.deepEqual(problems, []);
  return entries.slice(2).map(({ type, data }) => ({ type, data }));
}

/** Waits until the project's history log holds `count` entries, for a change that doesn't show on screen. */
async function waitForEntries(home: string, project: string, count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while ((await historyOf(home, project)).entries.length < count) {
    if (Date.now() > deadline) {
      assert.fail(`The history log never reached ${count} entries`);
    }
    await delay(20);
  }
}

/** What watch records when it starts in a project from `initProject`: settings that match the baseline. */
const STARTUP_CHECK = { type: 'settings-checked', data: { result: 'ok', permissions: BASELINE_PERMISSIONS } };

test('watch records the baseline it loaded when it starts, and q records that it stopped', async (t) => {
  const { home, project } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);

  watch.press('q');
  assert.equal(await watch.waitForExit(), 0);
  assert.deepEqual(await watchEntriesOf(home, project), [
    { type: 'watch-started', data: { permissions: BASELINE_PERMISSIONS } },
    STARTUP_CHECK,
    { type: 'watch-stopped', data: { by: 'q' } },
  ]);
});

test('Ctrl+C typed in watch records that it stopped', async (t) => {
  const { home, project } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);

  watch.press('\u{3}');
  assert.equal(await watch.waitForExit(), 0);
  assert.deepEqual((await watchEntriesOf(home, project)).at(-1), {
    type: 'watch-stopped',
    data: { by: 'ctrl-c' },
  });
});

/** Signals that stop watch, as closing its terminal or `kill` would, and the exit code each gives. */
const STOP_SIGNALS: [NodeJS.Signals, number][] = [
  ['SIGTERM', 143],
  ['SIGHUP', 129],
  ['SIGINT', 130],
];

for (const [signal, code] of STOP_SIGNALS) {
  test(`${signal} stops watch with exit code ${code}, and records that it stopped`, async (t) => {
    const { home, project } = await initProject(t);
    const watch = startWatch(t, project, home);
    await watch.waitFor(/Settings match the baseline/);

    assert.equal(await watch.kill(signal), code);
    assert.deepEqual(await watchEntriesOf(home, project), [
      { type: 'watch-started', data: { permissions: BASELINE_PERMISSIONS } },
      STARTUP_CHECK,
      { type: 'watch-stopped', data: { by: signal } },
    ]);
  });
}

/** Ways to start stopping watch, then a signal sent while it is still stopping. */
const SECOND_STOPS: ['q' | NodeJS.Signals, NodeJS.Signals][] = [
  ['SIGTERM', 'SIGTERM'],
  ['SIGTERM', 'SIGINT'],
  ['q', 'SIGTERM'],
];

for (const [first, second] of SECOND_STOPS) {
  test(`${second} while watch is stopping after ${first} ends it at once`, async (t) => {
    const { home, project } = await initProject(t);
    const watch = startWatch(t, project, home);
    await watch.waitFor(/Settings match the baseline/);
    // Another writer holding the lock keeps the first stop waiting to record.
    await writeFile(`${await historyFileOf(home, project)}.lock`, '');

    if (first === 'q') {
      watch.press('q');
    } else {
      void watch.kill(first);
    }
    await delay(300);
    assert.equal(await watch.kill(second), null, 'watch should end by the signal, without an exit code');
    assert.deepEqual(
      (await watchEntriesOf(home, project)).map(({ type }) => type),
      ['watch-started', 'settings-checked'],
    );
  });
}

test('watch ignores changes made while it is stopping', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  const lock = `${await historyFileOf(home, project)}.lock`;
  await writeFile(lock, ''); // keeps the stop waiting to record, so the change lands while it is stopping

  watch.press('q');
  await delay(100);
  await writeFile(settingsFile, NO_RULES);
  await delay(400); // long enough for the change to be seen and its check scheduled
  await rm(lock);
  assert.equal(await watch.waitForExit(), 0);
  assert.doesNotMatch(watch.output(), /Policy Drift Detected/);
  assert.equal((await watchEntriesOf(home, project)).at(-1)?.type, 'watch-stopped');
});

/** A project whose settings and baseline hold `permissions`, under a temporary HOME. */
async function projectWith(t: TestContext, permissions: Record<string, unknown>) {
  const created = await newProject(t, JSON.stringify({ permissions }));
  assert.equal(runCli(['init'], { cwd: created.project, home: created.home }).status, 0);
  return created;
}

test('watch records the permissions it finds at the start and after each change, with what it found', async (t) => {
  const { home, project, settingsFile } = await projectWith(t, EVERY_KIND.permissions);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);

  // Removing an allow rule only tightens the rules, so the screen stays the same, but it is still recorded.
  const { allow, deny, ask } = EVERY_KIND.permissions;
  await writeFile(settingsFile, JSON.stringify({ permissions: { deny, ask } }));
  await waitForEntries(home, project, 5);
  await writeFile(settingsFile, JSON.stringify({ permissions: { allow, deny } }));
  await watch.waitFor(/Policy Drift Detected/);
  await writeFile(settingsFile, MARKER);
  await watch.waitFor(/can't be read/);
  await rm(settingsFile);
  await watch.waitFor(/was deleted/);

  assert.deepEqual(await quitWatch(watch, home, project), [
    { type: 'watch-started', data: { permissions: EVERY_KIND.permissions } },
    { type: 'settings-checked', data: { result: 'ok', permissions: EVERY_KIND.permissions } },
    { type: 'settings-checked', data: { result: 'ok', permissions: { deny, ask } } },
    { type: 'settings-checked', data: { result: 'drift', permissions: { allow, deny } } },
    { type: 'settings-checked', data: { result: 'invalid-settings', permissions: null } },
    { type: 'settings-checked', data: { result: 'drift', permissions: null } },
    { type: 'watch-stopped', data: { by: 'q' } },
  ]);
  assert.ok(!(await readFile(await historyFileOf(home, project), 'utf8')).includes(MARKER));
});

test('watch records a set of permissions once, however often the file is rewritten without changing them', async (t) => {
  // Keys policywatch doesn't know yet keep the order the file gives them, so they can change order.
  const permissions = { ...EVERY_KIND.permissions, futureA: true, futureB: true };
  const { home, project, settingsFile } = await projectWith(t, permissions);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);

  // The same text again, then the same rules with their keys in another order and an env setting added.
  // Each pause lets watch check the file before the next write.
  const { allow, deny, ask, futureA, futureB } = permissions;
  await writeFile(settingsFile, JSON.stringify({ permissions }));
  await delay(300);
  await writeFile(
    settingsFile,
    JSON.stringify({ env: { EXAMPLE: MARKER }, permissions: { futureB, futureA, ask, deny, allow } }),
  );
  await delay(300);
  // Drift, then back to the first rules: a return to an earlier set is a change, so it is recorded.
  await writeFile(settingsFile, JSON.stringify({ permissions: { allow, deny } }));
  await watch.waitFor(/Policy Drift Detected/);
  await writeFile(settingsFile, JSON.stringify({ permissions }));
  await watch.waitFor(/Settings match the baseline/);

  assert.deepEqual(await quitWatch(watch, home, project), [
    { type: 'watch-started', data: { permissions } },
    { type: 'settings-checked', data: { result: 'ok', permissions } },
    { type: 'settings-checked', data: { result: 'drift', permissions: { allow, deny } } },
    { type: 'settings-checked', data: { result: 'ok', permissions } },
    { type: 'watch-stopped', data: { by: 'q' } },
  ]);
  assert.ok(!(await readFile(await historyFileOf(home, project), 'utf8')).includes(MARKER));
});

test('watch without a baseline creates no history log', async (t) => {
  const home = await tempDir(t);
  assert.equal(runCli(['watch'], { cwd: await tempDir(t), home }).status, 1);
  assert.deepEqual(await readdir(home), []);
});

test('watch keeps watching when the history log cannot be written, says so, and exits 1 when stopped', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await blockHistory(home);
  const watch = startWatch(t, project, home);
  await watch.waitFor(
    /policywatch: Watching started, but it couldn't be recorded in the history log: Could not write .*\.jsonl/,
  );
  await watch.waitFor(/Settings match the baseline/);

  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/Policy Drift Detected/);
  watch.press('q');
  await watch.waitFor(/policywatch: Watching stopped, but it couldn't be recorded in the history log: /);
  assert.equal(await watch.waitForExit(), 1);
});

test('watch exits 1 when only its stop could not be recorded', async (t) => {
  const { home, project } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await blockHistory(home);

  watch.press('q');
  await watch.waitFor(/policywatch: Watching stopped, but it couldn't be recorded in the history log: /);
  assert.equal(await watch.waitForExit(), 1);
});

/** Lets the history log be written again after `blockHistory`. */
async function unblockHistory(home: string): Promise<void> {
  await rm(path.join(home, '.policywatch', 'history'));
}

const CHECK_NOT_RECORDED = "policywatch: The settings were checked, but it couldn't be recorded in the history log: ";

test('watch says when a settings check could not be recorded, tries that check only once, and exits 1', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await blockHistory(home);

  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/policywatch: The settings were checked, but it couldn't be recorded in the history log: Could not write .*\.jsonl/);
  await watch.waitFor(/Policy Drift Detected/);
  // Other settings change but the rules don't, so this check repeats the one that failed: it isn't tried again.
  await writeFile(settingsFile, JSON.stringify({ permissions: {}, model: 'example' }));
  await delay(300);

  await unblockHistory(home);
  await quitWatch(watch, home, project, 1);
  assert.equal(watch.output().split(CHECK_NOT_RECORDED).length - 1, 1);
});

/** Presses q and checks watch exits with `code`, then returns the entries it added to the log. */
async function quitWatch(watch: ReturnType<typeof startWatch>, home: string, project: string, code = 0) {
  watch.press('q');
  assert.equal(await watch.waitForExit(), code);
  return watchEntriesOf(home, project);
}

/** Rewrites the baseline file as a forger who knows the format would: rules dropped, hash recomputed. */
async function forgeBaseline(baselineFile: string): Promise<void> {
  const forged = { ...JSON.parse(await readFile(baselineFile, 'utf8')), permissions: {} };
  await writeFile(baselineFile, JSON.stringify({ ...forged, hash: hashPermissions({}) }));
}

test('r in watch records the rules it restored and the block it replaced, and nothing else from the file', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, JSON.stringify({ permissions: { allow: ['Bash(*)'] }, env: { EXAMPLE: MARKER } }));
  await watch.waitFor(/Policy Drift Detected/);

  watch.press('r');
  await watch.waitFor(/Restored the baseline permissions/);
  const entries = await quitWatch(watch, home, project);
  assert.deepEqual(
    entries.map(({ type }) => type),
    ['watch-started', 'settings-checked', 'settings-checked', 'settings-restored', 'settings-checked', 'watch-stopped'],
  );
  assert.deepEqual(entries[3]?.data, {
    via: 'watch',
    permissions: BASELINE_PERMISSIONS,
    replaced: { allow: ['Bash(*)'] },
    corrupted: false,
  });
  assert.ok(!(await readFile(await historyFileOf(home, project), 'utf8')).includes(MARKER));
});

test('r in watch on a corrupted settings file records that it was corrupted, but none of its text', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, MARKER);
  await watch.waitFor(/can't be read/);

  watch.press('r');
  await watch.waitFor(/Restored the baseline permissions/);
  const entries = await quitWatch(watch, home, project);
  assert.deepEqual(entries[3], {
    type: 'settings-restored',
    data: { via: 'watch', permissions: BASELINE_PERMISSIONS, replaced: null, corrupted: true },
  });
  assert.ok(!(await readFile(await historyFileOf(home, project), 'utf8')).includes(MARKER));
});

test('a in watch records the baseline it saved', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, STRICTER);
  await watch.waitFor(/aren't in the baseline/);

  watch.press('a');
  await watch.waitFor(/Baseline updated\./);
  const entries = await quitWatch(watch, home, project);
  // The check after a finds the same settings, now matching, so it is a repeat and isn't recorded.
  assert.deepEqual(
    entries.map(({ type }) => type),
    ['watch-started', 'settings-checked', 'settings-checked', 'baseline-saved', 'watch-stopped'],
  );
  assert.deepEqual(entries[3]?.data, { via: 'watch', permissions: JSON.parse(STRICTER).permissions });
});

test('a in watch that fails records nothing', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, '{"permissions":');
  await watch.waitFor(/can't be read/);

  watch.press('a');
  await watch.waitFor(/policywatch: .*is not valid JSON/);
  const entries = await quitWatch(watch, home, project);
  assert.deepEqual(
    entries.map(({ type }) => type),
    ['watch-started', 'settings-checked', 'settings-checked', 'watch-stopped'],
  );
});

test('l then y in watch records the baseline it loaded', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await writeFile(settingsFile, NO_RULES);
  // Waiting for the alert puts watch's check in the log before accept's entry.
  await watch.waitFor(/Policy Drift Detected/);
  assert.equal(runCli(['accept'], { cwd: project, home }).status, 0);
  await watch.waitFor(/Press \[l\] to review and load/);

  watch.press('l');
  await watch.waitFor(/would make these changes/);
  watch.press('y');
  await watch.waitFor(/Loaded the new baseline\./);
  const entries = await quitWatch(watch, home, project);
  assert.deepEqual(entries, [
    { type: 'watch-started', data: { permissions: BASELINE_PERMISSIONS } },
    STARTUP_CHECK,
    { type: 'settings-checked', data: { result: 'drift', permissions: {} } },
    { type: 'baseline-saved', data: { via: 'accept', permissions: {} } },
    // watch didn't write the file accept saved, so it records the change too.
    { type: 'baseline-tampered', data: { file: 'valid', permissions: {} } },
    { type: 'baseline-loaded', data: { permissions: {} } },
    { type: 'settings-checked', data: { result: 'ok', permissions: {} } },
    { type: 'watch-stopped', data: { by: 'q' } },
  ]);
});

test('l then any other key in watch records nothing', async (t) => {
  const { home, project, baselineFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await forgeBaseline(baselineFile);
  await watch.waitFor(/Press \[l\] to review and load/);

  watch.press('l');
  await watch.waitFor(/would make these changes/);
  watch.press('n');
  await watch.waitFor(/Kept the current baseline\./);
  const entries = await quitWatch(watch, home, project);
  assert.deepEqual(
    entries.map(({ type }) => type),
    ['watch-started', 'settings-checked', 'baseline-tampered', 'watch-stopped'],
  );
});

/** What watch records when `forgeBaseline` rewrites the baseline file. */
const FORGED = { type: 'baseline-tampered', data: { file: 'valid', permissions: {} } };

test('watch records a baseline file it did not write: its rules if it is a valid baseline, or why it is not', async (t) => {
  const { home, project, baselineFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await forgeBaseline(baselineFile);
  await watch.waitFor(/tampered with on disk/);

  // The rules edited without a new hash, then the file deleted. The alert is already up, so only the log shows these.
  const edited = { ...JSON.parse(await readFile(baselineFile, 'utf8')), permissions: { allow: [MARKER] } };
  await writeFile(baselineFile, JSON.stringify(edited));
  await waitForEntries(home, project, 6);
  await rm(baselineFile);
  await waitForEntries(home, project, 7);

  assert.deepEqual(await quitWatch(watch, home, project), [
    { type: 'watch-started', data: { permissions: BASELINE_PERMISSIONS } },
    STARTUP_CHECK,
    FORGED,
    { type: 'baseline-tampered', data: { file: 'invalid', permissions: null } },
    { type: 'baseline-tampered', data: { file: 'missing', permissions: null } },
    { type: 'watch-stopped', data: { by: 'q' } },
  ]);
  assert.ok(!(await readFile(await historyFileOf(home, project), 'utf8')).includes(MARKER));
});

test('watch records a baseline file once, however often it is rewritten, and again if it matched in between', async (t) => {
  const { home, project, settingsFile, baselineFile } = await initProject(t);
  const original = await readFile(baselineFile, 'utf8');
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await forgeBaseline(baselineFile);
  await watch.waitFor(/tampered with on disk/);

  // The same forgery written again, then the baseline put back, then the forgery once more.
  // Each pause lets watch check the file before the next write. The alert stays up throughout.
  const forged = await readFile(baselineFile, 'utf8');
  await writeFile(baselineFile, forged);
  await delay(300);
  await writeFile(baselineFile, original);
  await delay(300);
  await writeFile(baselineFile, forged);
  await delay(300);
  // A change that shows on screen, so the log is complete once it does.
  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/Policy Drift Detected/);

  assert.deepEqual(await quitWatch(watch, home, project), [
    { type: 'watch-started', data: { permissions: BASELINE_PERMISSIONS } },
    STARTUP_CHECK,
    FORGED,
    FORGED,
    { type: 'settings-checked', data: { result: 'drift', permissions: {} } },
    { type: 'watch-stopped', data: { by: 'q' } },
  ]);
});

const TAMPER_NOT_RECORDED =
  "policywatch: A change to the baseline file was noticed, but it couldn't be recorded in the history log: ";

test('watch says when a baseline file change could not be recorded, tries it only once, and exits 1', async (t) => {
  const { home, project, baselineFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await blockHistory(home);

  await forgeBaseline(baselineFile);
  await watch.waitFor(
    /policywatch: A change to the baseline file was noticed, but it couldn't be recorded in the history log: Could not write .*\.jsonl/,
  );
  await watch.waitFor(/tampered with on disk/);
  // The same forgery again, so this check repeats the one that failed: it isn't tried again.
  await writeFile(baselineFile, await readFile(baselineFile, 'utf8'));
  await delay(300);

  await unblockHistory(home);
  await quitWatch(watch, home, project, 1);
  assert.equal(watch.output().split(TAMPER_NOT_RECORDED).length - 1, 1);
});

test('a baseline file change while l waits for y is recorded, and y loads what l showed, still flagged', async (t) => {
  const { home, project, baselineFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await forgeBaseline(baselineFile);
  await watch.waitFor(/Press \[l\] to review and load/);

  watch.press('l');
  await watch.waitFor(/would make these changes/);
  const allow = { allow: ['Bash(*)'] };
  const later = { ...JSON.parse(await readFile(baselineFile, 'utf8')), permissions: allow, hash: hashPermissions(allow) };
  await writeFile(baselineFile, JSON.stringify(later));
  await waitForEntries(home, project, 6);
  watch.press('y');
  await watch.waitFor(/Loaded the new baseline\.[\s\S]*tampered with on disk/);

  assert.deepEqual(await quitWatch(watch, home, project), [
    { type: 'watch-started', data: { permissions: BASELINE_PERMISSIONS } },
    STARTUP_CHECK,
    FORGED,
    { type: 'baseline-tampered', data: { file: 'valid', permissions: allow } },
    { type: 'baseline-loaded', data: { permissions: {} } },
    { type: 'watch-stopped', data: { by: 'q' } },
  ]);
});

test('r in watch still restores when the history log cannot be written, says so, and watch exits 1', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await blockHistory(home);
  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/Policy Drift Detected/);

  watch.press('r');
  await watch.waitFor(/policywatch: The permissions were restored, but it couldn't be recorded in the history log: /);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, 'utf8')), JSON.parse(SETTINGS));

  // With the log writable again, the stop is recorded, but the earlier gap still makes watch exit 1.
  await unblockHistory(home);
  watch.press('q');
  assert.equal(await watch.waitForExit(), 1);
});

test('a in watch still saves when the history log cannot be written, says so, and watch exits 1', async (t) => {
  const { home, project, settingsFile, baselineFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await blockHistory(home);
  await writeFile(settingsFile, NO_RULES);
  await watch.waitFor(/Policy Drift Detected/);

  watch.press('a');
  await watch.waitFor(/policywatch: The baseline was saved, but it couldn't be recorded in the history log: /);
  const saved = JSON.parse(await readFile(baselineFile, 'utf8')) as { permissions: unknown };
  assert.deepEqual(saved.permissions, {});

  await unblockHistory(home);
  watch.press('q');
  assert.equal(await watch.waitForExit(), 1);
});

test('l then y in watch still loads when the history log cannot be written, says so, and watch exits 1', async (t) => {
  const { home, project, baselineFile } = await initProject(t);
  const watch = startWatch(t, project, home);
  await watch.waitFor(/Settings match the baseline/);
  await blockHistory(home);
  await forgeBaseline(baselineFile);
  await watch.waitFor(/Press \[l\] to review and load/);

  watch.press('l');
  await watch.waitFor(/would make these changes/);
  watch.press('y');
  await watch.waitFor(/policywatch: The baseline was loaded, but it couldn't be recorded in the history log: /);
  // The loaded baseline has no rules, so the deny rule still in the settings is flagged as unprotected.
  await watch.waitFor(/aren't in the baseline/);

  await unblockHistory(home);
  watch.press('q');
  assert.equal(await watch.waitForExit(), 1);
});

/** Keys whose action changes nothing while the settings match, and what each says when it can't be recorded. */
const UNCHANGING_ACTIONS: [string, RegExp][] = [
  ['r', /policywatch: The permissions were restored, but it couldn't be recorded in the history log: /],
  ['a', /policywatch: The baseline was saved, but it couldn't be recorded in the history log: /],
];

for (const [key, notRecorded] of UNCHANGING_ACTIONS) {
  test(`${key} in watch exits 1 when only its own entry could not be recorded`, async (t) => {
    const { home, project } = await initProject(t);
    const watch = startWatch(t, project, home);
    await watch.waitFor(/Settings match the baseline/);
    await blockHistory(home);

    // The settings already match, so the check after the action repeats the last one: nothing else fails.
    watch.press(key);
    await watch.waitFor(notRecorded);
    await unblockHistory(home);
    await quitWatch(watch, home, project, 1);
  });
}

/** The time at the start of a history line, which depends on when and where the test runs. */
const HISTORY_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2} {2}/gm;

test('--help lists history', () => {
  assert.match(runCli(['--help']).stdout, /^ {2}history \[options\] +Show this project's permission history/m);
});

test('history lists what happened to the project, oldest first, with what changed in its rules', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } }));
  assert.equal(runCli(['accept'], { cwd: project, home }).status, 0);
  await writeFile(settingsFile, NO_RULES);
  assert.equal(runCli(['revert'], { cwd: project, home }).status, 0);

  const history = runCli(['history'], { cwd: project, home });
  assert.equal(history.status, 0, history.stderr);
  assert.equal(history.stderr, '');
  assert.equal(
    history.stdout.replace(HISTORY_TIME, ''),
    [
      `History for ${await realpath(project)}`,
      '',
      'History started',
      'Baseline saved by init',
      `    - Added to 'deny': "Read(./.env)"`,
      'Baseline saved by accept',
      `    - Removed from 'deny': "Read(./.env)"`,
      `    - Added to 'allow': "Bash(npm test)"`,
      // revert wrote the accepted rules back, so nothing changed since accept's entry.
      'Settings restored by revert',
      '',
    ].join('\n'),
  );
});

test('history shows times in the system time zone, with its offset', async (t) => {
  const { home, project } = await initProject(t);
  const history = runCli(['history'], { cwd: project, home, env: { TZ: 'Asia/Kolkata' } });
  const times = history.stdout.match(HISTORY_TIME) ?? [];
  assert.equal(times.length, 2);
  for (const time of times) {
    assert.match(time, /\+05:30 {2}$/);
  }
});

test('history in a folder with no history says so, and creates nothing', async (t) => {
  const home = await tempDir(t);
  const folder = await tempDir(t);
  const history = runCli(['history'], { cwd: folder, home });
  assert.equal(history.status, 0, history.stderr);
  assert.equal(history.stdout, `No history recorded for ${await realpath(folder)} yet.\n`);
  assert.deepEqual(await readdir(home), []);
});

test('history leaves the log exactly as it was', async (t) => {
  const { home, project } = await initProject(t);
  const file = await historyFileOf(home, project);
  const before = await readFile(file, 'utf8');
  assert.equal(runCli(['history'], { cwd: project, home }).status, 0);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual(await readdir(path.dirname(file)), [path.basename(file)]);
});

test('history shows what it can of a damaged log, then lists the problems in red on stderr and exits 1', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, NO_RULES);
  assert.equal(runCli(['accept'], { cwd: project, home }).status, 0);
  // Line 2, init's entry, edited without a new hash.
  const file = await historyFileOf(home, project);
  await writeFile(file, (await readFile(file, 'utf8')).replace('"via":"init"', '"via":"accept"'));

  const history = runCli(['history'], { cwd: project, home });
  assert.equal(history.status, 1);
  assert.deepEqual(history.stdout.replace(HISTORY_TIME, '').split('\n').slice(2), [
    'History started',
    'Baseline saved by accept',
    '',
  ]);
  assert.equal(
    history.stderr,
    [
      '⚠ The history log has problems, so this history may be incomplete or altered:',
      "- line 2 doesn't match its hash",
      '- line 3 follows the damaged line 2 without a restart, so line 2 was changed after line 3 was written',
      '',
    ].join('\n'),
  );
  const colored = runCli(['history'], { cwd: project, home, env: { FORCE_COLOR: '1' } });
  assert.ok(colored.stderr.startsWith('\u{1b}[31m⚠ The history log has problems'), colored.stderr);
});

test('history shows an entry whose details do not fit its type, and lists it as a problem', async (t) => {
  const { home, project } = await initProject(t);
  const [, last] = (await historyOf(home, project)).entries;
  assert.ok(last !== undefined);
  // A forged entry with a valid hash, so only its details are wrong.
  const unsealed: Omit<HistoryEntry, 'hash'> = {
    v: 1,
    seq: last.seq + 1,
    at: new Date().toISOString(),
    type: 'watch-stopped',
    data: { by: 'SIGKILL' },
    prev: last.hash,
  };
  await appendFile(await historyFileOf(home, project), `${JSON.stringify({ ...unsealed, hash: hashEntry(unsealed) })}\n`);

  const history = runCli(['history'], { cwd: project, home });
  assert.equal(history.status, 1);
  assert.match(history.stdout.replace(HISTORY_TIME, ''), /^A "watch-stopped" entry whose details don't fit its type$/m);
  assert.match(history.stderr, /^- the "watch-stopped" entry numbered 2 has details that don't fit its type$/m);
});

test('history exits 1 with a message when the log cannot be read', async (t) => {
  const { home, project } = await initProject(t);
  const file = await historyFileOf(home, project);
  await rm(file);
  await mkdir(file);
  const history = runCli(['history'], { cwd: project, home });
  assert.equal(history.status, 1);
  assert.match(history.stderr, /^policywatch: Could not read .*\.jsonl: /);
});

/** Every line of the project's history log, read as JSON, exactly as stored. */
async function storedEntries(home: string, project: string): Promise<unknown[]> {
  const text = await readFile(await historyFileOf(home, project), 'utf8');
  return text.split('\n').filter((line) => line !== '').map((line): unknown => JSON.parse(line));
}

test('history --help lists --json', () => {
  assert.match(runCli(['history', '--help']).stdout, /^ {2}--json +Print the history as JSON/m);
});

test('history --json prints the project and every entry exactly as the log stores it, with no problems', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, NO_RULES);
  assert.equal(runCli(['revert'], { cwd: project, home }).status, 0);

  const history = runCli(['history', '--json'], { cwd: project, home });
  assert.equal(history.status, 0, history.stderr);
  assert.equal(history.stderr, '');
  const entries = await storedEntries(home, project);
  assert.equal(entries.length, 3);
  assert.deepEqual(JSON.parse(history.stdout), { project: await realpath(project), entries, problems: [] });
});

test('history --json in a folder with no history prints empty lists, and creates nothing', async (t) => {
  const home = await tempDir(t);
  const folder = await tempDir(t);
  const history = runCli(['history', '--json'], { cwd: folder, home });
  assert.equal(history.status, 0, history.stderr);
  assert.deepEqual(JSON.parse(history.stdout), { project: await realpath(folder), entries: [], problems: [] });
  assert.deepEqual(await readdir(home), []);
});

test('history --json of a damaged log holds the entries it can read and the problems, also listed in red on stderr, and exits 1', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  await writeFile(settingsFile, NO_RULES);
  assert.equal(runCli(['accept'], { cwd: project, home }).status, 0);
  // Line 2, init's entry, edited without a new hash.
  const file = await historyFileOf(home, project);
  await writeFile(file, (await readFile(file, 'utf8')).replace('"via":"init"', '"via":"accept"'));
  const [started, , accepted] = await storedEntries(home, project);

  const history = runCli(['history', '--json'], { cwd: project, home, env: { FORCE_COLOR: '1' } });
  assert.equal(history.status, 1);
  const problems = [
    "line 2 doesn't match its hash",
    'line 3 follows the damaged line 2 without a restart, so line 2 was changed after line 3 was written',
  ];
  assert.deepEqual(JSON.parse(history.stdout), { project: await realpath(project), entries: [started, accepted], problems });
  assert.ok(history.stderr.startsWith('\u{1b}[31m⚠ The history log has problems'), history.stderr);
  assert.equal(
    stripVTControlCharacters(history.stderr),
    ['⚠ The history log has problems, so this history may be incomplete or altered:', ...problems.map((p) => `- ${p}`), ''].join('\n'),
  );
});

test('history --json exits 1 with a message, and prints nothing, when the log cannot be read', async (t) => {
  const { home, project } = await initProject(t);
  const file = await historyFileOf(home, project);
  await rm(file);
  await mkdir(file);
  const history = runCli(['history', '--json'], { cwd: project, home });
  assert.equal(history.status, 1);
  assert.equal(history.stdout, '');
  assert.match(history.stderr, /^policywatch: Could not read .*\.jsonl: /);
});

test('history --json writes characters a terminal could act on in a rule as escapes, and reads back as the rule', async (t) => {
  const { home, project, settingsFile } = await initProject(t);
  // The one-character form of the escape that starts terminal commands, here one that clears the screen.
  const rule = 'Bash(echo \u{9b}2J)';
  await writeFile(settingsFile, JSON.stringify({ permissions: { allow: [rule] } }));
  assert.equal(runCli(['accept'], { cwd: project, home }).status, 0);

  const history = runCli(['history', '--json'], { cwd: project, home });
  assert.equal(history.status, 0, history.stderr);
  assert.ok(!history.stdout.includes('\u{9b}'), 'the raw escape character was printed');
  assert.ok(history.stdout.includes('"Bash(echo \\u009b2J)"'), history.stdout);
  assert.deepEqual(JSON.parse(history.stdout).entries, await storedEntries(home, project));
});

/** A project whose `.claude` folder holds `files`, and the paths the scan prints for its two settings files. */
async function scanProject(t: TestContext, files: Record<string, string>) {
  const project = await tempDir(t);
  await mkdir(path.join(project, '.claude'));
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(path.join(project, '.claude', name), contents);
  }
  const claude = path.join(await realpath(project), '.claude');
  return { project, local: path.join(claude, 'settings.local.json'), shared: path.join(claude, 'settings.json') };
}

test('--help lists scan', () => {
  assert.match(runCli(['--help']).stdout, /^ {2}scan \[options\] +Check this project's settings files for secrets/m);
});

test('scan lists the secrets in both settings files by place, never the secrets, offers to remove the local allow rules, records nothing, and exits 1', async (t) => {
  const home = await tempDir(t);
  const { project, local, shared } = await scanProject(t, {
    'settings.local.json': JSON.stringify({ permissions: { allow: ['Bash(npm test)', 'Bash(login password=not-a-real-pass-1)'] } }),
    'settings.json': JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'not-a-real-token-1' } }),
  });
  const scan = runCli(['scan'], { cwd: project, home });
  assert.equal(scan.status, 1);
  assert.equal(
    scan.stdout,
    [
      `✖ Possible secrets in ${local}:`,
      "- Rule 2 in 'allow': credential assignment",
      `✖ Possible secrets in ${shared}:`,
      `- Entry "ANTHROPIC_AUTH_TOKEN" in 'env': credential assignment`,
      '',
      `To remove the allow rules listed under ${local}: policywatch scan --remove`,
      '',
    ].join('\n'),
  );
  assert.equal(scan.stderr, '');
  assert.ok(!scan.stdout.includes('not-a-real'));
  assert.deepEqual(await readdir(home), []);
});

test('scan of settings with no secrets says so, names a missing file, and exits 0', async (t) => {
  const { project, local, shared } = await scanProject(t, { 'settings.local.json': SETTINGS });
  const scan = runCli(['scan'], { cwd: project, home: await tempDir(t) });
  assert.equal(scan.status, 0, scan.stderr);
  assert.equal(scan.stdout, `✔ No secrets found in ${local}\nNo file at ${shared}\n`);
});

test('scan exits 1 when a file cannot be checked, without quoting it', async (t) => {
  const { project, local, shared } = await scanProject(t, {
    'settings.local.json': '{"env": {"DB_PASSWORD": not-a-real-pass-1}}',
    'settings.json': SETTINGS,
  });
  const scan = runCli(['scan'], { cwd: project, home: await tempDir(t) });
  assert.equal(scan.status, 1);
  assert.equal(scan.stdout, `⚠ Could not check ${local}: not valid JSON\n✔ No secrets found in ${shared}\n`);
  assert.equal(scan.stderr, '');
});

/** Git's environment for a test repository, without the user's or the system's git config and ignore files. */
function isolatedGit(home: string): NodeJS.ProcessEnv {
  return { GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: path.join(home, '.config') };
}

test("scan says under a tracked local file that a push sends it, exits 1, and leaves git's index as it was", async (t) => {
  const home = await tempDir(t);
  const { project, local, shared } = await scanProject(t, {
    'settings.local.json': JSON.stringify({ permissions: { allow: ['Bash(login password=not-a-real-pass-1)'] } }),
    'settings.json': SETTINGS,
  });
  const env = isolatedGit(home);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, env: { ...cliEnv(home), ...env }, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.claude/settings.local.json');
  const index = await readFile(path.join(project, '.git', 'index'));
  const scan = runCli(['scan'], { cwd: project, home, env });
  assert.equal(scan.status, 1, scan.stderr);
  assert.equal(
    scan.stdout,
    [
      `✖ Possible secrets in ${local}:`,
      "- Rule 1 in 'allow': credential assignment",
      '  Tracked by git, so a push sends it. If it has been pushed, treat these secrets as leaked.',
      // Not ignored, but meant to be shared and clean, so git's answer isn't worth a line.
      `✔ No secrets found in ${shared}`,
      '',
      `To remove the allow rules listed under ${local}: policywatch scan --remove`,
      '',
    ].join('\n'),
  );
  assert.equal(scan.stderr, '');
  assert.ok(!scan.stdout.includes('not-a-real'));
  assert.deepEqual(await readFile(path.join(project, '.git', 'index')), index);
  assert.deepEqual(await readdir(home), []);
});

test("scan exits 1 when it can't ask git about a file, and says why under it", async (t) => {
  const { project, local, shared } = await scanProject(t, { 'settings.local.json': SETTINGS });
  const scan = runCli(['scan'], { cwd: project, home: await tempDir(t), env: { PATH: '' } });
  assert.equal(scan.status, 1, scan.stderr);
  assert.equal(
    scan.stdout,
    `✔ No secrets found in ${local}\n  ⚠ Couldn't ask git: Could not run git: spawn git ENOENT\nNo file at ${shared}\n`,
  );
  assert.equal(scan.stderr, '');
});

test('scan says under the local file that a Docker build would send it and npm would publish it, runs neither, and exits 0', async (t) => {
  const home = await tempDir(t);
  const { project, local, shared } = await scanProject(t, { 'settings.local.json': SETTINGS });
  await writeFile(path.join(project, 'Dockerfile'), 'FROM scratch\n');
  // A script npm would run on packing, which would leave a file behind.
  const scripts = { prepack: "node -e \"require('fs').writeFileSync('npm-ran', '')\"" };
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0', scripts }));
  const scan = runCli(['scan'], { cwd: project, home });
  assert.equal(scan.status, 0, scan.stderr);
  assert.equal(
    scan.stdout,
    [
      `✔ No secrets found in ${local}`,
      "  In the Docker build context, as .dockerignore doesn't leave it out. Add it there.",
      `  Packed by npm, so 'npm publish' would publish it. Leave it out with .npmignore or package.json's "files".`,
      `No file at ${shared}`,
      '',
    ].join('\n'),
  );
  assert.equal(scan.stderr, '');
  assert.deepEqual((await readdir(project)).sort(), ['.claude', 'Dockerfile', 'package.json']);
  assert.deepEqual(await readdir(home), []);
});

test("scan exits 1 when it can't tell what a Docker build would send, and says why under the file", async (t) => {
  const { project, local, shared } = await scanProject(t, { 'settings.local.json': SETTINGS });
  await writeFile(path.join(project, 'Dockerfile'), 'FROM scratch\n');
  await writeFile(path.join(project, '.dockerignore'), '!\n');
  const scan = runCli(['scan'], { cwd: project, home: await tempDir(t) });
  assert.equal(scan.status, 1, scan.stderr);
  assert.equal(
    scan.stdout,
    [
      `✔ No secrets found in ${local}`,
      "  ⚠ Couldn't tell whether Docker sends it: .dockerignore line 1 is not a pattern Docker accepts, so Docker would refuse to build",
      `No file at ${shared}`,
      '',
    ].join('\n'),
  );
  assert.equal(scan.stderr, '');
});

// Every secret here is fake.
const PASSWORD_RULE = 'Bash(login password=not-a-real-pass-1)';
const BEARER_RULE = "Bash(curl -H 'Authorization: Bearer notarealtoken0000000000' https://example.test)";
const URL_RULE = 'Bash(psql postgres://dev:not-a-real-pass@localhost/db)';
const ROTATE = 'Rotate the secrets in the removed rules, so that any copy left anywhere is useless.';
const WATCH_RELOAD = "If 'policywatch watch' is running, press [l] there to load the new baseline.";

/** A project whose local settings hold `permissions`, with a baseline saved from them by init under a temporary HOME. */
async function initScanProject(t: TestContext, permissions: Record<string, unknown>) {
  const home = await tempDir(t);
  const paths = await scanProject(t, { 'settings.local.json': JSON.stringify({ permissions }) });
  const init = runCli(['init'], { cwd: paths.project, home });
  assert.equal(init.status, 0, init.stderr);
  return { home, ...paths, log: await historyFileOf(home, paths.project) };
}

/** The settings file's permissions, as it now holds them. */
async function permissionsIn(file: string): Promise<unknown> {
  return (JSON.parse(await readFile(file, 'utf8')) as { permissions: unknown }).permissions;
}

test('scan --help lists --remove', () => {
  assert.match(runCli(['scan', '--help']).stdout, /^ {2}--remove +Remove allow rules that look like they hold a secret/m);
});

test('scan --remove takes allow rules holding possible secrets out of the local file and the baseline, records it, and exits 0', async (t) => {
  const { home, project, local, shared, log } = await initScanProject(t, { allow: ['Bash(npm test)', PASSWORD_RULE], deny: ['Read(./.env)'] });
  const scan = runCli(['scan', '--remove'], { cwd: project, home });
  assert.equal(scan.status, 0, scan.stderr);
  assert.equal(
    scan.stdout,
    [
      `✖ Possible secrets in ${local}:`,
      "- Rule 2 in 'allow': credential assignment",
      `No file at ${shared}`,
      '',
      `✔ Removed 1 allow rule from ${local}.`,
      '✔ Removed 1 allow rule from the baseline.',
      WATCH_RELOAD,
      // init's entry holds the rule it saved.
      `The history log still holds copies of the removed rules in 1 entry. It is only on this machine: deleting ${log} removes them, along with this project's history.`,
      ROTATE,
      '',
    ].join('\n'),
  );
  assert.equal(scan.stderr, '');
  assert.ok(!scan.stdout.includes('not-a-real'));
  const left = { allow: ['Bash(npm test)'], deny: ['Read(./.env)'] };
  assert.deepEqual(await permissionsIn(local), left);

  const { entries, problems } = await historyOf(home, project);
  assert.deepEqual(problems, []);
  assert.deepEqual(entries.map((entry) => entry.type), ['history-started', 'baseline-saved', 'secrets-removed']);
  assert.deepEqual(entries[2]?.data, { removed: 1, permissions: left, baseline: { result: 'updated', removed: 1, permissions: left } });

  // The baseline lost the rule too, so revert can't put it back.
  await writeFile(local, JSON.stringify({ permissions: { allow: [PASSWORD_RULE] } }));
  assert.equal(runCli(['revert'], { cwd: project, home }).status, 0);
  assert.deepEqual(await permissionsIn(local), left);
});

test('scan --remove leaves deny rules, env entries and the shared file to the user, says so, and exits 1', async (t) => {
  const home = await tempDir(t);
  const sharedText = JSON.stringify({ permissions: { allow: [URL_RULE] } });
  const { project, local } = await scanProject(t, {
    'settings.local.json': JSON.stringify({ permissions: { allow: [PASSWORD_RULE], deny: [BEARER_RULE] }, env: { DB_PASSWORD: 'not-a-real-pass-2' } }),
    'settings.json': sharedText,
  });
  const scan = runCli(['scan', '--remove'], { cwd: project, home });
  assert.equal(scan.status, 1, scan.stderr);
  assert.ok(
    scan.stdout.endsWith(
      [
        '',
        `✔ Removed 1 allow rule from ${local}.`,
        ROTATE,
        'Left for you: 3 possible secrets listed above. Remove them by hand, then rotate them.',
        `policywatch removes only allow rules from ${local}: removing a deny or ask rule would loosen your rules, and your setup may need an env entry.`,
        '',
      ].join('\n'),
    ),
    scan.stdout,
  );
  assert.equal(scan.stderr, '');
  assert.deepEqual(JSON.parse(await readFile(local, 'utf8')), {
    permissions: { allow: [], deny: [BEARER_RULE] },
    env: { DB_PASSWORD: 'not-a-real-pass-2' },
  });
  assert.equal(await readFile(path.join(project, '.claude', 'settings.json'), 'utf8'), sharedText);
  const { entries } = await historyOf(home, project);
  assert.deepEqual(entries.at(-1)?.data, { removed: 1, permissions: { allow: [], deny: [BEARER_RULE] }, baseline: { result: 'none' } });
});

test('scan --remove cleans a baseline that still holds a rule already removed from the file, and records it', async (t) => {
  const { home, project, local, shared, log } = await initScanProject(t, { allow: [PASSWORD_RULE] });
  await writeFile(local, JSON.stringify({ permissions: { allow: [] } }));
  const scan = runCli(['scan', '--remove'], { cwd: project, home });
  assert.equal(scan.status, 0, scan.stderr);
  assert.equal(
    scan.stdout,
    [
      `✔ No secrets found in ${local}`,
      `No file at ${shared}`,
      '',
      `Nothing removed from ${local}: no allow rule there looks like it holds a secret.`,
      '✔ Removed 1 allow rule from the baseline.',
      WATCH_RELOAD,
      `The history log still holds copies of the removed rules in 1 entry. It is only on this machine: deleting ${log} removes them, along with this project's history.`,
      ROTATE,
      '',
    ].join('\n'),
  );
  const { entries } = await historyOf(home, project);
  assert.deepEqual(entries.at(-1)?.data, {
    removed: 0,
    permissions: { allow: [] },
    baseline: { result: 'updated', removed: 1, permissions: { allow: [] } },
  });
});

test('scan --remove counts the copies in the log of a rule it removed from the settings file alone', async (t) => {
  const { home, project, local, log } = await initScanProject(t, { allow: [PASSWORD_RULE] });
  // A baseline without the rule, then the rule back by hand: only init's entry holds it.
  await writeFile(local, JSON.stringify({ permissions: {} }));
  assert.equal(runCli(['accept'], { cwd: project, home }).status, 0);
  await writeFile(local, JSON.stringify({ permissions: { allow: [PASSWORD_RULE] } }));
  const scan = runCli(['scan', '--remove'], { cwd: project, home });
  assert.equal(scan.status, 0, scan.stderr);
  assert.ok(
    scan.stdout.endsWith(
      [
        `✔ Removed 1 allow rule from ${local}.`,
        `The history log still holds copies of the removed rules in 1 entry. It is only on this machine: deleting ${log} removes them, along with this project's history.`,
        ROTATE,
        '',
      ].join('\n'),
    ),
    scan.stdout,
  );
});

test('scan --remove changes nothing when the local file cannot be checked, records nothing, and exits 1', async (t) => {
  const { home, project, local } = await initScanProject(t, { allow: [PASSWORD_RULE] });
  const baselinesDir = path.join(home, '.policywatch', 'baselines');
  const [baselineName] = await readdir(baselinesDir);
  assert.ok(baselineName !== undefined);
  const baselineFile = path.join(baselinesDir, baselineName);
  const broken = `{"permissions": {"allow": ["${PASSWORD_RULE}"]`;
  await writeFile(local, broken);
  const baseline = await readFile(baselineFile, 'utf8');
  const scan = runCli(['scan', '--remove'], { cwd: project, home });
  assert.equal(scan.status, 1);
  assert.ok(scan.stdout.startsWith(`⚠ Could not check ${local}: not valid JSON\n`), scan.stdout);
  assert.ok(!scan.stdout.includes('Removed'), scan.stdout);
  assert.equal(scan.stderr, `policywatch: ${local} is not valid JSON\n`);
  assert.equal(await readFile(local, 'utf8'), broken);
  assert.equal(await readFile(baselineFile, 'utf8'), baseline);
  assert.equal((await historyOf(home, project)).entries.length, 2);
});

/** Puts a folder where the project's history log goes, so it can be neither read nor written. */
async function breakLog(log: string): Promise<void> {
  await rm(log);
  await mkdir(log);
}

test('scan --remove still removes and reports when the history log cannot be read, says so, and exits 1', async (t) => {
  const { home, project, local, log } = await initScanProject(t, { allow: [PASSWORD_RULE] });
  await breakLog(log);
  const scan = runCli(['scan', '--remove'], { cwd: project, home });
  assert.equal(scan.status, 1);
  assert.ok(
    scan.stdout.endsWith(
      [
        '',
        `✔ Removed 1 allow rule from ${local}.`,
        '✔ Removed 1 allow rule from the baseline.',
        WATCH_RELOAD,
        ROTATE,
        '',
      ].join('\n'),
    ),
    scan.stdout,
  );
  const [uncounted, unrecorded, ...rest] = scan.stderr.split('\n');
  assert.ok(uncounted?.startsWith(`policywatch: Couldn't count the copies of the removed rules in the history log: Could not read ${log}`), scan.stderr);
  assert.ok(unrecorded?.startsWith("policywatch: The rules were removed, but it couldn't be recorded in the history log: "), scan.stderr);
  assert.deepEqual(rest, ['']);
  assert.deepEqual(await permissionsIn(local), { allow: [] });
});

test('scan --remove with nothing to remove does not read the history log, so one that cannot be read does not fail it', async (t) => {
  const { home, project, log } = await initScanProject(t, { deny: ['Read(./.env)'] });
  await breakLog(log);
  const scan = runCli(['scan', '--remove'], { cwd: project, home });
  assert.equal(scan.status, 0, scan.stderr);
  assert.equal(scan.stderr, '');
});

test('scan --remove with nothing to remove changes nothing, records nothing, and exits 0', async (t) => {
  const { home, project, local, shared } = await initScanProject(t, { deny: ['Read(./.env)'] });
  const before = await readFile(local, 'utf8');
  const scan = runCli(['scan', '--remove'], { cwd: project, home });
  assert.equal(scan.status, 0, scan.stderr);
  assert.equal(
    scan.stdout,
    [
      `✔ No secrets found in ${local}`,
      `No file at ${shared}`,
      '',
      `Nothing removed from ${local}: no allow rule there looks like it holds a secret.`,
      '',
    ].join('\n'),
  );
  assert.equal(await readFile(local, 'utf8'), before);
  assert.equal((await historyOf(home, project)).entries.length, 2);
});
