import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findingsLeft, formatRemoval, removalHint, removalLeftWork, type RemovalDone } from '../src/removalReport.js';
import type { DockerAnswer, FileScan, GitAnswer, NpmAnswer } from '../src/scan.js';
import type { BaselineRemoval, SettingsRemoval } from '../src/secretRemoval.js';
import type { SecretFinding } from '../src/settingsSecrets.js';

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

/** The report's lines for `done`: by default, nothing removed, no baseline, no copies in the log and nothing left. */
function report(done: Partial<RemovalDone>): string[] {
  return formatRemoval({ settings: fromSettings([]), baseline: { result: 'none' }, log: LOG, copies: 0, left: 0, ...done }).split('\n');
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

const WHY_LEFT = `policywatch removes only allow rules from ${LOCAL}: removing a deny or ask rule would loosen your rules, and your setup may need an env entry.`;

test('possible secrets the removal leaves alone are counted last, with why, and the user is asked to remove and rotate them', () => {
  assert.deepEqual(report({ settings: fromSettings([0]), left: 2 }), [
    `✔ Removed 1 allow rule from ${LOCAL}.`,
    ROTATE,
    'Left for you: 2 possible secrets listed above. Remove them by hand, then rotate them.',
    WHY_LEFT,
  ]);
});

test('one possible secret left is counted in the singular, even when nothing was removed', () => {
  assert.deepEqual(report({ left: 1 }), [NOTHING, 'Left for you: 1 possible secret listed above. Remove it by hand, then rotate it.', WHY_LEFT]);
});

test('the settings file named in why some are left is escaped', () => {
  const settings = { ...fromSettings([]), settingsFile: '/projects/\u{1b}[2Kdemo/.claude/settings.local.json' };
  assert.ok(report({ settings, left: 1 })[2]?.startsWith('policywatch removes only allow rules from /projects/\\u001b[2Kdemo/'));
});

const SHARED = '/projects/demo/.claude/settings.json';
const ALLOW: SecretFinding = { field: 'allow', index: 0, kinds: ['credential assignment'] };
const DENY: SecretFinding = { field: 'deny', index: 1, kinds: ['auth header'] };
const ASK: SecretFinding = { field: 'ask', index: 0, kinds: ['URL with password'] };
const ENV: SecretFinding = { field: 'env', name: 'DB_PASSWORD', kinds: ['credential assignment'] };

/** What git, Docker and npm say: by default, nothing worth a line. */
interface Answers {
  git?: GitAnswer;
  docker?: DockerAnswer;
  npm?: NpmAnswer;
}

function scanned(file: string, shared: boolean, findings: SecretFinding[], answers: Answers): FileScan {
  return { file, shared, result: 'checked', findings, git: 'no repository', docker: { result: 'no docker' }, npm: { result: 'no package' }, ...answers };
}

const local = (findings: SecretFinding[], answers: Answers = {}) => scanned(LOCAL, false, findings, answers);
const shared = (findings: SecretFinding[], answers: Answers = {}) => scanned(SHARED, true, findings, answers);

const LOCAL_UNCHECKED: FileScan = {
  file: LOCAL,
  shared: false,
  result: 'unchecked',
  reason: 'not valid JSON',
  git: 'no repository',
  docker: { result: 'no docker' },
  npm: { result: 'no package' },
};
const SHARED_MISSING: FileScan = { file: SHARED, shared: true, result: 'missing' };

test('what the removal leaves is every possible secret but the allow rules in the local file', () => {
  assert.equal(findingsLeft([local([ALLOW, DENY, ALLOW, ASK, ENV]), shared([ALLOW, ENV])]), 5);
  assert.equal(findingsLeft([local([ALLOW, ALLOW]), shared([])]), 0);
});

test('a missing file, or one that could not be checked, leaves no possible secret to count', () => {
  assert.equal(findingsLeft([LOCAL_UNCHECKED, SHARED_MISSING]), 0);
});

const LEFT_WORK: [what: string, scans: FileScan[], baseline: BaselineRemoval, left: boolean][] = [
  ['only allow rules in the local file, all removed', [local([ALLOW, ALLOW]), shared([])], fromBaseline([0]), false],
  ['no possible secrets', [local([]), SHARED_MISSING], { result: 'none' }, false],
  ['advice from git, Docker and npm alone', [local([ALLOW], { git: 'tracked', docker: { result: 'sent', ignoreFiles: ['.dockerignore'] }, npm: { result: 'packed' } })], { result: 'unchanged' }, false],
  ['a deny rule in the local file', [local([ALLOW, DENY])], { result: 'none' }, true],
  ['an env entry in the local file', [local([ENV])], { result: 'none' }, true],
  ['an allow rule in the shared file', [local([]), shared([ALLOW])], { result: 'none' }, true],
  ['a file that could not be checked', [LOCAL_UNCHECKED], { result: 'none' }, true],
  ['a question git could not answer', [local([ALLOW], { git: { error: 'git failed' } })], { result: 'none' }, true],
  ['a question about Docker that could not be answered', [local([ALLOW], { docker: { error: 'bad pattern' } })], { result: 'none' }, true],
  ['a question about npm that could not be answered', [local([ALLOW], { npm: { error: 'bad rule' } })], { result: 'none' }, true],
  ['a baseline that could not be checked', [local([ALLOW])], { result: 'unchecked', reason: 'not valid JSON' }, true],
];

for (const [what, scans, baseline, left] of LEFT_WORK) {
  test(`the removal ${left ? 'fails' : 'passes'} with ${what}`, () => {
    assert.equal(removalLeftWork(scans, baseline), left);
  });
}

test('plain scan offers the removal when the local file has allow rules holding possible secrets', () => {
  assert.equal(removalHint([local([DENY, ALLOW]), shared([])]), `To remove the allow rules listed under ${LOCAL}: policywatch scan --remove`);
});

test('plain scan offers no removal when there is nothing it would take out', () => {
  assert.equal(removalHint([local([DENY, ASK, ENV]), shared([ALLOW])]), undefined);
  assert.equal(removalHint([LOCAL_UNCHECKED, SHARED_MISSING]), undefined);
});

test('the local file named in the offer is escaped', () => {
  const scan = { ...local([ALLOW]), file: '/projects/\u{1b}[2Kdemo/.claude/settings.local.json' };
  assert.equal(removalHint([scan]), 'To remove the allow rules listed under /projects/\\u001b[2Kdemo/.claude/settings.local.json: policywatch scan --remove');
});
