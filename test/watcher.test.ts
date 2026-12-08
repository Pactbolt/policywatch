import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { hashPermissions, type Baseline } from '../src/baseline.js';
import type { Permissions } from '../src/types.js';
import {
  checkSettings,
  formatAlert,
  formatLoadPrompt,
  formatUnprotectedNotice,
  settingsChecked,
  type CheckResult,
} from '../src/watcher.js';

const permissions: Permissions = { deny: ['Read(./secrets/**)'], ask: ['Read(./.env)'] };
const baseline: Baseline = {
  version: 1,
  projectDir: '/project',
  hash: hashPermissions(permissions),
  permissions,
};

const ACTION =
  "Action required: Run 'policywatch revert' to restore safety, " +
  "or 'policywatch accept' to acknowledge the new state.";

/** Path of a settings file in a fresh directory, holding `contents` if given. */
async function settingsFile(t: TestContext, contents?: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'policywatch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.local.json');
  if (contents !== undefined) {
    await writeFile(file, contents);
  }
  return file;
}

test('settings that match the baseline are ok, whatever else the file holds', async (t) => {
  const file = await settingsFile(t, JSON.stringify({ permissions, model: 'x' }));
  assert.deepEqual(await checkSettings(baseline, file), { kind: 'ok', permissions, unprotected: [] });
});

test('a rule the baseline lacks is ok, but listed as unprotected in a notice', async (t) => {
  const stricter: Permissions = { ...permissions, deny: ['Read(./secrets/**)', 'WebFetch'] };
  const result = await checkSettings(baseline, await settingsFile(t, JSON.stringify({ permissions: stricter })));
  assert.deepEqual(result, {
    kind: 'ok',
    permissions: stricter,
    unprotected: [{ kind: 'added', field: 'deny', value: 'WebFetch' }],
  });
  assert.ok(result.kind === 'ok');
  assert.equal(
    stripVTControlCharacters(formatUnprotectedNotice(result.unprotected)),
    [
      "⚠ These rules aren't in the baseline, so removing them won't raise an alert:",
      `- Added to 'deny': "WebFetch"`,
      'Press [a] to add them to the baseline, or [q] to quit.',
    ].join('\n'),
  );
});

test('the load prompt lists what loading a baseline would change, or says nothing would', () => {
  const prompt = formatLoadPrompt([{ kind: 'removed', field: 'deny', value: 'Read(./.env)' }]);
  assert.equal(
    stripVTControlCharacters(prompt),
    [
      'Loading the baseline file from disk would make these changes:',
      `- Removed from 'deny': "Read(./.env)"`,
      'Only load it if you made these changes yourself.',
      'Press [y] to load it, or any other key to keep the current baseline.',
    ].join('\n'),
  );
  assert.equal(
    stripVTControlCharacters(formatLoadPrompt([])),
    [
      'Loading the baseline file from disk changes none of the rules policywatch checks.',
      'Press [y] to load it, or any other key to keep the current baseline.',
    ].join('\n'),
  );
});

test('a removed rule is drift, and the alert lists it', async (t) => {
  const file = await settingsFile(t, JSON.stringify({ permissions: { ...permissions, ask: [] } }));
  const result = await checkSettings(baseline, file);
  assert.deepEqual(result, {
    kind: 'drift',
    permissions: { ...permissions, ask: [] },
    findings: [{ kind: 'removed', field: 'ask', value: 'Read(./.env)' }],
    settingsDeleted: false,
  });
  assert.ok(result.kind !== 'ok');
  assert.equal(
    stripVTControlCharacters(formatAlert(result)),
    [
      ' 🚨 [policywatch] SECURITY ALERT: Policy Drift Detected ',
      '',
      'Permission rules changed since your baseline was saved:',
      `- Removed from 'ask': "Read(./.env)"`,
      '',
      ACTION,
    ].join('\n'),
  );
});

test('a deleted settings file is drift that removes every deny and ask rule', async (t) => {
  const result = await checkSettings(baseline, await settingsFile(t));
  assert.deepEqual(result, {
    kind: 'drift',
    permissions: undefined,
    findings: [
      { kind: 'removed', field: 'deny', value: 'Read(./secrets/**)' },
      { kind: 'removed', field: 'ask', value: 'Read(./.env)' },
    ],
    settingsDeleted: true,
  });
  assert.ok(result.kind !== 'ok');
  assert.match(
    stripVTControlCharacters(formatAlert(result)),
    /settings\.local\.json was deleted, removing these rules:\n- Removed from 'deny'/,
  );
});

test('an unreadable settings file is reported with its reason, escaped for the terminal, never quoting the file', async (t) => {
  const folder = path.join(path.dirname(await settingsFile(t)), 'project-\u{1b}[2J');
  await mkdir(folder);
  const file = path.join(folder, 'settings.local.json');
  await writeFile(file, '{"permissions": not-a-real-token}');
  const result = await checkSettings(baseline, file);
  assert.equal(result.kind, 'invalid-settings');

  const alert = formatAlert(result);
  assert.ok(!alert.includes('\u{1b}[2J'), 'the crafted clear-screen sequence reached the alert');
  assert.match(alert, /can't be read, so Claude Code may not be applying its rules:/);
  assert.match(alert, /project-\\u001b\[2J\/settings\.local\.json is not valid JSON/);
  assert.ok(!alert.includes('not-a-real'), "the file's text reached the alert");
});

test('a settings file without a permissions block has none to report, unlike one with an empty block', async (t) => {
  const missing = await checkSettings(baseline, await settingsFile(t, JSON.stringify({ model: 'x' })));
  assert.ok(missing.kind !== 'invalid-settings');
  assert.equal(missing.permissions, undefined);
  const empty = await checkSettings(baseline, await settingsFile(t, JSON.stringify({ permissions: {} })));
  assert.ok(empty.kind !== 'invalid-settings');
  assert.deepEqual(empty.permissions, {});
});

const REMOVED_ASK = [{ kind: 'removed', field: 'ask', value: 'Read(./.env)' }] as const;

/** Check results, and the data of the history entry each one becomes. */
const RECORDED_CHECKS: [string, CheckResult, Record<string, unknown>][] = [
  [
    'an ok result with its permissions, but not the rules it lists as unprotected',
    { kind: 'ok', permissions, unprotected: [{ kind: 'added', field: 'deny', value: 'WebFetch' }] },
    { result: 'ok', permissions },
  ],
  [
    'drift with its permissions, but not the findings',
    { kind: 'drift', permissions: { deny: permissions.deny }, findings: [...REMOVED_ASK], settingsDeleted: false },
    { result: 'drift', permissions: { deny: permissions.deny } },
  ],
  [
    'null permissions when there was no block or no file to read',
    { kind: 'drift', permissions: undefined, findings: [...REMOVED_ASK], settingsDeleted: true },
    { result: 'drift', permissions: null },
  ],
  [
    'an unreadable file with null permissions, and none of the error, which can quote the file',
    { kind: 'invalid-settings', reason: 'Unexpected token "not-a-real-token" is not valid JSON' },
    { result: 'invalid-settings', permissions: null },
  ],
];

for (const [name, result, data] of RECORDED_CHECKS) {
  test(`a settings check is recorded as ${name}`, () => {
    assert.deepEqual(settingsChecked(result), { type: 'settings-checked', data });
  });
}
