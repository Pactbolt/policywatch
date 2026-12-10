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
];

for (const [what, text, line] of REFUSED) {
  test(`a .dockerignore that Docker refuses names the line: ${what}`, () => {
    assert.throws(() => readDockerignore(text), {
      name: 'DockerignoreError',
      message: `line ${line} is not a pattern Docker accepts, so Docker would refuse to build`,
    });
  });
}
