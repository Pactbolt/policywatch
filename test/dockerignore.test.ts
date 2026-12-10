import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readDockerignore, type DockerignorePattern } from '../src/dockerignore.js';

// Every case here was checked with real Docker builds (Docker 27.4, BuildKit): each reading
// below is what makes a build leave a file out, or keep it, or refuse to start.

const pattern = (text: string): DockerignorePattern => ({ pattern: text, exception: false });
const exception = (text: string): DockerignorePattern => ({ pattern: text, exception: true });

const READINGS: [what: string, text: string, patterns: DockerignorePattern[]][] = [
  ['an empty file', '', []],
  ['comments, blank lines and lines of spaces', '# .claude\n#x\n\n   \n\t\n', []],
  ['patterns, trimmed of spaces and tabs', '  .claude  \n\tsecrets\n', [pattern('.claude'), pattern('secrets')]],
  ['Windows line endings', '.claude\r\nsecrets\r\n', [pattern('.claude'), pattern('secrets')]],
  ['a last line with no line ending', 'secrets\n.claude', [pattern('secrets'), pattern('.claude')]],
  ['a byte order mark at the start of the file', '\u{feff}.claude\n', [pattern('.claude')]],
  ['a byte order mark on a later line, which stays', 'other\n\u{feff}.claude\n', [pattern('other'), pattern('\u{feff}.claude')]],
  ['a # after a space, which starts a pattern, not a comment', ' # x\n', [pattern('# x')]],
  ['exceptions, with or without spaces after the !', '!.claude\n!  .claude\n', [exception('.claude'), exception('.claude')]],
  [
    'paths, cleaned as Go cleans them, with no leading slash',
    './.claude\n.claude/\n/.claude\n//.claude\n/\n.claude//settings.local.json\n.claude/./settings.local.json\n' +
      '.claude/../.claude/settings.local.json\n.claude/settings.local.json/\n*/\n!/.claude/\n',
    [
      pattern('.claude'),
      pattern('.claude'),
      pattern('.claude'),
      pattern('.claude'),
      // A slash alone stays, and matches nothing.
      pattern('/'),
      pattern('.claude/settings.local.json'),
      pattern('.claude/settings.local.json'),
      pattern('.claude/settings.local.json'),
      pattern('.claude/settings.local.json'),
      pattern('*'),
      exception('.claude'),
    ],
  ],
  [
    'wildcards, classes, escapes and braces, unchanged',
    '[^a]claude\n.cl[a-z]ude\n\\.claude\n\\[x\n[.]claude\n[\\\\]\n]\n.claude/settings.{local,x}.json\n**/.claude/**\n',
    [
      pattern('[^a]claude'),
      pattern('.cl[a-z]ude'),
      pattern('\\.claude'),
      pattern('\\[x'),
      pattern('[.]claude'),
      pattern('[\\\\]'),
      pattern(']'),
      pattern('.claude/settings.{local,x}.json'),
      pattern('**/.claude/**'),
    ],
  ],
  // Docker sends the patterns in a header that can't hold control characters, unless one pattern
  // has a non-ASCII character: then it percent-encodes them all.
  ['a tab inside a pattern, when another has a non-ASCII character', 'a\tb\né\n', [pattern('a\tb'), pattern('é')]],
  ['a byte order mark on a later line counts', 'a\tb\n\u{feff}x\n', [pattern('a\tb'), pattern('\u{feff}x')]],
  ['so does a no-break space inside a pattern', 'a\tb\nx y\n', [pattern('a\tb'), pattern('x y')]],
  ['a control character that is not ASCII', 'a\u0085b\n', [pattern('a\u0085b')]],
  ['control characters in a comment, which is never sent', '#a\tb\n.claude\n', [pattern('.claude')]],
];

for (const [what, text, patterns] of READINGS) {
  test(`a .dockerignore is read as Docker reads it: ${what}`, () => {
    assert.deepEqual(readDockerignore(text), patterns);
  });
}

const REFUSED: [what: string, text: string, line: number][] = [
  ['an ! alone', '.claude\n!\n', 2],
  ['an ! followed only by spaces', '!   \n', 1],
  ['an ! and a slash, which cleans to an ! alone', '!/\n', 1],
  ['an unclosed [', '[\n', 1],
  ['an unclosed [ after a name', '.claude[\n', 1],
  ['a class that starts with ]', '[]a]\n', 1],
  ['a class that starts with -', '[-a]\n', 1],
  ['a range with no end', '[a-]\n', 1],
  ['a negated class with nothing in it', '[^]\n', 1],
  ['a class whose ] is escaped, so it never closes', '[\\]\n', 1],
  ['an escaped backslash, then an unclosed [', '\\\\[x\n', 1],
  ['a backslash alone', '\\\n', 1],
  ['a trailing backslash', '.claude\\\n', 1],
  ['a bad line after good ones, counting comments and blank lines', '.claude\r\n# fine\r\n\r\n[\r\n', 4],
  ['a bad line after one with a tab, which Docker reports first', 'a\tb\n[\n', 2],
];

for (const [what, text, line] of REFUSED) {
  test(`a .dockerignore that Docker refuses names the line: ${what}`, () => {
    assert.throws(() => readDockerignore(text), {
      name: 'DockerignoreError',
      message: `line ${line} is not a pattern Docker accepts, so Docker would refuse to build`,
    });
  });
}

const UNSENDABLE: [what: string, text: string, line: number][] = [
  ['a tab inside a pattern', '.claude\na\tb\n', 2],
  ['a tab inside an exception', '*\n!a\tb\n', 2],
  ['another control character', 'a\u0001b\n', 1],
  ['a NUL', 'a\0b\n', 1],
  ['a delete character', 'a\u007fb\n', 1],
  ['the first of two', 'a\tb\nc\td\n', 1],
  ['with a non-ASCII character only in a comment', '# é\na\tb\n', 2],
  ['with only the byte order mark at the start', '\u{feff}a\tb\n', 1],
  ['with a no-break space trimmed off the end of a line', 'a\tb\n x\n', 1],
  ['with a no-break space trimmed after an !', 'a\tb\n! x\n', 1],
];

for (const [what, text, line] of UNSENDABLE) {
  test(`a .dockerignore that Docker can't send names the line: ${what}`, () => {
    assert.throws(() => readDockerignore(text), {
      name: 'DockerignoreError',
      message: `line ${line} has a control character such as a tab inside it, so Docker would refuse to build`,
    });
  });
}
