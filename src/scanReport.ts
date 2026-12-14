import { escapeForTerminal } from './diff.js';
import type { GitExposure } from './git.js';
import type { FileScan } from './scan.js';
import { secretKinds } from './secrets.js';
import type { SecretFinding } from './settingsSecrets.js';

/** A file the scan found, so git, a Docker build and npm were asked about it. */
type FoundScan = Exclude<FileScan, { result: 'missing' }>;

/**
 * The scan's results as text, a file at a time, in the order scanned, each
 * followed by what git, a Docker build and npm would do with it when that's
 * worth acting on. Never a secret: a rule is named by its list and position,
 * counted from 1, and an env entry by its name, unless the name itself looks
 * like a secret. Paths, names and reasons are escaped, so they can't act on the
 * terminal.
 */
export function formatScan(scans: readonly FileScan[]): string {
  return scans
    .flatMap((scan) => [...fileLines(scan), ...(scan.result === 'missing' ? [] : [...gitLines(scan), ...dockerLines(scan), ...npmLines(scan)])])
    .join('\n');
}

/**
 * Whether the scan fails the command, so a script notices: a possible secret,
 * a file that couldn't be checked, or one that git, Docker's ignore files or
 * npm's rules couldn't answer about. What they say about a file is advice, and
 * doesn't fail it.
 */
export function scanFailed(scans: readonly FileScan[]): boolean {
  return scans.some(fileFailed);
}

function fileFailed(scan: FileScan): boolean {
  switch (scan.result) {
    case 'missing':
      return false;
    case 'unchecked':
      return true;
    case 'checked':
      return scan.findings.length > 0 || typeof scan.git !== 'string' || 'error' in scan.docker || 'error' in scan.npm;
  }
}

/**
 * What git says about a file, indented under it. Git's answer is shown for the
 * local file, which Claude Code means to stay on this machine, whenever it could
 * leave; for the shared file, only when it holds possible secrets.
 */
function gitLines(scan: FoundScan): string[] {
  if (typeof scan.git !== 'string') {
    return problemLines("Couldn't ask git", scan.git.error);
  }
  const hasSecrets = holdsSecrets(scan);
  const risk = gitRisk(scan.git);
  if (risk === undefined || (scan.shared && !hasSecrets)) {
    return [];
  }
  return [`  ${[risk, ...gitAdvice(scan.git, scan.shared, hasSecrets)].join(' ')}`];
}

/** How git could carry the file off this machine, if it could. */
function gitRisk(git: GitExposure): string | undefined {
  switch (git) {
    case 'tracked':
      return 'Tracked by git, so a push sends it.';
    case 'not ignored':
      return "Not ignored by git, so 'git add .' would pick it up.";
    case 'ignored on this machine only':
      return 'Ignored by git on this machine only.';
    case 'ignored by the repository':
    case 'no repository':
      return undefined;
  }
}

function gitAdvice(git: GitExposure, shared: boolean, hasSecrets: boolean): string[] {
  if (git === 'tracked' && hasSecrets) {
    return ['If it has been pushed, treat these secrets as leaked.'];
  }
  if (shared) {
    return [];
  }
  return [git === 'tracked' ? 'Claude Code means this file to stay on this machine.' : "Add it to the repository's .gitignore."];
}

/** Whether a Docker build would send the file, indented under it, shown as git's answer is. */
function dockerLines(scan: FoundScan): string[] {
  if ('error' in scan.docker) {
    return problemLines("Couldn't tell whether Docker sends it", scan.docker.error);
  }
  if (scan.docker.result !== 'sent') {
    return [];
  }
  const files = scan.docker.ignoreFiles.map(escapeForTerminal);
  const one = files.length === 1;
  return exposureLines(
    scan,
    `In the Docker build context, as ${spokenList(files)} ${one ? "doesn't" : "don't"} leave it out.`,
    one ? 'Add it there.' : 'Add it to each.',
  );
}

/** Whether npm would publish the file, indented under it, shown as git's answer is. */
function npmLines(scan: FoundScan): string[] {
  if ('error' in scan.npm) {
    return problemLines("Couldn't tell whether npm packs it", scan.npm.error);
  }
  if (scan.npm.result !== 'packed') {
    return [];
  }
  return exposureLines(scan, "Packed by npm, so 'npm publish' would publish it.", `Leave it out with .npmignore or package.json's "files".`);
}

/** How a file could leave, indented under it: for the local file always, with the fix; for the shared file only with possible secrets. */
function exposureLines(scan: FoundScan, risk: string, fix: string): string[] {
  if (scan.shared) {
    return holdsSecrets(scan) ? [`  ${risk}`] : [];
  }
  return [`  ${risk} ${fix}`];
}

/** Why something couldn't be told about a file, indented under it. Each line of `why` is escaped on its own, so the breaks stay. */
function problemLines(what: string, why: string): string[] {
  const [first = '', ...rest] = why.split('\n').map(escapeForTerminal);
  return [`⚠ ${what}: ${first}`, ...rest].map((line) => `  ${line}`);
}

function holdsSecrets(scan: FoundScan): boolean {
  return scan.result === 'checked' && scan.findings.length > 0;
}

/** `items` as said aloud: "a", "a and b", "a, b and c". */
function spokenList(items: readonly string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function fileLines(scan: FileScan): string[] {
  const file = escapeForTerminal(scan.file);
  switch (scan.result) {
    case 'missing':
      return [`No file at ${file}`];
    case 'unchecked': {
      // A reason may run over several lines. Each is escaped on its own, so the breaks stay.
      const [first = '', ...rest] = scan.reason.split('\n').map(escapeForTerminal);
      return [`⚠ Could not check ${file}: ${first}`, ...rest];
    }
    case 'checked':
      if (scan.findings.length === 0) {
        return [`✔ No secrets found in ${file}`];
      }
      return [`✖ Possible secrets in ${file}:`, ...scan.findings.map((finding) => `- ${place(finding)}: ${finding.kinds.join(', ')}`)];
  }
}

function place(finding: SecretFinding): string {
  if (finding.field !== 'env') {
    return `Rule ${finding.index + 1} in '${finding.field}'`;
  }
  // A name that looks like a secret may be one, pasted into the wrong place.
  if (secretKinds(finding.name).length > 0) {
    return "An entry in 'env' whose name looks like a secret";
  }
  return `Entry ${escapeForTerminal(JSON.stringify(finding.name))} in 'env'`;
}
