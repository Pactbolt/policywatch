import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dockerignoreLeavesOut, readDockerignore, type DockerignorePattern } from '../src/dockerignore.js';

// Every case here was checked with real Docker builds (Docker 27.4, BuildKit): each reading
// below is what makes a build leave a file out, or keep it, or refuse to start.

type Reading = Omit<DockerignorePattern, 'line'>;
const pattern = (text: string): Reading => ({ pattern: text, exception: false });
const exception = (text: string): Reading => ({ pattern: text, exception: true });

const READINGS: [what: string, text: string, patterns: Reading[]][] = [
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
  ['a tab inside a pattern, when another has a non-ASCII character', 'a\tb\n\u{e9}\n', [pattern('a\tb'), pattern('\u{e9}')]],
  ['a byte order mark on a later line counts', 'a\tb\n\u{feff}x\n', [pattern('a\tb'), pattern('\u{feff}x')]],
  ['so does a no-break space inside a pattern', 'a\tb\nx\u{a0}y\n', [pattern('a\tb'), pattern('x\u{a0}y')]],
  ['a control character that is not ASCII', 'a\u0085b\n', [pattern('a\u0085b')]],
  ['control characters in a comment, which is never sent', '#a\tb\n.claude\n', [pattern('.claude')]],
];

for (const [what, text, patterns] of READINGS) {
  test(`a .dockerignore is read as Docker reads it: ${what}`, () => {
    const read = readDockerignore(text).map(({ pattern, exception }) => ({ pattern, exception }));
    assert.deepEqual(read, patterns);
  });
}

test('each pattern of a .dockerignore keeps its line, counting comments and blank lines', () => {
  assert.deepEqual(
    readDockerignore('# x\n\n.claude\r\n  !a\n').map(({ line }) => line),
    [3, 4],
  );
});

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
  ['with a non-ASCII character only in a comment', '# \u{e9}\na\tb\n', 2],
  ['with only the byte order mark at the start', '\u{feff}a\tb\n', 1],
  ['with a no-break space trimmed off the start of a line', 'a\tb\n\u{a0}x\n', 1],
  ['with a no-break space trimmed off the end of a line', 'a\tb\nx\u{a0}\n', 1],
  ['with a no-break space trimmed after an !', 'a\tb\n!\u{a0}x\n', 1],
];

for (const [what, text, line] of UNSENDABLE) {
  test(`a .dockerignore that Docker can't send names the line: ${what}`, () => {
    assert.throws(() => readDockerignore(text), {
      name: 'DockerignoreError',
      message: `line ${line} has a control character such as a tab inside it, so Docker would refuse to build`,
    });
  });
}

const LOCAL = '.claude/settings.local.json';

// Docker matches each folder on the way down, and carries each pattern's match on a folder to
// what is inside it. A pattern it skips there carries nothing: an include once the folder is left
// out, an exception while it is still in.
const WALKS: [what: string, text: string, path: string, leftOut: boolean][] = [
  ['no patterns', '', LOCAL, false],
  ['the folder, and so what is inside it', '.claude\n', LOCAL, true],
  ['every name at the top', '*\n', LOCAL, true],
  ['the folder at any depth', '**/.claude\n', LOCAL, true],
  ['every name in the folder', '.claude/*\n', LOCAL, true],
  ['a name one folder down', '*/*.json\n', LOCAL, true],
  ['a name only at the top', 'settings.local.json\n', LOCAL, false],
  ['another file in the folder', '.claude/settings.local.json\n', '.claude/settings.json', false],
  ['the folder, then the file back in', '.claude\n!.claude/settings.local.json\n', LOCAL, false],
  ['every name in the folder, then the file back in', '.claude/*\n!.claude/settings.local.json\n', LOCAL, false],
  ['the folder, then every name in it back in', '.claude\n!.claude/*\n', LOCAL, false],
  ['everything, then all of the folder back in', '**\n!.claude/**\n', LOCAL, false],
  ['the file, then the folder back in, skipped at the folder', '.claude/settings.local.json\n!.claude\n', LOCAL, true],
  ['the folder back in before anything is out, then the file', '!.claude\n.claude/settings.local.json\n', LOCAL, true],
  ['every name at the top, then the folder back in, carried to the file', '*\n!.claude\n', LOCAL, false],
  ['and then the file out again', '*\n!.claude\n.claude/settings.local.json\n', LOCAL, true],
  [
    'the folder, the file back in, then **/.claude, skipped at the folder',
    '.claude\n!.claude/settings.local.json\n**/.claude\n',
    LOCAL,
    false,
  ],
  [
    'the file, the file back in, then the folder, carried to the file',
    '.claude/settings.local.json\n!.claude/settings.local.json\n.claude\n',
    LOCAL,
    true,
  ],
  ['two folders down: the inner folder, then the outer one back in', '.claude/sub\n!.claude\n', '.claude/sub/x', true],
  ['two folders down: the outer folder, then the file back in', '.claude\n!.claude/sub/x\n', '.claude/sub/x', false],
  ['a pattern policywatch cannot follow, which Docker skips', '.claude\n[[:alpha:]]\n', LOCAL, true],
];

for (const [what, text, path, leftOut] of WALKS) {
  test(`a .dockerignore leaves a path out as Docker does, folder by folder: ${what}`, () => {
    assert.equal(dockerignoreLeavesOut(readDockerignore(text), path), leftOut);
  });
}

const UNFOLLOWED: [what: string, text: string, line: number][] = [
  ['on the folder', '# Go reads it as any letter\n[[:alpha:]]\n', 2],
  ['on the file only', '.claude\n!.claude/settings.local.json\n[*]\n', 3],
  ['the first of two', '[[:alpha:]]\n[*]\n', 1],
];

for (const [what, text, line] of UNFOLLOWED) {
  test(`a .dockerignore pattern policywatch can't follow names its line when Docker would match it: ${what}`, () => {
    assert.throws(() => dockerignoreLeavesOut(readDockerignore(text), LOCAL), {
      name: 'DockerignoreError',
      message: `line ${line} uses a pattern policywatch can't follow, so it can't tell what Docker sends`,
    });
  });
}
