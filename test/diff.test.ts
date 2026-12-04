import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findChanges, findDrift, findUnprotectedRules, formatDriftReport } from '../src/diff.js';
import type { Permissions } from '../src/types.js';

const baseline: Permissions = {
  allow: ['Bash(npm test)'],
  deny: ['Bash(rm -rf *)', 'Read(./secrets/**)'],
  ask: ['Read(./.env)'],
  defaultMode: 'default',
  additionalDirectories: ['../shared'],
};

test('no drift when nothing changed, even if rules are reordered', () => {
  const reordered: Permissions = { ...baseline, deny: ['Read(./secrets/**)', 'Bash(rm -rf *)'] };
  assert.deepEqual(findDrift(baseline, reordered), []);
});

test('reports a rule removed from ask, in the alert format', () => {
  const findings = findDrift(baseline, { ...baseline, ask: [] });
  assert.deepEqual(findings, [{ kind: 'removed', field: 'ask', value: 'Read(./.env)' }]);
  assert.equal(formatDriftReport(findings), `- Removed from 'ask': "Read(./.env)"`);
});

test('reports a rule removed from deny', () => {
  const findings = findDrift(baseline, { ...baseline, deny: ['Bash(rm -rf *)'] });
  assert.equal(formatDriftReport(findings), `- Removed from 'deny': "Read(./secrets/**)"`);
});

test('reports a rule added to allow', () => {
  const findings = findDrift(baseline, { ...baseline, allow: ['Bash(npm test)', 'Bash(*)'] });
  assert.deepEqual(findings, [{ kind: 'added', field: 'allow', value: 'Bash(*)' }]);
  assert.equal(formatDriftReport(findings), `- Added to 'allow': "Bash(*)"`);
});

test('tightening is not drift', () => {
  const tighter: Permissions = {
    ...baseline,
    allow: [],
    deny: [...(baseline.deny ?? []), 'WebFetch'],
    ask: [...(baseline.ask ?? []), 'Bash(git push:*)'],
  };
  assert.deepEqual(findDrift(baseline, tighter), []);
});

test('findUnprotectedRules lists deny and ask rules the baseline lacks, each once', () => {
  const tighter: Permissions = {
    ...baseline,
    deny: [...(baseline.deny ?? []), 'WebFetch', 'WebFetch'],
    ask: ['Bash(git push:*)', ...(baseline.ask ?? [])],
  };
  const rules = findUnprotectedRules(baseline, tighter);
  assert.deepEqual(rules, [
    { kind: 'added', field: 'deny', value: 'WebFetch' },
    { kind: 'added', field: 'ask', value: 'Bash(git push:*)' },
  ]);
  assert.equal(
    formatDriftReport(rules),
    [`- Added to 'deny': "WebFetch"`, `- Added to 'ask': "Bash(git push:*)"`].join('\n'),
  );
});

test('findUnprotectedRules ignores removed rules and other changes', () => {
  const loosened: Permissions = {
    deny: ['Read(./secrets/**)'],
    allow: ['Bash(*)'],
    defaultMode: 'bypassPermissions',
  };
  assert.deepEqual(findUnprotectedRules(baseline, loosened), []);
});

test('findChanges lists the drift, then the rules the baseline lacks', () => {
  const changes = findChanges(baseline, { ...baseline, ask: ['WebFetch'] });
  assert.equal(
    formatDriftReport(changes),
    [`- Removed from 'ask': "Read(./.env)"`, `- Added to 'ask': "WebFetch"`].join('\n'),
  );
});

test('reports directories added to and removed from additionalDirectories', () => {
  const findings = findDrift(baseline, { ...baseline, additionalDirectories: ['/'] });
  assert.equal(
    formatDriftReport(findings),
    [
      `- Added to 'additionalDirectories': "/"`,
      `- Removed from 'additionalDirectories': "../shared"`,
    ].join('\n'),
  );
});

test('reports a defaultMode change, including to unset', () => {
  const bypass = findDrift(baseline, { ...baseline, defaultMode: 'bypassPermissions' });
  assert.equal(formatDriftReport(bypass), `- Changed 'defaultMode': "default" → "bypassPermissions"`);

  const unset = findDrift(baseline, { ...baseline, defaultMode: undefined });
  assert.equal(formatDriftReport(unset), `- Changed 'defaultMode': "default" → (unset)`);
});

test('reports disableBypassPermissionsMode being removed', () => {
  const locked: Permissions = { ...baseline, disableBypassPermissionsMode: 'disable' };
  const findings = findDrift(locked, { ...locked, disableBypassPermissionsMode: undefined });
  assert.equal(
    formatDriftReport(findings),
    `- Changed 'disableBypassPermissionsMode': "disable" → (unset)`,
  );
});

test('an emptied permissions block reports every deny and ask rule', () => {
  assert.deepEqual(findDrift(baseline, {}), [
    { kind: 'removed', field: 'deny', value: 'Bash(rm -rf *)' },
    { kind: 'removed', field: 'deny', value: 'Read(./secrets/**)' },
    { kind: 'removed', field: 'ask', value: 'Read(./.env)' },
    { kind: 'removed', field: 'additionalDirectories', value: '../shared' },
    { kind: 'changed', field: 'defaultMode', from: 'default', to: undefined },
  ]);
});

test('a rule listed twice in the baseline is reported once', () => {
  const findings = findDrift({ deny: ['Bash(curl:*)', 'Bash(curl:*)'] }, {});
  assert.deepEqual(findings, [{ kind: 'removed', field: 'deny', value: 'Bash(curl:*)' }]);
});

test('escapes characters that could rewrite or hide the alert in a terminal', () => {
  const crafted = 'Read(./.env)\u{1b}[2K\u{202e}\u{9b}\u{2028}';
  const report = formatDriftReport(findDrift({ ask: [crafted] }, {}));
  assert.equal(report, `- Removed from 'ask': "Read(./.env)\\u001b[2K\\u202e\\u009b\\u2028"`);
  assert.doesNotMatch(report, /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{2028}-\u{202e}]/u);
});
