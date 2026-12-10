import path from 'node:path';
import { PolicywatchError } from './baseline.js';
import { compileDockerPattern } from './dockerPattern.js';

/** A line of a .dockerignore that Docker would refuse to build with, or that policywatch can't follow. */
export class DockerignoreError extends PolicywatchError {}

/** One pattern of a .dockerignore. An exception (`!`) puts back what earlier patterns left out. */
export interface DockerignorePattern {
  readonly pattern: string;
  readonly exception: boolean;
  /** The line of the .dockerignore it is on. */
  readonly line: number;
}

// The characters Go's strings.TrimSpace removes. Unlike String.prototype.trim, not a byte order mark.
const GO_SPACE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const EDGE_SPACE = new RegExp(`^${GO_SPACE}+|${GO_SPACE}+$`, 'g');
// What the header that carries the patterns can't hold, and what makes Docker percent-encode them.
const ASCII_CONTROL = /[\0-\x1f\x7f]/u;
const NON_ASCII = /[^\0-\x7f]/u;

/** A line as ignorefile.ReadAll leaves it, and its number in the file. */
interface ReadLine {
  readonly number: number;
  readonly text: string;
}

/**
 * The patterns in a .dockerignore's text, read in Docker's two passes. First each line, as
 * ignorefile.ReadAll reads it: the file's byte order mark is dropped, a line that starts with `#`
 * is a comment, lines are trimmed and blank ones skipped, and the path after any `!` is cleaned,
 * with no leading slash. Then each pattern, as patternmatcher.New checks it. Docker then sends
 * the lines in a header, which can't hold a control character such as a tab, unless one line has a
 * non-ASCII character and Docker percent-encodes them all. Throws a DockerignoreError naming the
 * first line Docker would refuse; never quotes the file.
 */
export function readDockerignore(text: string): DockerignorePattern[] {
  const lines = readLines(text);
  const patterns = lines.map((line) => checkPattern(line) ?? refuse(line, 'is not a pattern Docker accepts'));
  const encoded = lines.some((line) => NON_ASCII.test(line.text));
  const unsendable = encoded ? undefined : lines.find((line) => ASCII_CONTROL.test(line.text));
  if (unsendable !== undefined) {
    refuse(unsendable, 'has a control character such as a tab inside it');
  }
  return patterns;
}

function readLines(text: string): ReadLine[] {
  return text.split('\n').flatMap((rawLine, index) => {
    // A Windows line ending's \r goes with the trimming.
    const line = index === 0 ? rawLine.replace(/^\u{feff}/u, '') : rawLine;
    if (line.startsWith('#')) {
      return [];
    }
    const trimmed = trimSpace(line);
    if (trimmed === '') {
      return [];
    }
    return [{ number: index + 1, text: readLine(trimmed) }];
  });
}

function refuse(line: ReadLine, problem: string): never {
  throw new DockerignoreError(`line ${line.number} ${problem}, so Docker would refuse to build`);
}

function trimSpace(text: string): string {
  return text.replace(EDGE_SPACE, '');
}

/** A trimmed line as ignorefile.ReadAll leaves it. */
function readLine(line: string): string {
  const exception = line.startsWith('!');
  let pattern = exception ? trimSpace(line.slice(1)) : line;
  if (pattern !== '') {
    pattern = clean(pattern);
    if (pattern.length > 1 && pattern.startsWith('/')) {
      pattern = pattern.slice(1);
    }
  }
  return exception ? `!${pattern}` : pattern;
}

/** What patternmatcher.New makes of a line, which it cleans again; undefined if it refuses it. */
function checkPattern(line: ReadLine): DockerignorePattern | undefined {
  const cleaned = clean(line.text);
  const exception = cleaned.startsWith('!');
  const pattern = exception ? cleaned.slice(1) : cleaned;
  return pattern !== '' && isGoGlob(pattern) ? { pattern, exception, line: line.number } : undefined;
}

/** A path cleaned as Go's filepath.Clean cleans it on Unix: like posix normalize, with no trailing slash. */
function clean(text: string): string {
  const normal = path.posix.normalize(text);
  return normal.length > 1 && normal.endsWith('/') ? normal.slice(0, -1) : normal;
}

/**
 * Whether Go's filepath.Match accepts a pattern: a `\` must escape something, and a `[` class must
 * close after at least one character or range, none of them starting with `-` or `]`.
 */
function isGoGlob(pattern: string): boolean {
  const chars = Array.from(pattern);
  let index = 0;
  while (index < chars.length) {
    if (chars[index] === '\\') {
      if (index + 1 === chars.length) {
        return false;
      }
      index += 2;
    } else if (chars[index] === '[') {
      const end = classEnd(chars, index + 1);
      if (end === undefined) {
        return false;
      }
      index = end;
    } else {
      index += 1;
    }
  }
  return true;
}

/** Where a class whose `[` came just before `start` ends, or undefined if Go refuses it. */
function classEnd(chars: readonly string[], start: number): number | undefined {
  let index: number | undefined = chars[start] === '^' ? start + 1 : start;
  for (let items = 0; ; items += 1) {
    if (chars[index] === ']' && items > 0) {
      return index + 1;
    }
    index = afterClassChar(chars, index);
    if (index !== undefined && chars[index] === '-') {
      index = afterClassChar(chars, index + 1);
    }
    if (index === undefined) {
      return undefined;
    }
  }
}

/**
 * The index after one character of a class, as Go's getEsc reads it, or undefined if Go refuses
 * it. A character with nothing after it leaves the class open, which the caller refuses.
 */
function afterClassChar(chars: readonly string[], index: number): number | undefined {
  if (index >= chars.length || chars[index] === '-' || chars[index] === ']') {
    return undefined;
  }
  return chars[index] === '\\' ? index + 2 : index + 1;
}

/**
 * Whether a .dockerignore's patterns leave a path in the build context out, as BuildKit decides
 * it: folder by folder from the top, each pattern's match on a folder carrying down to what is
 * inside it. A pattern Docker skips (an include once the path is already out, an exception while
 * it is still in) carries nothing. The path uses /. Throws a DockerignoreError naming the first
 * line Docker would match whose pattern policywatch can't follow.
 */
export function dockerignoreLeavesOut(patterns: readonly DockerignorePattern[], contextPath: string): boolean {
  const names = contextPath.split('/');
  let step = { leftOut: false, matched: patterns.map(() => false) };
  for (let depth = 1; depth <= names.length; depth += 1) {
    step = matchUsingParentResults(patterns, names.slice(0, depth).join('/'), step.matched);
  }
  return step.leftOut;
}

/** One step of the walk, as patternmatcher's MatchesUsingParentResults takes it. */
function matchUsingParentResults(
  patterns: readonly DockerignorePattern[],
  contextPath: string,
  parentMatched: readonly boolean[],
): { leftOut: boolean; matched: boolean[] } {
  let leftOut = false;
  const matched: boolean[] = [];
  for (const [index, pattern] of patterns.entries()) {
    const evaluated = pattern.exception === leftOut;
    const match = parentMatched[index] === true || (evaluated && patternMatches(pattern, contextPath));
    if (match) {
      leftOut = !pattern.exception;
    }
    matched.push(match);
  }
  return { leftOut, matched };
}

function patternMatches(pattern: DockerignorePattern, contextPath: string): boolean {
  const matcher = compileDockerPattern(pattern.pattern);
  if (matcher === undefined) {
    throw new DockerignoreError(
      `line ${pattern.line} uses a pattern policywatch can't follow, so it can't tell what Docker sends`,
    );
  }
  return matcher(contextPath);
}
