import { Minimatch } from 'minimatch';
import { messageOf, PolicywatchError } from './baseline.js';

/** A rule npm can't use, so npm would fail to pack. */
export class NpmignoreError extends PolicywatchError {
  /** The rule, when npm can't match it: such a rule is only found by matching it. */
  readonly rule: NpmignoreRule | undefined;

  constructor(message: string, options?: ErrorOptions & { readonly rule?: NpmignoreRule }) {
    super(message, options);
    this.rule = options?.rule;
  }
}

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

/**
 * Whether npm leaves out `path`, a file named from the top of the package with / between folders,
 * given each folder's rules in the order npm applies them: `rulesIn('')` for the top folder,
 * `rulesIn('a/b')` for a/b. Walks down as npm 11's ignore-walk does: a folder is only looked into if
 * the rules above let it in, and its own rules can take back what the rules above leave out only if
 * those let in the folder itself, not just some of what is in it.
 */
export function npmignoreLeavesOut(rulesIn: (folder: string) => readonly NpmignoreRule[], path: string): boolean {
  const names = path.split('/');
  const file = names.pop() ?? path;
  let folder: Folder = { name: '', rules: rulesIn(''), exact: false, parent: undefined };
  for (const [index, name] of names.entries()) {
    // In ignore-walk's order, which matters only to which rule it fails on first.
    const asFile = filterEntry(folder, name, false);
    if (!filterEntry(folder, name, true)) {
      return true;
    }
    const exact = asFile || filterEntry(folder, `${name}/`, false);
    folder = { name, rules: rulesIn(names.slice(0, index + 1).join('/')), exact, parent: folder };
  }
  return !filterEntry(folder, file, false);
}

/** A folder on the way down, as ignore-walk's walker for it sees it. */
interface Folder {
  readonly name: string;
  readonly rules: readonly NpmignoreRule[];
  /** Whether its own rules apply to what its parents' rules leave out. */
  readonly exact: boolean;
  readonly parent: Folder | undefined;
}

/**
 * ignore-walk's filterEntry: whether `entry`, named from `folder`, is let in. `partial` asks it as a
 * folder whose contents a rule may still let in; `entryBasename` is the name first asked about,
 * when a parent is asked on a child's behalf.
 */
function filterEntry(folder: Folder, entry: string, partial: boolean, entryBasename?: string): boolean {
  let included = true;
  if (folder.parent !== undefined) {
    included = filterEntry(folder.parent, `${folder.name}/${entry}`, partial, entryBasename ?? entry);
    if (!included && !folder.exact) {
      return false;
    }
  }
  for (const rule of folder.rules) {
    const { matcher } = rule;
    // A rule can only change the answer: a ! rule only matters to what is left out, and the others to what is let in.
    if (matcher.negate !== included && matching(rule, () => matches(matcher, entry, partial, entryBasename))) {
      included = matcher.negate;
    }
  }
  return included;
}

/** The forms ignore-walk tries a rule against, in its order. */
function matches(rule: Minimatch, entry: string, partial: boolean, entryBasename: string | undefined): boolean {
  if (rule.match(`/${entry}`) || rule.match(entry)) {
    return true;
  }
  if (!partial) {
    return false;
  }
  if (rule.match(`/${entry}/`) || rule.match(`${entry}/`) || (rule.negate && (rule.match(`/${entry}`, true) || rule.match(entry, true)))) {
    return true;
  }
  // A rule of a name, or of a name and a /, also matches the folder by its own name.
  const relative = rule.globParts.some((part) => part.length <= (part.at(-1) ? 1 : 2));
  return (
    entryBasename !== undefined &&
    relative &&
    (rule.match(`/${entryBasename}/`) ||
      rule.match(`${entryBasename}/`) ||
      (rule.negate && (rule.match(`/${entryBasename}`, true) || rule.match(entryBasename, true))))
  );
}

/** `match()`; npm fails on a rule minimatch can't match, such as one whose regular expression is too large. */
function matching(rule: NpmignoreRule, match: () => boolean): boolean {
  try {
    return match();
  } catch (error) {
    // Not the message: it holds the whole regular expression.
    throw new NpmignoreError(`line ${rule.line} is a rule npm can't match, so npm would fail to pack`, { cause: error, rule });
  }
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
