import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatScan } from '../src/scanReport.js';

// Every secret here is fake. Tokens with a known prefix are joined at run time,
// so no secret scanner mistakes this file for a leak.
const GITHUB_TOKEN = ['gh', 'p_', 'notarealtoken00000000'].join('');

const LOCAL = '/projects/demo/.claude/settings.local.json';
const SHARED = '/projects/demo/.claude/settings.json';

// A file in no repository, so git has nothing to add to the report.
const NO_GIT = { shared: false, git: 'no repository' } as const;

test('a file with no secrets says so', () => {
  assert.equal(formatScan([{ file: LOCAL, ...NO_GIT, result: 'checked', findings: [] }]), `✔ No secrets found in ${LOCAL}`);
});

test('a missing file is named', () => {
  assert.equal(formatScan([{ file: SHARED, shared: true, result: 'missing' }]), `No file at ${SHARED}`);
});

test('each finding is listed by its place, counting rules from 1, with its kinds', () => {
  const text = formatScan([
    {
      file: LOCAL,
      ...NO_GIT,
      result: 'checked',
      findings: [
        { field: 'allow', index: 0, kinds: ['auth header', 'URL with password'] },
        { field: 'deny', index: 4, kinds: ['credential flag'] },
        { field: 'ask', index: 1, kinds: ['long random string'] },
        { field: 'env', name: 'DB_PASSWORD', kinds: ['credential assignment'] },
      ],
    },
  ]);
  assert.equal(
    text,
    [
      `✖ Possible secrets in ${LOCAL}:`,
      "- Rule 1 in 'allow': auth header, URL with password",
      "- Rule 5 in 'deny': credential flag",
      "- Rule 2 in 'ask': long random string",
      `- Entry "DB_PASSWORD" in 'env': credential assignment`,
    ].join('\n'),
  );
});

test('an env name that looks like a secret is not printed', () => {
  const text = formatScan([
    { file: LOCAL, ...NO_GIT, result: 'checked', findings: [{ field: 'env', name: GITHUB_TOKEN, kinds: ['known token prefix'] }] },
  ]);
  assert.equal(
    text,
    `✖ Possible secrets in ${LOCAL}:\n- An entry in 'env' whose name looks like a secret: known token prefix`,
  );
});

test('a file that could not be checked gives the reason, each of its lines kept', () => {
  const reason = 'not a valid Claude Code settings file:\n✖ Invalid input: expected record, received array\n  → at env';
  assert.equal(
    formatScan([{ file: LOCAL, ...NO_GIT, result: 'unchecked', reason }]),
    `⚠ Could not check ${LOCAL}: not a valid Claude Code settings file:\n✖ Invalid input: expected record, received array\n  → at env`,
  );
});

test('characters a terminal could act on are escaped in paths, env names and reasons', () => {
  const file = '/projects/\u{1b}[2J\n/.claude/settings.local.json';
  const text = formatScan([
    { file, ...NO_GIT, result: 'checked', findings: [{ field: 'env', name: 'DB_\u{9b}2J_PASSWORD', kinds: ['credential assignment'] }] },
    { file, ...NO_GIT, result: 'unchecked', reason: 'could not be read: \u{202e}\nnot \u{1b}[2K' },
    { file, shared: false, result: 'missing' },
  ]);
  const escaped = '/projects/\\u001b[2J\\u000a/.claude/settings.local.json';
  assert.equal(
    text,
    [
      `✖ Possible secrets in ${escaped}:`,
      `- Entry "DB_\\u009b2J_PASSWORD" in 'env': credential assignment`,
      `⚠ Could not check ${escaped}: could not be read: \\u202e`,
      'not \\u001b[2K',
      `No file at ${escaped}`,
    ].join('\n'),
  );
});

test('files are reported in the order they were scanned', () => {
  const text = formatScan([
    { file: LOCAL, ...NO_GIT, result: 'checked', findings: [{ field: 'allow', index: 2, kinds: ['credential flag'] }] },
    { file: SHARED, ...NO_GIT, shared: true, result: 'checked', findings: [] },
  ]);
  assert.equal(text, `✖ Possible secrets in ${LOCAL}:\n- Rule 3 in 'allow': credential flag\n✔ No secrets found in ${SHARED}`);
});
