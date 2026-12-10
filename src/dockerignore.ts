import path from 'node:path';
import { PolicywatchError } from './baseline.js';

/** A line of a .dockerignore that Docker would refuse to build with. */
export class DockerignoreError extends PolicywatchError {}

/** One pattern of a .dockerignore. An exception (`!`) puts back what earlier patterns left out. */
export interface DockerignorePattern {
  readonly pattern: string;
  readonly exception: boolean;
}

// The characters Go's strings.TrimSpace removes. Unlike String.prototype.trim, not a byte order mark.
const GO_SPACE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const EDGE_SPACE = new RegExp(`^${GO_SPACE}+|${GO_SPACE}+$`, 'g');

/**
 * The patterns in a .dockerignore's text, read in Docker's two passes. First each line, as
 * ignorefile.ReadAll reads it: the file's byte order mark is dropped, a line that starts with `#`
 * is a comment, lines are trimmed and blank ones skipped, and the path after any `!` is cleaned,
 * with no leading slash. Then each pattern, as patternmatcher.New checks it. Throws a
 * DockerignoreError naming the first line Docker would refuse; never quotes the file.
 */
export function readDockerignore(text: string): DockerignorePattern[] {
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
    const pattern = checkPattern(readLine(trimmed));
    if (pattern === undefined) {
      throw new DockerignoreError(`line ${index + 1} is not a pattern Docker accepts, so Docker would refuse to build`);
    }
    return [pattern];
  });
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
function checkPattern(line: string): DockerignorePattern | undefined {
  const cleaned = clean(line);
  const exception = cleaned.startsWith('!');
  const pattern = exception ? cleaned.slice(1) : cleaned;
  return pattern !== '' && isGoGlob(pattern) ? { pattern, exception } : undefined;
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
