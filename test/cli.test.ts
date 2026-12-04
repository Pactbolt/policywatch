import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hashPermissions } from '../src/baseline.js';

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

/** Runs the built CLI to completion. */
function runCli(args: string[], options: { cwd?: string; home?: string } = {}): CliResult {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: options.cwd,
    env: cliEnv(options.home),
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

test('error messages escape terminal control characters quoted from a file', async (t) => {
  const project = await tempDir(t);
  await mkdir(path.join(project, '.claude'));
  await writeFile(path.join(project, '.claude', 'settings.local.json'), '{"permissions": \u{1b}[2J}');

  const result = runCli(['init'], { cwd: project, home: await tempDir(t) });
  assert.equal(result.status, 1);
  assert.ok(!result.stderr.includes('\u{1b}[2J'), 'the crafted clear-screen sequence was printed');
  assert.match(result.stderr, /\\u001b\[2J/);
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
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  });
  let output = '';
  let searchFrom = 0;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));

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

    /** Resolves with the exit code once the process ends. */
    async waitForExit(): Promise<number | null> {
      const exit = once(child, 'exit').then(([code]) => code as number | null);
      const timeout = delay(5_000, undefined, { ref: false }).then(() =>
        assert.fail(`watch did not exit. Output so far:\n${output}`),
      );
      return child.exitCode ?? Promise.race([exit, timeout]);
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
  assert.match(result.stderr, /was corrupted \(not valid JSON: .*\), so it was replaced/);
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

test('accept with nothing changed just saves', async (t) => {
  const { home, project } = await initProject(t);

  const accept = runCli(['accept'], { cwd: project, home });
  assert.equal(accept.status, 0, accept.stderr);
  assert.match(accept.stdout, /^. Baseline updated for .*: 1 deny, 0 ask, 0 allow rules\./);
  assert.equal(accept.stderr, '');
});

test('watch without a baseline exits 1 and says to run init', async (t) => {
  const result = runCli(['watch'], { cwd: await tempDir(t), home: await tempDir(t) });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Run 'policywatch init' first\./);
});
