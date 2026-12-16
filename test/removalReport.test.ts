import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatRemoval, type RemovalDone } from '../src/removalReport.js';
import type { BaselineRemoval, SettingsRemoval } from '../src/secretRemoval.js';

// A fake secret.
const PASSWORD_RULE = 'Bash(login password=not-a-real-pass-1)';

const LOCAL = '/projects/demo/.claude/settings.local.json';
const LOG = '/home/dev/.policywatch/history/0123abcd.jsonl';

/** What removing the allow rules at `removed` took out of the settings file. */
function fromSettings(removed: number[]): SettingsRemoval {
  return { settingsFile: LOCAL, removed, rules: removed.length > 0 ? [PASSWORD_RULE] : [], permissions: { allow: [] } };
}

/** What removing the allow rules at `removed` took out of the baseline. */
function fromBaseline(removed: number[]): BaselineRemoval {
  const baseline = { version: 1 as const, projectDir: '/projects/demo', hash: 'a'.repeat(64), permissions: {} };
  return { result: 'updated', removed, rules: [PASSWORD_RULE], baseline };
}

/** The report's lines for `done`: by default, nothing removed, no baseline and no copies in the log. */
function report(done: Partial<RemovalDone>): string[] {
  return formatRemoval({ settings: fromSettings([]), baseline: { result: 'none' }, log: LOG, copies: 0, ...done }).split('\n');
}

const NOTHING = `Nothing removed from ${LOCAL}: no allow rule there looks like it holds a secret.`;
const WATCH = "If 'policywatch watch' is running, press [l] there to load the new baseline.";
const ROTATE = 'Rotate the secrets in the removed rules, so that any copy left anywhere is useless.';

function copiesIn(entries: string): string {
  return (
    `The history log still holds copies of the removed rules in ${entries}. ` +
    `It is only on this machine: deleting ${LOG} removes them, along with this project's history.`
  );
}

test('rules removed from the settings file and the baseline are counted, then the copies in the log, then rotation', () => {
  assert.deepEqual(report({ settings: fromSettings([1, 3]), baseline: fromBaseline([0, 2, 4]), copies: 3 }), [
    `✔ Removed 2 allow rules from ${LOCAL}.`,
    '✔ Removed 3 allow rules from the baseline.',
    WATCH,
    copiesIn('3 entries'),
    ROTATE,
  ]);
});

test('one rule and one log entry are counted in the singular', () => {
  assert.deepEqual(report({ settings: fromSettings([0]), baseline: fromBaseline([0]), copies: 1 }), [
    `✔ Removed 1 allow rule from ${LOCAL}.`,
    '✔ Removed 1 allow rule from the baseline.',
    WATCH,
    copiesIn('1 entry'),
    ROTATE,
  ]);
});

test('with no copies in the log, and a baseline without the rules, neither is mentioned', () => {
  assert.deepEqual(report({ settings: fromSettings([0]), baseline: { result: 'unchanged' } }), [
    `✔ Removed 1 allow rule from ${LOCAL}.`,
    ROTATE,
  ]);
});

test('with nothing to remove from the settings file, it says so, and still counts what left the baseline', () => {
  assert.deepEqual(report({ baseline: fromBaseline([0]), copies: 2 }), [NOTHING, '✔ Removed 1 allow rule from the baseline.', WATCH, copiesIn('2 entries'), ROTATE]);
});

for (const baseline of [{ result: 'none' }, { result: 'unchanged' }] as const) {
  test(`with nothing removed anywhere (baseline ${baseline.result}), it says so alone, with no reminder to rotate`, () => {
    assert.deepEqual(report({ baseline }), [NOTHING]);
  });
}

test('a baseline that could not be checked is left alone, with its reason line by line, and accept is offered', () => {
  const reason = '/state/baselines/x.json no longer matches its hash\nedited by hand? \u{1b}[2K';
  assert.deepEqual(report({ settings: fromSettings([0]), baseline: { result: 'unchecked', reason } }), [
    `✔ Removed 1 allow rule from ${LOCAL}.`,
    '⚠ Could not check the baseline, so it was left as it was: /state/baselines/x.json no longer matches its hash',
    'edited by hand? \\u001b[2K',
    "Run 'policywatch accept' to replace it with the settings as they are now.",
    ROTATE,
  ]);
});

test('with nothing removed, a baseline that could not be checked is still reported, with no reminder to rotate', () => {
  assert.deepEqual(report({ baseline: { result: 'unchecked', reason: 'not valid JSON' } }), [
    NOTHING,
    '⚠ Could not check the baseline, so it was left as it was: not valid JSON',
    "Run 'policywatch accept' to replace it with the settings as they are now.",
  ]);
});

test('paths a terminal could act on are escaped', () => {
  const settingsFile = '/projects/\u{1b}[2Kdemo/.claude/settings.local.json';
  const escaped = '/projects/\\u001b[2Kdemo/.claude/settings.local.json';
  const log = '/home/\u{1b}[2Kdev/x.jsonl';
  assert.equal(report({ settings: { ...fromSettings([]), settingsFile } })[0], `Nothing removed from ${escaped}: no allow rule there looks like it holds a secret.`);
  const lines = report({ settings: { ...fromSettings([0]), settingsFile }, log, copies: 1 });
  assert.equal(lines[0], `✔ Removed 1 allow rule from ${escaped}.`);
  assert.ok(lines[1]?.includes('deleting /home/\\u001b[2Kdev/x.jsonl removes'), lines[1]);
});
