import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GitExposure } from '../src/git.js';
import type { DockerAnswer, FileScan, GitAnswer, NpmAnswer } from '../src/scan.js';
import { formatScan, scanFailed } from '../src/scanReport.js';
import type { SecretFinding } from '../src/settingsSecrets.js';

// Every secret here is fake. Tokens with a known prefix are joined at run time,
// so no secret scanner mistakes this file for a leak.
const GITHUB_TOKEN = ['gh', 'p_', 'notarealtoken00000000'].join('');

const LOCAL = '/projects/demo/.claude/settings.local.json';
const SHARED = '/projects/demo/.claude/settings.json';

// A project with no Docker build and no npm package, so neither has anything to add to the report.
const NOT_BUILT = { docker: { result: 'no docker' }, npm: { result: 'no package' } } as const;

// A file in no repository, so git has nothing to add to the report either.
const NO_GIT = { shared: false, git: 'no repository', ...NOT_BUILT } as const;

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

const DB_FINDING: SecretFinding = { field: 'env', name: 'DB_PASSWORD', kinds: ['credential assignment'] };

/** A checked file, holding a possible secret when `secrets`. */
function checked(file: string, shared: boolean, git: GitAnswer, secrets: boolean): FileScan {
  return { file, shared, result: 'checked', findings: secrets ? [DB_FINDING] : [], git, ...NOT_BUILT };
}

/** What the report says of a checked file, then the line under it, if any. */
function report(file: string, secrets: boolean, under: string | undefined): string {
  const lines = secrets
    ? [`✖ Possible secrets in ${file}:`, `- Entry "DB_PASSWORD" in 'env': credential assignment`]
    : [`✔ No secrets found in ${file}`];
  return [...lines, ...(under === undefined ? [] : [`  ${under}`])].join('\n');
}

const LEAKED = 'Tracked by git, so a push sends it. If it has been pushed, treat these secrets as leaked.';
const NOT_IGNORED = "Not ignored by git, so 'git add .' would pick it up.";
const MACHINE_ONLY = 'Ignored by git on this machine only.';
const ADD_TO_GITIGNORE = "Add it to the repository's .gitignore.";

// What git says about the local file, with the line under it when it holds no secrets, then when it does.
const LOCAL_GIT_LINES: [git: GitExposure, clean: string | undefined, withSecrets: string | undefined][] = [
  ['tracked', 'Tracked by git, so a push sends it. Claude Code means this file to stay on this machine.', LEAKED],
  ['not ignored', `${NOT_IGNORED} ${ADD_TO_GITIGNORE}`, `${NOT_IGNORED} ${ADD_TO_GITIGNORE}`],
  ['ignored on this machine only', `${MACHINE_ONLY} ${ADD_TO_GITIGNORE}`, `${MACHINE_ONLY} ${ADD_TO_GITIGNORE}`],
  ['ignored by the repository', undefined, undefined],
  ['no repository', undefined, undefined],
];

for (const [git, clean, withSecrets] of LOCAL_GIT_LINES) {
  test(`the local settings file, ${git}, has ${clean === undefined ? 'no git line' : 'a git line, secrets or not'}`, () => {
    assert.equal(formatScan([checked(LOCAL, false, git, false)]), report(LOCAL, false, clean));
    assert.equal(formatScan([checked(LOCAL, false, git, true)]), report(LOCAL, true, withSecrets));
  });
}

// What git says about the shared file, with the line under it when it holds possible secrets.
const SHARED_GIT_LINES: [git: GitExposure, withSecrets: string | undefined][] = [
  ['tracked', LEAKED],
  ['not ignored', NOT_IGNORED],
  ['ignored on this machine only', MACHINE_ONLY],
  ['ignored by the repository', undefined],
  ['no repository', undefined],
];

for (const [git, withSecrets] of SHARED_GIT_LINES) {
  test(`the shared settings file, ${git}, has ${withSecrets === undefined ? 'no git line' : 'a git line only with possible secrets'}`, () => {
    assert.equal(formatScan([checked(SHARED, true, git, false)]), report(SHARED, false, undefined));
    assert.equal(formatScan([checked(SHARED, true, git, true)]), report(SHARED, true, withSecrets));
    assert.equal(
      formatScan([{ file: SHARED, shared: true, result: 'unchecked', reason: 'not valid JSON', git, ...NOT_BUILT }]),
      `⚠ Could not check ${SHARED}: not valid JSON`,
    );
  });
}

test("git's line comes after every line of a reason, and doesn't call an unchecked file's secrets leaked", () => {
  const reason = 'not a valid Claude Code settings file:\n✖ Invalid input: expected record, received array\n  → at env';
  assert.equal(
    formatScan([{ file: LOCAL, shared: false, result: 'unchecked', reason, git: 'tracked', ...NOT_BUILT }]),
    [
      `⚠ Could not check ${LOCAL}: not a valid Claude Code settings file:`,
      '✖ Invalid input: expected record, received array',
      '  → at env',
      '  Tracked by git, so a push sends it. Claude Code means this file to stay on this machine.',
    ].join('\n'),
  );
});

test("when git couldn't answer, the file says why, escaped and each line kept, shared or not", () => {
  const text = formatScan([
    checked(LOCAL, false, { error: 'git ls-files failed: warning: \u{1b}[2J\nfatal: not a git repository: /x' }, false),
    checked(SHARED, true, { error: 'Could not run git: spawn git ENOENT' }, false),
  ]);
  assert.equal(
    text,
    [
      `✔ No secrets found in ${LOCAL}`,
      "  ⚠ Couldn't ask git: git ls-files failed: warning: \\u001b[2J",
      '  fatal: not a git repository: /x',
      `✔ No secrets found in ${SHARED}`,
      "  ⚠ Couldn't ask git: Could not run git: spawn git ENOENT",
    ].join('\n'),
  );
});

type Built = { docker?: DockerAnswer; npm?: NpmAnswer };

/** A checked file in no repository, holding a possible secret when `secrets`, with Docker's and npm's `answers`. */
function built(file: string, shared: boolean, answers: Built, secrets: boolean): FileScan {
  return { file, shared, result: 'checked', findings: secrets ? [DB_FINDING] : [], git: 'no repository', ...NOT_BUILT, ...answers };
}

const sent = (...ignoreFiles: string[]): DockerAnswer => ({ result: 'sent', ignoreFiles });
const PACKED: NpmAnswer = { result: 'packed' };
const IN_CONTEXT = "In the Docker build context, as .dockerignore doesn't leave it out.";
const PACKED_LINE = "Packed by npm, so 'npm publish' would publish it.";
const NPM_FIX = `Leave it out with .npmignore or package.json's "files".`;

// What a Docker build or npm would do with the local file, and the line under it, secrets or not.
const LOCAL_BUILD_LINES: [what: string, answers: Built, line: string | undefined][] = [
  ['sent by builds using .dockerignore', { docker: sent('.dockerignore') }, `${IN_CONTEXT} Add it there.`],
  [
    'sent by builds using either of two ignore files',
    { docker: sent('.dockerignore', 'app.Dockerfile.dockerignore') },
    "In the Docker build context, as .dockerignore and app.Dockerfile.dockerignore don't leave it out. Add it to each.",
  ],
  [
    'sent by builds using any of three ignore files',
    { docker: sent('a.Dockerfile.dockerignore', 'b.Dockerfile.dockerignore', '.dockerignore') },
    "In the Docker build context, as a.Dockerfile.dockerignore, b.Dockerfile.dockerignore and .dockerignore don't leave it out. Add it to each.",
  ],
  ['left out of Docker builds', { docker: { result: 'left out' } }, undefined],
  ['packed by npm', { npm: PACKED }, `${PACKED_LINE} ${NPM_FIX}`],
  ['left out by npm', { npm: { result: 'left out' } }, undefined],
  ['in a private package', { npm: { result: 'private' } }, undefined],
  ['in a package with no name or version', { npm: { result: 'no name or version' } }, undefined],
];

for (const [what, answers, line] of LOCAL_BUILD_LINES) {
  test(`the local settings file, ${what}, has ${line === undefined ? 'no line for it' : 'a line for it, secrets or not'}`, () => {
    assert.equal(formatScan([built(LOCAL, false, answers, false)]), report(LOCAL, false, line));
    assert.equal(formatScan([built(LOCAL, false, answers, true)]), report(LOCAL, true, line));
  });
}

// What a Docker build or npm would do with the shared file, and the line under it when it holds possible secrets.
const SHARED_BUILD_LINES: [what: string, answers: Built, withSecrets: string | undefined][] = [
  ['sent by builds using .dockerignore', { docker: sent('.dockerignore') }, IN_CONTEXT],
  ['packed by npm', { npm: PACKED }, PACKED_LINE],
  ['left out of Docker builds', { docker: { result: 'left out' } }, undefined],
  ['left out by npm', { npm: { result: 'left out' } }, undefined],
];

for (const [what, answers, withSecrets] of SHARED_BUILD_LINES) {
  test(`the shared settings file, ${what}, has ${withSecrets === undefined ? 'no line for it' : 'a line for it only with possible secrets'}`, () => {
    assert.equal(formatScan([built(SHARED, true, answers, false)]), report(SHARED, false, undefined));
    assert.equal(formatScan([built(SHARED, true, answers, true)]), report(SHARED, true, withSecrets));
    assert.equal(
      formatScan([{ file: SHARED, shared: true, result: 'unchecked', reason: 'not valid JSON', git: 'no repository', ...NOT_BUILT, ...answers }]),
      `⚠ Could not check ${SHARED}: not valid JSON`,
    );
  });
}

test("an unchecked local file has git's, Docker's and npm's lines in that order, after its reason", () => {
  const scan: FileScan = { file: LOCAL, shared: false, result: 'unchecked', reason: 'not valid JSON', git: 'not ignored', docker: sent('.dockerignore'), npm: PACKED };
  assert.equal(
    formatScan([scan]),
    [
      `⚠ Could not check ${LOCAL}: not valid JSON`,
      `  ${NOT_IGNORED} ${ADD_TO_GITIGNORE}`,
      `  ${IN_CONTEXT} Add it there.`,
      `  ${PACKED_LINE} ${NPM_FIX}`,
    ].join('\n'),
  );
});

test("an ignore file's name is escaped in Docker's line", () => {
  assert.equal(
    formatScan([built(LOCAL, false, { docker: sent('x\u{1b}[2J.Dockerfile.dockerignore') }, false)]),
    report(LOCAL, false, "In the Docker build context, as x\\u001b[2J.Dockerfile.dockerignore doesn't leave it out. Add it there."),
  );
});

test("when Docker's or npm's answer is unknown, the file says why, escaped and each line kept, shared or not", () => {
  const text = formatScan([
    built(LOCAL, false, { docker: { error: '.dockerignore could not be read: \u{1b}[2J\nsecond line' }, npm: { error: 'package.json is not valid JSON, so npm would fail to pack' } }, false),
    built(SHARED, true, { npm: { error: 'Could not list .claude: EACCES' } }, false),
  ]);
  assert.equal(
    text,
    [
      `✔ No secrets found in ${LOCAL}`,
      "  ⚠ Couldn't tell whether Docker sends it: .dockerignore could not be read: \\u001b[2J",
      '  second line',
      "  ⚠ Couldn't tell whether npm packs it: package.json is not valid JSON, so npm would fail to pack",
      `✔ No secrets found in ${SHARED}`,
      "  ⚠ Couldn't tell whether npm packs it: Could not list .claude: EACCES",
    ].join('\n'),
  );
});

const GIT_FAILED = { error: 'Could not run git: spawn git ENOENT' };
const UNKNOWN = { error: 'package.json is not valid JSON, so npm would fail to pack' };

const FAILS: [what: string, scan: FileScan, fails: boolean][] = [
  ['a missing file', { file: LOCAL, shared: false, result: 'missing' }, false],
  ['a clean file in no repository', checked(LOCAL, false, 'no repository', false), false],
  ['a clean local file that git tracks', checked(LOCAL, false, 'tracked', false), false],
  ["a clean shared file that git doesn't ignore", checked(SHARED, true, 'not ignored', false), false],
  ['a possible secret in an ignored file', checked(LOCAL, false, 'ignored by the repository', true), true],
  [
    'an ignored file that could not be checked',
    { file: LOCAL, shared: false, result: 'unchecked', reason: 'not valid JSON', git: 'ignored by the repository', ...NOT_BUILT },
    true,
  ],
  ["a clean local file git couldn't answer about", checked(LOCAL, false, GIT_FAILED, false), true],
  ["a clean shared file git couldn't answer about", checked(SHARED, true, GIT_FAILED, false), true],
  ['a clean local file a Docker build would send', built(LOCAL, false, { docker: sent('.dockerignore') }, false), false],
  ['a clean local file npm would pack', built(LOCAL, false, { npm: PACKED }, false), false],
  ["a clean local file whose Docker answer is unknown", built(LOCAL, false, { docker: UNKNOWN }, false), true],
  ["a clean shared file whose npm answer is unknown", built(SHARED, true, { npm: UNKNOWN }, false), true],
];

for (const [what, scan, fails] of FAILS) {
  test(`${what} ${fails ? 'fails' : "doesn't fail"} the scan`, () => {
    assert.equal(scanFailed([scan]), fails);
  });
}

test('the scan fails when any file does, and passes when none does', () => {
  const clean = checked(LOCAL, false, 'tracked', false);
  const missing: FileScan = { file: SHARED, shared: true, result: 'missing' };
  assert.equal(scanFailed([clean, missing, checked(SHARED, true, 'no repository', true)]), true);
  assert.equal(scanFailed([clean, missing]), false);
  assert.equal(scanFailed([]), false);
});
