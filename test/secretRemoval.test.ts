import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { baselinePath, readBaseline, saveBaseline, SettingsFileError, settingsPath } from '../src/baseline.js';
import { appendEvent, checkHistory, type HistoryEntry, type HistoryEvent } from '../src/history.js';
import { historyProblems } from '../src/historyReport.js';
import {
  entriesHolding,
  removeSecretRules,
  removeSecretRulesFromBaseline,
  secretsRemoved,
  type BaselineRemoval,
} from '../src/secretRemoval.js';
import type { Permissions } from '../src/types.js';

// Every secret here is fake.
const PASSWORD_RULE = 'Bash(login password=not-a-real-pass-1)';
const BEARER_RULE = "Bash(curl -H 'Authorization: Bearer notarealtoken0000000000' https://example.test)";
const URL_RULE = 'Bash(psql postgres://dev:not-a-real-pass@localhost/db)';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A project whose `.claude/settings.local.json` holds `contents`. */
async function project(t: TestContext, contents: string): Promise<string> {
  const dir = await tempDir(t);
  await mkdir(path.join(dir, '.claude'));
  await writeFile(settingsPath(dir), contents);
  return dir;
}

/** The text policywatch writes for `settings`. */
function written(settings: unknown): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

test('allow rules holding possible secrets are removed, and the other allow rules stay in order', async (t) => {
  const dir = await project(t, JSON.stringify({ permissions: { allow: ['Bash(npm test)', PASSWORD_RULE, 'Read(./src/**)', BEARER_RULE] } }));
  const removal = await removeSecretRules(dir);
  assert.equal(await readFile(settingsPath(dir), 'utf8'), written({ permissions: { allow: ['Bash(npm test)', 'Read(./src/**)'] } }));
  assert.deepEqual(removal, {
    settingsFile: settingsPath(dir),
    removed: [1, 3],
    rules: [PASSWORD_RULE, BEARER_RULE],
    permissions: { allow: ['Bash(npm test)', 'Read(./src/**)'] },
  });
});

test('deny and ask rules and env entries holding possible secrets are left in the file', async (t) => {
  const settings = {
    permissions: { allow: [PASSWORD_RULE], deny: [BEARER_RULE], ask: [URL_RULE] },
    env: { DB_PASSWORD: 'not-a-real-pass-2' },
  };
  const dir = await project(t, JSON.stringify(settings));
  const removal = await removeSecretRules(dir);
  const after = { permissions: { allow: [], deny: [BEARER_RULE], ask: [URL_RULE] }, env: { DB_PASSWORD: 'not-a-real-pass-2' } };
  assert.equal(await readFile(settingsPath(dir), 'utf8'), written(after));
  assert.deepEqual(removal.removed, [0]);
  assert.deepEqual(removal.permissions, after.permissions);
});

test("the file's other keys keep their values and their order, with permissions not first", async (t) => {
  const settings = {
    env: { NODE_ENV: 'development' },
    permissions: { defaultMode: 'acceptEdits', allow: ['Bash(npm test)', PASSWORD_RULE], additionalDirectories: ['../docs'], future: { x: 1 } },
    hooks: { PreToolUse: [] },
  };
  const dir = await project(t, JSON.stringify(settings));
  await removeSecretRules(dir);
  const after = { ...settings, permissions: { ...settings.permissions, allow: ['Bash(npm test)'] } };
  assert.equal(await readFile(settingsPath(dir), 'utf8'), written(after));
});

test('a file whose allow rules all hold possible secrets keeps an empty allow list', async (t) => {
  const dir = await project(t, JSON.stringify({ permissions: { allow: [PASSWORD_RULE, URL_RULE] } }));
  const removal = await removeSecretRules(dir);
  assert.equal(await readFile(settingsPath(dir), 'utf8'), written({ permissions: { allow: [] } }));
  assert.deepEqual(removal.removed, [0, 1]);
});

test('a rule listed twice is removed both times, and given once among the rules removed', async (t) => {
  const dir = await project(t, JSON.stringify({ permissions: { allow: [PASSWORD_RULE, 'Bash(npm test)', PASSWORD_RULE] } }));
  const removal = await removeSecretRules(dir);
  assert.equal(await readFile(settingsPath(dir), 'utf8'), written({ permissions: { allow: ['Bash(npm test)'] } }));
  assert.deepEqual(removal.removed, [0, 2]);
  assert.deepEqual(removal.rules, [PASSWORD_RULE]);
});

test('with no allow rule holding a possible secret, the file is left exactly as it was', async (t) => {
  // Odd spacing and key order that a rewrite would change, and secrets only where nothing is removed.
  const contents = `{"permissions":{"deny":["${URL_RULE}"],   "allow":["Bash(npm test)"]},\n"env":{"DB_PASSWORD":"not-a-real-pass-2"}}`;
  const dir = await project(t, contents);
  const removal = await removeSecretRules(dir);
  assert.equal(await readFile(settingsPath(dir), 'utf8'), contents);
  assert.deepEqual(removal.removed, []);
  assert.deepEqual(removal.rules, []);
});

test('a file with no allow list, or no permissions, is left exactly as it was', async (t) => {
  for (const contents of ['{"permissions":{"deny":[]}}', '{"env":{}}', '{}']) {
    const dir = await project(t, contents);
    const removal = await removeSecretRules(dir);
    assert.equal(await readFile(settingsPath(dir), 'utf8'), contents);
    assert.deepEqual(removal.removed, [], contents);
  }
});

test('a missing settings file stays missing, and no .claude folder is made', async (t) => {
  const dir = await tempDir(t);
  const removal = await removeSecretRules(dir);
  assert.deepEqual(removal, { settingsFile: settingsPath(dir), removed: [], rules: [], permissions: undefined });
  assert.deepEqual(await readdir(dir), []);
});

const BAD_FILES = [
  ['not valid JSON', `{"permissions":{"allow":["${PASSWORD_RULE}"]`, 'is not valid JSON'],
  ['valid JSON, but not an object', `["${PASSWORD_RULE}"]`, 'is valid JSON, but not an object'],
  ['an allow list that is not all text', `{"permissions":{"allow":["${PASSWORD_RULE}", 1]}}`, 'is not a valid Claude Code settings file'],
  ['permissions that are not an object', `{"permissions":"${PASSWORD_RULE}"}`, 'is not a valid Claude Code settings file'],
] as const;

for (const [what, contents, says] of BAD_FILES) {
  test(`a settings file that is ${what} is left as it was, with an error that doesn't quote it`, async (t) => {
    const dir = await project(t, contents);
    await assert.rejects(removeSecretRules(dir), (error: Error) => {
      assert.ok(error instanceof SettingsFileError, String(error));
      assert.ok(error.message.startsWith(`${settingsPath(dir)} ${says}`), error.message);
      assert.ok(!error.message.includes('not-a-real'), error.message);
      return true;
    });
    assert.equal(await readFile(settingsPath(dir), 'utf8'), contents);
  });
}

/** A project folder, by its real path as the baseline names it, and a state folder holding its baseline of `permissions`. */
async function baselined(t: TestContext, permissions: Permissions) {
  const project = await realpath(await tempDir(t));
  const stateDir = await tempDir(t);
  await saveBaseline(stateDir, project, permissions);
  return { project, stateDir, file: baselinePath(stateDir, project) };
}

test('a baseline loses its allow rules holding possible secrets, each copy, and keeps everything else', async (t) => {
  const permissions = {
    allow: [PASSWORD_RULE, 'Bash(npm test)', BEARER_RULE, PASSWORD_RULE],
    deny: ['Read(./.env)'],
    defaultMode: 'acceptEdits',
    additionalDirectories: ['../docs'],
    future: { x: 1 },
  };
  const { project, stateDir } = await baselined(t, permissions);
  const removal = await removeSecretRulesFromBaseline(project, stateDir);
  const kept = { ...permissions, allow: ['Bash(npm test)'] };
  // Read back through its checks, so its hash was saved for the new permissions.
  assert.deepEqual((await readBaseline(project, stateDir)).permissions, kept);
  assert.deepEqual(removal, {
    result: 'updated',
    removed: [0, 2, 3],
    rules: [PASSWORD_RULE, BEARER_RULE],
    baseline: await readBaseline(project, stateDir),
  });
});

test('a baseline loses them even when the settings file no longer has them, and no settings file is made', async (t) => {
  const { project, stateDir } = await baselined(t, { allow: [PASSWORD_RULE] });
  const removal = await removeSecretRulesFromBaseline(project, stateDir);
  assert.deepEqual((await readBaseline(project, stateDir)).permissions, { allow: [] });
  assert.equal(removal.result, 'updated');
  assert.deepEqual(await readdir(project), []);
});

test('deny and ask rules holding possible secrets stay in the baseline', async (t) => {
  const permissions = { allow: [PASSWORD_RULE], deny: [BEARER_RULE], ask: [URL_RULE] };
  const { project, stateDir } = await baselined(t, permissions);
  await removeSecretRulesFromBaseline(project, stateDir);
  assert.deepEqual((await readBaseline(project, stateDir)).permissions, { allow: [], deny: [BEARER_RULE], ask: [URL_RULE] });
});

test('a baseline with no allow rule holding a possible secret is left exactly as it was', async (t) => {
  const { project, stateDir, file } = await baselined(t, { allow: ['Bash(npm test)'], deny: [BEARER_RULE] });
  // Spacing a rewrite would change.
  const contents = (await readFile(file, 'utf8')).replace('\n  ', '\n\t');
  await writeFile(file, contents);
  assert.deepEqual(await removeSecretRulesFromBaseline(project, stateDir), { result: 'unchanged' });
  assert.equal(await readFile(file, 'utf8'), contents);
});

test('with no baseline, none is made', async (t) => {
  const project = await realpath(await tempDir(t));
  const stateDir = await tempDir(t);
  assert.deepEqual(await removeSecretRulesFromBaseline(project, stateDir), { result: 'none' });
  assert.deepEqual(await readdir(stateDir), []);
});

const FAILING_BASELINES = [
  ['edited, so its hash no longer matches', (text: string) => text.replace('Bash(npm test)', 'Bash(*)')],
  ['saved for another project', (text: string) => text.replace('"projectDir": "', '"projectDir": "/elsewhere')],
  ['not valid JSON', (text: string) => text.slice(0, -3)],
] as const;

for (const [what, damage] of FAILING_BASELINES) {
  test(`a baseline ${what} is left as it was, with the reason, which doesn't quote it`, async (t) => {
    const { project, stateDir, file } = await baselined(t, { allow: ['Bash(npm test)', PASSWORD_RULE] });
    const contents = damage(await readFile(file, 'utf8'));
    await writeFile(file, contents);
    const removal = await removeSecretRulesFromBaseline(project, stateDir);
    assert.equal(removal.result, 'unchecked');
    assert.ok('reason' in removal && removal.reason.includes(file), JSON.stringify(removal));
    assert.ok(!removal.reason.includes('not-a-real'), removal.reason);
    assert.equal(await readFile(file, 'utf8'), contents);
  });
}

test('a project folder that does not exist is an error, not a missing baseline', async (t) => {
  const stateDir = await tempDir(t);
  await assert.rejects(removeSecretRulesFromBaseline(path.join(stateDir, 'gone'), stateDir), { code: 'ENOENT' });
});

/** What history finds wrong with a log holding just `event`: nothing, if the entry fits its type. */
async function problemsRecording(t: TestContext, event: HistoryEvent): Promise<string[]> {
  const stateDir = await tempDir(t);
  await appendEvent(stateDir, '/projects/demo', event);
  return historyProblems(await checkHistory(stateDir, '/projects/demo'));
}

test("the removal's entry counts each rule that left the file and the baseline, copies too, and holds what each kept, never the rules", async (t) => {
  const { project, stateDir } = await baselined(t, { allow: [PASSWORD_RULE, 'Read(./src/**)', PASSWORD_RULE] });
  await mkdir(path.join(project, '.claude'));
  const allow = ['Bash(npm test)', PASSWORD_RULE, BEARER_RULE, PASSWORD_RULE];
  await writeFile(settingsPath(project), JSON.stringify({ permissions: { allow } }));
  const event = secretsRemoved(await removeSecretRules(project), await removeSecretRulesFromBaseline(project, stateDir));
  assert.deepEqual(event, {
    type: 'secrets-removed',
    data: {
      removed: 3,
      permissions: { allow: ['Bash(npm test)'] },
      baseline: { result: 'updated', removed: 2, permissions: { allow: ['Read(./src/**)'] } },
    },
  });
  assert.deepEqual(await problemsRecording(t, event), []);
});

test('a settings file with no permissions is recorded as null, with no rules removed', async (t) => {
  const settings = await removeSecretRules(await tempDir(t));
  assert.deepEqual(secretsRemoved(settings, { result: 'none' }).data, { removed: 0, permissions: null, baseline: { result: 'none' } });
});

const BASELINES_LEFT: BaselineRemoval[] = [
  { result: 'none' },
  // A reason can quote the baseline file, so it must not be recorded.
  { result: 'unchecked', reason: `/state/baselines/x.json is not valid JSON near "${PASSWORD_RULE}"` },
  { result: 'unchanged' },
];

for (const baseline of BASELINES_LEFT) {
  test(`a baseline left alone (${baseline.result}) is recorded by its result alone`, async (t) => {
    const settings = await removeSecretRules(await project(t, JSON.stringify({ permissions: { allow: [PASSWORD_RULE] } })));
    const event = secretsRemoved(settings, baseline);
    assert.deepEqual(event.data.baseline, { result: baseline.result });
    assert.ok(!JSON.stringify(event).includes('not-a-real'), JSON.stringify(event));
    assert.deepEqual(await problemsRecording(t, event), []);
  });
}

/** An entry as the log holds it. The count reads only its details, so the hashes are placeholders. */
function logged(seq: number, type: HistoryEntry['type'], data: Record<string, unknown>): HistoryEntry {
  const hash = 'a'.repeat(64);
  return { v: 1, seq, at: '2026-12-15T10:00:00.000Z', type, data, prev: seq === 0 ? null : hash, hash };
}

test('each log entry holding a removed rule counts once, however many copies it holds', () => {
  const entries = [
    logged(0, 'history-started', { projectDir: '/projects/demo' }),
    logged(1, 'baseline-saved', { via: 'init', permissions: { allow: [PASSWORD_RULE] } }),
    logged(2, 'settings-checked', { result: 'drift', permissions: { allow: [PASSWORD_RULE, BEARER_RULE, PASSWORD_RULE] } }),
    logged(3, 'watch-stopped', { by: 'q' }),
    // A secret that wasn't removed doesn't count.
    logged(4, 'settings-checked', { result: 'ok', permissions: { allow: ['Bash(npm test)'], deny: [URL_RULE] } }),
    logged(5, 'settings-checked', { result: 'drift', permissions: null }),
  ];
  assert.equal(entriesHolding(entries, [PASSWORD_RULE, BEARER_RULE]), 2);
});

test('only a whole rule counts as a copy, not longer text holding it', () => {
  const permissions = { allow: [`${PASSWORD_RULE} `, `Bash(sudo ${PASSWORD_RULE})`] };
  assert.equal(entriesHolding([logged(0, 'baseline-saved', { via: 'init', permissions })], [PASSWORD_RULE]), 0);
});

test('a copy counts wherever it is in an entry, such as in what a revert replaced', () => {
  const entries = [
    logged(0, 'settings-restored', { via: 'revert', permissions: {}, replaced: { allow: [PASSWORD_RULE] }, corrupted: false }),
    logged(1, 'watch-started', { permissions: {}, added: { later: [[BEARER_RULE]] } }),
  ];
  assert.equal(entriesHolding(entries, [PASSWORD_RULE, BEARER_RULE]), 2);
});

test('with no rules removed, or an empty log, no entry holds a copy', () => {
  assert.equal(entriesHolding([logged(0, 'baseline-saved', { via: 'init', permissions: { allow: [PASSWORD_RULE] } })], []), 0);
  assert.equal(entriesHolding([], [PASSWORD_RULE]), 0);
});
