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
 * the path, | as "or" and {2} as a repeat, and a ** inside it stands for whole folders. A pattern
 * matches only the path itself: the folder walk is what carries a match down to what is inside.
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
// The pieces Docker builds its expression from: ** (and the slash after it), a repeat, a character.
const PIECE = new RegExp(`\\*\\*/?|${GO_REPEAT}|.`, 'gsu');
// What a JavaScript regular expression needs escaped to read as itself.
const JS_SPECIAL = '^$\\.*+?()[]{}|/';

/**
 * A matcher for a pattern as readDockerignore returns it, or undefined where Go gives the pattern
 * a meaning policywatch doesn't follow yet: a repeat such as {2}, brackets, or a backslash.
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
  const regexp = new RegExp(`^${source}$`, 'u');
  return (path) => regexp.test(path);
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
  const repeat = piece.length > 1 && piece.startsWith('{');
  if (repeat || piece === '[' || piece === ']' || piece === '\\') {
    return undefined;
  }
  return JS_SPECIAL.includes(piece) ? `\\${piece}` : piece;
}
