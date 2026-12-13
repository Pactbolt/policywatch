import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readNpmignore } from '../src/npmignore.js';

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
