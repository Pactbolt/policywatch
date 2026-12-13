import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NpmignoreError, npmignoreLeavesOut, readNpmignore } from '../src/npmignore.js';

// Every reading here was checked against npm 11.17's own ignore-walk: the rules it builds from
// the same text have the same patterns, and the same ones are exceptions.

type Reading = [line: number, exception: boolean, pattern: string];
const rule = (line: number, pattern: string): Reading => [line, false, pattern];
const exception = (line: number, pattern: string): Reading => [line, true, pattern];

const LONGEST = 'a'.repeat(65536);

const READINGS: [what: string, text: string, rules: Reading[]][] = [
  ['one rule per line', 'a\nb', [rule(1, 'a'), rule(2, 'b')]],
  ['Windows line endings', 'a\r\nb\r\n', [rule(1, 'a'), rule(2, 'b')]],
  ['a carriage return alone, which ends no line', 'a\rb\n', [rule(1, 'a\rb')]],
  ['blank lines and lines of spaces, skipped but counted', '\n  \n\t\na\n', [rule(4, 'a')]],
  ['spaces and tabs trimmed off both ends of a rule, but kept inside it', ' \ta b \t\n', [rule(1, 'a b')]],
  ['a byte order mark, no-break spaces and line separators trimmed too', '\u{feff}a\u{a0}\n\u{2028}b\u{2028}\n', [rule(1, 'a'), rule(2, 'b')]],
  ['an escaped space at the end, trimmed off and leaving the backslash', 'a\\ \n', [rule(1, 'a\\')]],
  ['comments, skipped even when indented', '# a\n  #b\nc\n', [rule(3, 'c')]],
  ['a # later in a line, which is part of the rule', 'a #b\n', [rule(1, 'a #b')]],
  ['an escaped # at the start, which makes a rule, not a comment', '\\#a\n', [rule(1, '\\#a')]],
  ['a ! at the start, which makes an exception, even after spaces', '!a\n  !b\n', [exception(1, 'a'), exception(2, 'b')]],
  ['two !s, which cancel out', '!!a\n', [rule(1, 'a')]],
  ['an escaped !, which stays in the rule', '\\!a\n', [rule(1, '\\!a')]],
  ['a rule as long as npm can read, counted after trimming', ` ${LONGEST} \n`, [rule(1, LONGEST)]],
  ['a comment longer than any rule npm can read, skipped', `#${LONGEST}\n`, []],
];

for (const [what, text, rules] of READINGS) {
  test(`npm reads an ignore file with ${what}`, () => {
    const read = readNpmignore(text).map(({ line, matcher }): Reading => [line, matcher.negate, matcher.pattern]);
    assert.deepEqual(read, rules);
  });
}

test('rules match as npm\'s do: a name in any case at any depth, a dot file by *, and what a ! rule names', () => {
  const [name, star, except] = readNpmignore('SETTINGS.local.json\n*\n!a\n').map(({ matcher }) => matcher);
  assert.equal(name?.match('.claude/settings.local.json'), true);
  assert.equal(star?.match('.claude'), true);
  assert.equal(except?.match('a'), true);
});

test("a rule longer than npm can read is an error naming its line, since npm would fail to pack", () => {
  assert.throws(() => readNpmignore(`a\n${LONGEST}a\n`), {
    name: 'NpmignoreError',
    message: "line 2 is a rule npm can't read (pattern is too long), so npm would fail to pack",
  });
});

// Every answer here is what npm 11.17's own ignore-walk gives for the same rules, written in an
// .npmignore in each folder named: the top folder is ''.
const SETTINGS = '.claude/settings.local.json';
const WALKS: [what: string, rules: Record<string, string>, path: string, leftOut: boolean][] = [
  ['with no rules', {}, 'a', false],
  ['with a at the top', { '': 'a' }, 'a', true],
  ['with a then !a at the top', { '': 'a\n!a' }, 'a', false],
  ['with * then !a then * at the top', { '': '*\n!a\n*' }, 'a', true],
  ['with no rules', {}, SETTINGS, false],
  ['with .claude at the top', { '': '.claude' }, SETTINGS, true],
  ['with .claude/ at the top', { '': '.claude/' }, SETTINGS, true],
  ['with /.claude at the top', { '': '/.claude' }, SETTINGS, true],
  ['with /.claude/ at the top', { '': '/.claude/' }, SETTINGS, true],
  ["with .CLAUDE at the top, as case doesn't matter", { '': '.CLAUDE' }, SETTINGS, true],
  ['with settings.local.json at the top, which matches the name in any folder', { '': 'settings.local.json' }, SETTINGS, true],
  ['with /settings.local.json at the top, which matches only at the top', { '': '/settings.local.json' }, SETTINGS, false],
  ['with .claude/settings.local.json at the top', { '': '.claude/settings.local.json' }, SETTINGS, true],
  ['with /.claude/settings.local.json at the top', { '': '/.claude/settings.local.json' }, SETTINGS, true],
  ['with **/settings.local.json at the top', { '': '**/settings.local.json' }, SETTINGS, true],
  ['with *.json at the top', { '': '*.json' }, SETTINGS, true],
  ['with .claude/* at the top', { '': '.claude/*' }, SETTINGS, true],
  ['with .claude/x at the top, which leaves the rest of .claude in', { '': '.claude/x' }, SETTINGS, false],
  ['with settings.local.json/ at the top, which matches only folders', { '': 'settings.local.json/' }, SETTINGS, false],
  ['with * at the top', { '': '*' }, SETTINGS, true],
  ['with * then !.claude at the top, which lets the folder in but not what is in it', { '': '*\n!.claude' }, SETTINGS, true],
  ['with * then !.claude/** at the top', { '': '*\n!.claude/**' }, SETTINGS, false],
  ['with * then !.claude then !.claude/** at the top, as files [".claude"] makes', { '': '*\n!.claude\n!.claude/**' }, SETTINGS, false],
  ['with * then !dist then !dist/** at the top, as files ["dist"] makes', { '': '*\n!dist\n!dist/**' }, SETTINGS, true],
  ['with * then !* at the top, as files ["*"] makes', { '': '*\n!*' }, SETTINGS, false],
  ['with * then !*.json at the top, as files ["*.json"] makes', { '': '*\n!*.json' }, SETTINGS, true],
  ['with * then !**/*.json at the top, as files ["**/*.json"] makes', { '': '*\n!**/*.json' }, SETTINGS, false],
  ['with * then !.claude/settings.local.json at the top', { '': '*\n!.claude/settings.local.json' }, SETTINGS, false],
  ['with .claude then !.claude/settings.local.json at the top, which takes the folder back', { '': '.claude\n!.claude/settings.local.json' }, SETTINGS, false],
  ['with .claude then !/.claude/settings.local.json at the top', { '': '.claude\n!/.claude/settings.local.json' }, SETTINGS, false],
  ['with .claude/* then !.claude/settings.local.json at the top', { '': '.claude/*\n!.claude/settings.local.json' }, SETTINGS, false],
  ['with settings.local.json in .claude', { '.claude': 'settings.local.json' }, SETTINGS, true],
  ['with /settings.local.json in .claude', { '.claude': '/settings.local.json' }, SETTINGS, true],
  ['with * in .claude', { '.claude': '*' }, SETTINGS, true],
  ['with .claude/settings.local.json in .claude, which matches nothing there', { '.claude': '.claude/settings.local.json' }, SETTINGS, false],
  ['with .claude at the top and !settings.local.json in .claude, which is never read', { '': '.claude', '.claude': '!settings.local.json' }, SETTINGS, true],
  ['with settings.local.json at the top and !settings.local.json in .claude', { '': 'settings.local.json', '.claude': '!settings.local.json' }, SETTINGS, false],
  ['with * then !.claude at the top and !settings.local.json in .claude, which takes it back', { '': '*\n!.claude', '.claude': '!settings.local.json' }, SETTINGS, false],
  ["with * then !.claude/x at the top and !settings.local.json in .claude, which can't take it back", { '': '*\n!.claude/x', '.claude': '!settings.local.json' }, SETTINGS, true],
  ['with * then !.claude/ at the top and !settings.local.json in .claude, which takes it back', { '': '*\n!.claude/', '.claude': '!settings.local.json' }, SETTINGS, false],
  ['with .claude/ then *.json then !.claude/x at the top and !settings.local.json in .claude, which takes it back', { '': '.claude/\n*.json\n!.claude/x', '.claude': '!settings.local.json' }, SETTINGS, false],
  ['with * then !.claude/** at the top and settings.local.json in .claude', { '': '*\n!.claude/**', '.claude': 'settings.local.json' }, SETTINGS, true],
  ['with a/b/c at the top', { '': 'a/b/c' }, 'a/b/c', true],
  ['with b/c in a', { a: 'b/c' }, 'a/b/c', true],
  ['with c in a', { a: 'c' }, 'a/b/c', true],
  ['with c in a/b', { 'a/b': 'c' }, 'a/b/c', true],
  ['with b/ at the top, which matches a folder b in any folder', { '': 'b/' }, 'a/b/c', true],
  ['with /b/ at the top, which matches only a folder b at the top', { '': '/b/' }, 'a/b/c', false],
  ['with x/b/ at the top', { '': 'x/b/' }, 'a/b/c', false],
  ['with {b,x/b}/ at the top, which matches a folder b in any folder', { '': '{b,x/b}/' }, 'a/b/c', true],
  ['with c/ at the top, which matches a folder c in any folder', { '': 'c/' }, 'a/b/c/d', true],
  ['with * then !a then !b/ then !c at the top', { '': '*\n!a\n!b/\n!c' }, 'a/b/c', false],
  ['with * then !a then !b/c then !c at the top', { '': '*\n!a\n!b/c\n!c' }, 'a/b/c', true],
  ['with b at the top and !c in a/b, which is never read', { '': 'b', 'a/b': '!c' }, 'a/b/c', true],
];

for (const [what, rules, path, leftOut] of WALKS) {
  test(`npm ${leftOut ? 'leaves out' : 'packs'} ${path} ${what}`, () => {
    assert.equal(npmignoreLeavesOut((folder) => readNpmignore(rules[folder] ?? ''), path), leftOut);
  });
}

test('a rule as long as npm can read, but too large for it to match, is an error naming its line', () => {
  // npm fails to pack when it first matches such a rule against a file.
  assert.throws(() => npmignoreLeavesOut(() => readNpmignore(`b\n${LONGEST}\n`), 'a'), {
    name: 'NpmignoreError',
    message: "line 2 is a rule npm can't match, so npm would fail to pack",
  });
});

test("the error for a rule npm can't match carries that rule, so its file can be named", () => {
  const rules = readNpmignore(`b\n${LONGEST}\n`);
  assert.throws(
    () => npmignoreLeavesOut(() => rules, 'a'),
    (error: unknown) => error instanceof NpmignoreError && error.rule === rules[1],
  );
});
