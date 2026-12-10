import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileDockerPattern } from '../src/dockerPattern.js';

// Every case here was checked with a real Docker build (Docker 27.4, BuildKit). For a path in a
// folder, the build first left the folder out and let the path back in, so that the pattern's own
// match on the path decided whether it was sent, and nothing carried down from the folder.

const MATCHES: [what: string, pattern: string, path: string, matches: boolean][] = [
  // Nothing wild: the whole path.
  ['a path matches itself', '.claude', '.claude', true],
  ['but not what is inside it', '.claude', '.claude/settings.local.json', false],
  ['nor the same name in a folder', '.claude', 'a/.claude', false],
  ['and case counts', '.claude', '.Claude', false],
  ['a path in a folder', '.claude/settings.local.json', '.claude/settings.local.json', true],
  ['braces are plain characters', '{a,b}', '{a,b}', true],
  ['so they are no list of choices', '.claude/settings.{local,x}.json', '.claude/settings.local.json', false],
  ['and so is a ^', 'a^x', 'a^x', true],
  // ** at the end, with nothing wild before it: the start of the path.
  ['** at the end takes what is inside a folder', '.claude/**', '.claude/settings.local.json', true],
  ['but not the folder itself', '.claude/**', '.claude', false],
  ['with no slash before it, any path that starts with the rest', '.claude**', '.claudex', true],
  ['the rest itself included', '.claude**', '.claude', true],
  // ** at the start, with nothing wild after it: the end of the path.
  ['** alone matches everything', '**', '.claude/settings.local.json', true],
  ['**/ before a name: the name at the top', '**/.claude', '.claude', true],
  ['or in any folder', '**/.claude', 'a/.claude', true],
  ['but only after a slash', '**/.claude', 'a.claude', false],
  ['and not what is inside it', '**/.claude', '.claude/settings.local.json', false],
  ['with no slash after it, any path that ends in the rest', '**local.json', '.claude/settings.local.json', true],
  ['a name that ends in the rest', '**.claude', 'a.claude', true],
  ['but only at the end of the path', '**.claude', '.claude/settings.local.json', false],
  ['and the rest must be all there', '**.claude', 'claude', false],
  // Anything else: a regular expression for the whole path.
  ['* matches a name', '*', '.claude', true],
  ['but not what is inside it', '*', '.claude/settings.local.json', false],
  ["* doesn't cross a slash", '*.json', '.claude/settings.local.json', false],
  ['one * for each folder', '*/*.json', '.claude/settings.local.json', true],
  ['* after a dot', '.c*', '.claude', true],
  ['a dot is only a dot', '.c*', 'xc', false],
  ['? matches one character', '?claude', '.claude', true],
  ['even one outside the Basic Multilingual Plane', '?claude', '\u{1f600}claude', true],
  ['exactly one', '.claude?', '.claude', false],
  ['but not a slash', '.claude?settings.local.json', '.claude/settings.local.json', false],
  ['**/ at the start: any folders', '**/*.json', '.claude/settings.local.json', true],
  ['or none', '**/*.json', 'settings.json', true],
  ['/**/ in the middle: no folders', '.claude/**/settings.local.json', '.claude/settings.local.json', true],
  ['or several', '.claude/**/settings.local.json', '.claude/a/b/settings.local.json', true],
  ['** at the end: anything after it', '**/.claude/**', '.claude/settings.local.json', true],
  ['but the slash before it must be there', '**/.claude/**', '.claude', false],
  ['** inside a name stands for whole folders', 'a**x', 'a/x', true],
  ['or none', 'a**x', 'ax', true],
  ['not for part of a name', 'a**x', 'abx', false],
  ['so it misses a name that only ends in the rest', '**local*.json', '.claude/settings.local.json', false],
  ['** at the end, after a wildcard', '*a**', 'xab', true],
  ["** crosses a carriage return, as Go's . does", '**/*.json', 'a\r/b.json', true],
  ['but not a newline', '**/*.json', 'a\n/b.json', false],
  ['every character of the pattern counts, a line separator too', '?\u{2028}x', 'a\u{2028}x', true],
  // Docker escapes . + ( ) and $.
  ['+ is a plain character', '?+', 'a+', true],
  ['not "one or more"', '?+', 'ab', false],
  ['parentheses are plain characters', '?(x)', 'a(x)', true],
  ['not a group', '?(x)', 'ax', false],
  ['$ is a plain character', '?$x', 'a$x', true],
  // It leaves ^ | { and } to Go.
  ['^ is the start of the path', '*^x', 'x', true],
  ['so nothing can come before it', '*^x', 'a^x', false],
  ['| splits the whole expression in two', '?|x', 'ab', true],
  ['and either half can match', 'x?|zzz', 'qzzz', true],
  ['a brace that is not a repeat is a plain character', '*.{js,ts}', 'a.{js,ts}', true],
  ['so braces are no list of choices here either', '*.{js,ts}', 'a.js', false],
  ['{,2} is no repeat', '?{,2}', 'a{,2}', true],
  ['nor is a number with a leading zero', '?{01}', 'a{01}', true],
  ['nor an unclosed brace', '?{2', 'a{2', true],
  ['and a closing brace alone is plain', '?}', 'a}', true],
  // Brackets and backslashes go to Go as they are.
  ['a range in brackets', '.cl[a-z]ude', '.claude', true],
  ['takes only what is in it', '.cl[a-z]ude', '.cl-ude', false],
  ['^ first in brackets takes what is not in them', '[^a]claude', '.claude', true],
  ['and not what is', '[^a]claude', 'aclaude', false],
  ['so it takes a ^', '[^a]claude', '^claude', true],
  ['a dot in brackets is only a dot', '[.]claude', '.claude', true],
  ['not any character', '[.]claude', 'xclaude', false],
  ['an escaped ] in brackets', '[\\]]', ']', true],
  ['a [ in brackets', '[[]x', '[x', true],
  ['an escaped - in brackets is itself', '[a\\-z]', '-', true],
  ['not a range', '[a\\-z]', 'b', false],
  ['an escaped ^ first in brackets is itself', '[\\^]x', '^x', true],
  ['not a negation', '[\\^]x', 'ax', false],
  ['a range between characters Docker escapes', '[+-.]', ',', true],
  ['an escaped backslash in brackets', '[\\\\]', '\\', true],
  ['a backslash makes a dot only a dot', '\\.claude', '.claude', true],
  ['not any character', '\\.claude', 'xclaude', false],
  ['an escaped [', '\\[x', '[x', true],
  ['an escaped *', '\\*', '*', true],
  ['is no wildcard', '\\*', 'x', false],
  ['an escaped -', '\\-x', '-x', true],
  ['an escaped !, the way to match a name that starts with one', '\\!x', '!x', true],
  ['an escaped backslash', '\\\\x', '\\x', true],
  ['a ] alone is itself', ']', ']', true],
];

for (const [what, pattern, path, matches] of MATCHES) {
  const verb = matches ? 'matches' : "doesn't match";
  test(`a .dockerignore pattern matches as in Docker: ${JSON.stringify(pattern)} ${verb} ${JSON.stringify(path)} (${what})`, () => {
    const matcher = compileDockerPattern(pattern);
    assert.ok(matcher, 'expected a matcher');
    assert.equal(matcher(path), matches);
  });
}

const UNFOLLOWED: [what: string, pattern: string][] = [
  // Go repeats the character before: Docker leaves out "aa" for ?{2}, "aaa" for ?{2,}, "aa" for ?{1,2}.
  ['a repeat', '?{2}'],
  ['a repeat with no upper limit', '?{2,}'],
  ['a repeat with a range', '?{1,2}'],
  // Docker leaves out "a1" but not "ad" for ?\d, "1" for [\d], "a" for [[:alpha:]], and "]" but
  // not "*" for [*], as it writes Go's [^/]* inside the brackets; it sends "?" for [?]. Go refuses
  // the expression for ?\1, \é and [z-a], and Docker fails the build.
  ['a backslash before a letter', '?\\d'],
  ['a backslash before a letter in brackets', '[\\d]'],
  ['a backslash before a digit', '?\\1'],
  ['a backslash before a non-ASCII character', '\\\u{e9}'],
  ['a named class in brackets', '[[:alpha:]]'],
  ['a * in brackets', '[*]'],
  ['a ? in brackets', '[?]'],
  ['a range that runs backwards', '[z-a]'],
];

for (const [what, pattern] of UNFOLLOWED) {
  test(`a .dockerignore pattern whose meaning in Go policywatch doesn't follow has no matcher: ${what}`, () => {
    assert.equal(compileDockerPattern(pattern), undefined);
  });
}
