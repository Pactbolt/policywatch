import { Minimatch } from 'minimatch';
import { messageOf, PolicywatchError } from './baseline.js';

/** A rule npm can't use, so npm would fail to pack. */
export class NpmignoreError extends PolicywatchError {}

/** One rule of an ignore file npm reads, and the line it is on. */
export interface NpmignoreRule {
  readonly line: number;
  readonly matcher: Minimatch;
}

// The options npm's ignore-walk reads every rule with. flipNegate: a ! rule matches what it names.
const OPTIONS = { matchBase: true, dot: true, flipNegate: true, nocase: true };

/** The rules of an .npmignore or .gitignore, read as npm 11's ignore-walk reads them. */
export function readNpmignore(text: string): NpmignoreRule[] {
  return text.split(/\r?\n/u).flatMap((raw, index) => {
    // Unlike git, ignore-walk trims every kind of space, escaped or not.
    const pattern = raw.trim();
    return pattern === '' || pattern.startsWith('#') ? [] : [{ line: index + 1, matcher: compile(pattern, index + 1) }];
  });
}

/** `pattern` as ignore-walk builds it; npm fails on a rule minimatch can't build, such as one too long. */
function compile(pattern: string, line: number): Minimatch {
  try {
    return new Minimatch(pattern, OPTIONS);
  } catch (error) {
    throw new NpmignoreError(`line ${line} is a rule npm can't read (${messageOf(error)}), so npm would fail to pack`, {
      cause: error,
    });
  }
}
