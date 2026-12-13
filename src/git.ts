import { spawn } from 'node:child_process';
import path from 'node:path';
import { PolicywatchError } from './baseline.js';

/** How git could carry a file off this machine. */
export type GitExposure =
  /** Not in a git working tree, so git won't send it anywhere. */
  | 'no repository'
  /** Committed or staged, so a push sends it. */
  | 'tracked'
  /** By a .gitignore the repository tracks, so every copy of it ignores the file. */
  | 'ignored by the repository'
  /**
   * Only by .git/info/exclude, the user's own ignore file or an untracked
   * .gitignore, so another copy of the repository, or another machine, may not.
   */
  | 'ignored on this machine only'
  /** `git add .` would pick it up. */
  | 'not ignored';

/** git couldn't be run, or failed in a way that leaves the answer unknown. */
export class GitCheckError extends PolicywatchError {}

// git's message, in English, when no folder above the file holds a repository.
const NO_REPOSITORY = 'not a git repository (or any';

/** Whether git could carry `file` off this machine, asking the repository it is in, if any. */
export async function gitExposure(file: string, env: NodeJS.ProcessEnv = process.env): Promise<GitExposure> {
  const cwd = path.dirname(file);
  const name = path.basename(file);
  const listed = await runGit(cwd, env, ['ls-files', '-z', '--', `:(literal)${name}`]);
  if (listed.code === 128 && listed.stderr.includes(NO_REPOSITORY)) {
    return 'no repository';
  }
  if (succeeded(listed, 'ls-files').stdout !== '') {
    return 'tracked';
  }
  const checked = succeeded(await runGit(cwd, env, ['check-ignore', '--stdin', '-z', '-v'], `${name}\0`), 'check-ignore', [0, 1]);
  // git names the last pattern that matched, even one starting with !, which takes the file back out.
  const [source = '', , pattern = ''] = checked.stdout.split('\0');
  if (pattern === '' || pattern.startsWith('!')) {
    return 'not ignored';
  }
  // git names a .gitignore from the top of the repository. Whatever the ignore file, it is in
  // every copy of the repository only if the repository tracks it.
  const sourceListed = await runGit(cwd, env, ['ls-files', '-z', '--', `:(top,literal)${source}`]);
  return succeeded(sourceListed, 'ls-files').stdout !== '' ? 'ignored by the repository' : 'ignored on this machine only';
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs git without a shell. The repository's fsmonitor program is turned off,
 * since a repository's own config could make even these commands run it, and
 * messages are in English, so they can be recognised. git is given `input` to
 * read, if any; otherwise it reads nothing from policywatch, so a git that exits
 * at once, as it does where there's no repository, has no pipe to break.
 */
function runGit(cwd: string, env: NodeJS.ProcessEnv, args: string[], input?: string): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd,
      env: { ...env, LC_ALL: 'C' },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const output = { stdout: '', stderr: '' };
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (output.stdout += chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (output.stderr += chunk));
    child.on('error', (error) => reject(new GitCheckError(`Could not run git: ${error.message}`, { cause: error })));
    child.on('close', (code, signal) => {
      if (code === null) {
        reject(new GitCheckError(`git was stopped by ${signal}`));
      } else {
        resolve({ code, ...output });
      }
    });
    child.stdin
      ?.on('error', (error: NodeJS.ErrnoException) => {
        // git can exit before reading its input, but only by failing, and then its exit code and message say why.
        if (error.code !== 'EPIPE') {
          reject(new GitCheckError(`Could not give git its input: ${error.message}`, { cause: error }));
        }
      })
      .end(input);
  });
}

/** `result`, if git exited with one of `codes`; otherwise an error with git's message. */
function succeeded(result: GitResult, command: string, codes: readonly number[] = [0]): GitResult {
  if (!codes.includes(result.code)) {
    throw new GitCheckError(`git ${command} failed: ${result.stderr.trim()}`);
  }
  return result;
}
