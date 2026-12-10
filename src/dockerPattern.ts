/**
 * Matching one .dockerignore pattern against one path, as Docker's builder does on Linux and
 * macOS. BuildKit uses moby/patternmatcher, which reads a pattern in one of four ways:
 *
 * - with nothing wild in it (no * ? [ ] or \), as the whole path;
 * - ending in ** with nothing wild before it, as the start of the path;
 * - starting with ** with nothing wild after it, as the end of the path;
 * - otherwise as a Go regular expression for the whole path, built one character at a time.
 *
 * That expression is not a glob. Docker escapes only . + ( ) and $, so Go reads ^ as the start of
 * the path, | as "or" and {2} as a repeat, and a ** inside it stands for whole folders. Brackets
 * and backslashes go to Go as they are, and Docker doesn't know where brackets end: a * inside
 * them becomes Go's [^/]*. A pattern matches only the path itself: the folder walk is what
 * carries a match down to what is inside.
 */

/** Whether a pattern matches a path. The path is relative to the build context and uses /. */
export type DockerMatcher = (path: string) => boolean;

type MatchType = 'exact' | 'prefix' | 'suffix' | 'regexp';

// What makes Docker read a pattern as a regular expression.
const WILD = /[*?[\]\\]/u;
// Go's . : any character but a newline.
const GO_ANY = '[^\\n]';
// A Go repeat: {n}, {n,} or {n,m}, with no leading zeros. Go reads any other brace as itself.
const GO_REPEAT = '\\{(?:0|[1-9]\\d*)(?:,(?:0|[1-9]\\d*)?)?\\}';
// The pieces Docker builds its expression from: ** (and the slash after it), a repeat, a backslash
// and the character after it, brackets and what is in them, or a character.
const PIECE = new RegExp(String.raw`\*\*/?|${GO_REPEAT}|\\.|\[\^?(?:\\.|[^\\\]])+\]|.`, 'gsu');
// The pieces inside brackets: a backslash and the character after it, the start of Go's
// [:alpha:], or a character.
const CLASS_PIECE = /\\.|\[:|./gsu;
// What a JavaScript regular expression needs escaped to read as itself; inside brackets, - too.
const JS_SPECIAL = '^$\\.*+?()[]{}|/';
const JS_CLASS_SPECIAL = `${JS_SPECIAL}-`;

/**
 * A matcher for a pattern as readDockerignore returns it, or undefined where Go gives the pattern
 * a meaning policywatch doesn't follow: a repeat such as {2}; a backslash before a letter, a digit
 * or a non-ASCII character; a * or ? or [: inside brackets; or a range that runs backwards. Go
 * refuses some of these, and Docker then fails the build.
 */
export function compileDockerPattern(pattern: string): DockerMatcher | undefined {
  switch (matchType(pattern)) {
    case 'exact':
      return (path) => path === pattern;
    case 'prefix':
      return prefixMatcher(pattern.slice(0, -2));
    case 'suffix':
      return suffixMatcher(pattern.slice(2));
    case 'regexp':
      return regexpMatcher(pattern);
  }
}

function matchType(pattern: string): MatchType {
  if (pattern.startsWith('**') && !WILD.test(pattern.slice(2))) {
    return 'suffix';
  }
  if (pattern.endsWith('**') && !WILD.test(pattern.slice(0, -2))) {
    return 'prefix';
  }
  return WILD.test(pattern) ? 'regexp' : 'exact';
}

function prefixMatcher(prefix: string): DockerMatcher {
  return (path) => path.startsWith(prefix);
}

function suffixMatcher(suffix: string): DockerMatcher {
  // **/.claude also matches .claude at the top of the context.
  return (path) => path.endsWith(suffix) || (suffix.startsWith('/') && path === suffix.slice(1));
}

function regexpMatcher(pattern: string): DockerMatcher | undefined {
  let source = '';
  for (const { 0: piece, index } of pattern.matchAll(PIECE)) {
    const text = regexpText(piece, index + piece.length === pattern.length);
    if (text === undefined) {
      return undefined;
    }
    source += text;
  }
  const regexp = compileRegExp(`^${source}$`);
  return regexp === undefined ? undefined : (path) => regexp.test(path);
}

function compileRegExp(source: string): RegExp | undefined {
  try {
    return new RegExp(source, 'u');
  } catch (error) {
    // The only expression written here that JavaScript refuses is a range that runs backwards,
    // such as [z-a], and Go refuses it too.
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/** One piece of the pattern, written as JavaScript for what it means to Go in Docker's expression. */
function regexpText(piece: string, last: boolean): string | undefined {
  if (piece.startsWith('**')) {
    return last ? `${GO_ANY}*` : `(?:${GO_ANY}*/)?`;
  }
  if (piece === '*') {
    return '[^/]*';
  }
  if (piece === '?') {
    return '[^/]';
  }
  if (piece === '^' || piece === '|') {
    return piece;
  }
  // The other pieces longer than one character are a repeat, a backslash and what follows it,
  // and brackets.
  if (piece.length > 1 && piece.startsWith('{')) {
    return undefined;
  }
  if (piece.length > 1 && piece.startsWith('\\')) {
    return escapedText(piece.slice(1), JS_SPECIAL);
  }
  if (piece.length > 1 && piece.startsWith('[')) {
    return classText(piece);
  }
  return literalText(piece, JS_SPECIAL);
}

/** Brackets, whose pieces Docker passes on to Go as they are. */
function classText(piece: string): string | undefined {
  const negated = piece.startsWith('[^');
  let text = negated ? '[^' : '[';
  for (const [item] of piece.slice(negated ? 2 : 1, -1).matchAll(CLASS_PIECE)) {
    const itemText = classItemText(item);
    if (itemText === undefined) {
      return undefined;
    }
    text += itemText;
  }
  return `${text}]`;
}

function classItemText(item: string): string | undefined {
  if (item === '*' || item === '?' || item === '[:') {
    return undefined;
  }
  if (item === '-') {
    // A range, to Go as to JavaScript.
    return item;
  }
  if (item.length > 1 && item.startsWith('\\')) {
    return escapedText(item.slice(1), JS_CLASS_SPECIAL);
  }
  return literalText(item, JS_CLASS_SPECIAL);
}

/** The character after a backslash: to Go, the character itself only if it is ASCII punctuation. */
function escapedText(char: string, special: string): string | undefined {
  const punctuation = /^[\0-\x7f]$/u.test(char) && !/^[A-Za-z0-9]$/u.test(char);
  return punctuation ? literalText(char, special) : undefined;
}

function literalText(char: string, special: string): string {
  return special.includes(char) ? `\\${char}` : char;
}
