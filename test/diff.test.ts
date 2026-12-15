import { test } from 'node:test';
import assert from 'node:assert/strict';
import { comparePermissions, findChanges, findDrift, findUnprotectedRules, formatDriftReport } from '../src/diff.js';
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

test('comparePermissions finds nothing when only the order of rules or keys differs', () => {
  const before: Permissions = { ...baseline, futureKey: { a: 1, b: [1, 2] } };
  const after: Permissions = { futureKey: { b: [1, 2], a: 1 }, ...baseline, deny: ['Read(./secrets/**)', 'Bash(rm -rf *)'] };
  assert.deepEqual(comparePermissions(before, after), []);
});

test('comparePermissions lists rules removed from and added to every list, loosening or not, in a fixed order', () => {
  const after: Permissions = {
    allow: ['Bash(*)'],
    deny: ['Bash(rm -rf *)', 'WebFetch'],
    ask: ['Bash(git push:*)'],
    defaultMode: 'default',
    additionalDirectories: ['/'],
  };
  const changes = comparePermissions(baseline, after);
  assert.deepEqual(changes, [
    { kind: 'removed', field: 'deny', value: 'Read(./secrets/**)' },
    { kind: 'added', field: 'deny', value: 'WebFetch' },
    { kind: 'removed', field: 'ask', value: 'Read(./.env)' },
    { kind: 'added', field: 'ask', value: 'Bash(git push:*)' },
    { kind: 'removed', field: 'allow', value: 'Bash(npm test)' },
    { kind: 'added', field: 'allow', value: 'Bash(*)' },
    { kind: 'removed', field: 'additionalDirectories', value: '../shared' },
    { kind: 'added', field: 'additionalDirectories', value: '/' },
  ]);
  assert.match(formatDriftReport(changes), /^- Removed from 'allow': "Bash\(npm test\)"$/m);
});

test('comparePermissions lists a mode that is set, changed or unset', () => {
  const changes = comparePermissions(
    { defaultMode: 'default', disableBypassPermissionsMode: 'disable' },
    { defaultMode: 'acceptEdits' },
  );
  assert.deepEqual(changes, [
    { kind: 'changed', field: 'defaultMode', from: 'default', to: 'acceptEdits' },
    { kind: 'changed', field: 'disableBypassPermissionsMode', from: 'disable', to: undefined },
  ]);
  assert.equal(
    formatDriftReport(comparePermissions({}, { disableBypassPermissionsMode: 'disable' })),
    `- Changed 'disableBypassPermissionsMode': (unset) → "disable"`,
  );
});

test('comparePermissions from no permissions lists every rule as added', () => {
  assert.deepEqual(comparePermissions({}, baseline), [
    { kind: 'added', field: 'deny', value: 'Bash(rm -rf *)' },
    { kind: 'added', field: 'deny', value: 'Read(./secrets/**)' },
    { kind: 'added', field: 'ask', value: 'Read(./.env)' },
    { kind: 'added', field: 'allow', value: 'Bash(npm test)' },
    { kind: 'added', field: 'additionalDirectories', value: '../shared' },
    { kind: 'changed', field: 'defaultMode', from: undefined, to: 'default' },
  ]);
});

test('comparePermissions counts a rule listed twice once', () => {
  assert.deepEqual(comparePermissions({ deny: ['WebFetch', 'WebFetch'] }, { allow: ['Bash(*)', 'Bash(*)'] }), [
    { kind: 'removed', field: 'deny', value: 'WebFetch' },
    { kind: 'added', field: 'allow', value: 'Bash(*)' },
  ]);
});

test('comparePermissions lists keys it does not check yet after the modes, by name, with their values', () => {
  const changes = comparePermissions(
    { zebra: { level: 1 }, defaultMode: 'default' },
    { zebra: { level: 2 }, apple: true, defaultMode: 'plan', disableBypassPermissionsMode: 'disable' },
  );
  assert.deepEqual(changes, [
    { kind: 'changed', field: 'defaultMode', from: 'default', to: 'plan' },
    { kind: 'changed', field: 'disableBypassPermissionsMode', from: undefined, to: 'disable' },
    { kind: 'changed', field: 'apple', from: undefined, to: true },
    { kind: 'changed', field: 'zebra', from: { level: 1 }, to: { level: 2 } },
  ]);
  assert.equal(
    formatDriftReport(changes),
    [
      `- Changed 'defaultMode': "default" → "plan"`,
      `- Changed 'disableBypassPermissionsMode': (unset) → "disable"`,
      `- Changed 'apple': (unset) → true`,
      `- Changed 'zebra': {"level":1} → {"level":2}`,
    ].join('\n'),
  );
});

test('comparePermissions output escapes a key name and value that a terminal could act on', () => {
  const report = formatDriftReport(comparePermissions({}, { 'key\u{1b}[2K': 'value\u{202e}' }));
  assert.equal(report, `- Changed 'key\\u001b[2K': (unset) → "value\\u202e"`);
  assert.doesNotMatch(report, /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{2028}-\u{202e}]/u);
});

// Every secret here is fake. A token with a known prefix is joined at run time,
// so no secret scanner mistakes this file for a leak.
const GITHUB_TOKEN = ['gh', 'p_', 'notarealtoken00000000'].join('');
const PASSWORD_RULE = 'Bash(login password=not-a-real-pass-1)';

test('a rule added to allow that looks like it holds a secret is shown by kind, never its text', () => {
  const report = formatDriftReport(findDrift(baseline, { ...baseline, allow: ['Bash(npm test)', PASSWORD_RULE] }));
  assert.equal(report, `- Added to 'allow': a rule that looks like it holds a secret (credential assignment)`);
});

test('removed deny and ask rules that look like they hold a secret are hidden too, with each kind', () => {
  const twoKinds = "Bash(curl -H 'Authorization: Bearer notarealtoken0000000000' https://dev:not-a-real-pass@example.test)";
  const report = formatDriftReport(comparePermissions({ deny: [PASSWORD_RULE], ask: [twoKinds] }, {}));
  assert.equal(
    report,
    [
      `- Removed from 'deny': a rule that looks like it holds a secret (credential assignment)`,
      `- Removed from 'ask': a rule that looks like it holds a secret (auth header, URL with password)`,
    ].join('\n'),
  );
});

test('a directory that looks like it holds a secret is shown by kind, as a directory', () => {
  const report = formatDriftReport(comparePermissions({}, { additionalDirectories: [`../${GITHUB_TOKEN}`, '../docs'] }));
  assert.equal(
    report,
    [
      `- Added to 'additionalDirectories': a directory that looks like it holds a secret (known token prefix)`,
      `- Added to 'additionalDirectories': "../docs"`,
    ].join('\n'),
  );
});

test('a changed value that looks like it holds a secret is hidden, and only that side', () => {
  const report = formatDriftReport(
    comparePermissions({ helper: { token: GITHUB_TOKEN } }, { helper: 'none', other: `k=${GITHUB_TOKEN}` }),
  );
  assert.equal(
    report,
    [
      `- Changed 'helper': a value that looks like it holds a secret (known token prefix, credential assignment) → "none"`,
      `- Changed 'other': (unset) → a value that looks like it holds a secret (known token prefix)`,
    ].join('\n'),
  );
});

test('escapes characters that could rewrite or hide the alert in a terminal', () => {
  const crafted = 'Read(./.env)\u{1b}[2K\u{202e}\u{9b}\u{2028}';
  const report = formatDriftReport(findDrift({ ask: [crafted] }, {}));
  assert.equal(report, `- Removed from 'ask': "Read(./.env)\\u001b[2K\\u202e\\u009b\\u2028"`);
  assert.doesNotMatch(report, /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{2028}-\u{202e}]/u);
});
