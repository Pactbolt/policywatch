import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissingFile, messageOf, PolicywatchError } from './baseline.js';
import { DockerignoreError, dockerignoreLeavesOut, readDockerignore, type DockerignorePattern } from './dockerignore.js';

/** Whether a Docker build of the project's top folder would send a file to the builder. */
export type DockerExposure =
  /** No Dockerfile, compose file or .dockerignore at the top, so the project is likely no build context. */
  | { result: 'no docker' }
  /** Every ignore file a build here would use leaves it out. */
  | { result: 'left out' }
  /**
   * A build using any of these ignore files sends it, in the order of the Dockerfiles that use them;
   * .dockerignore is named even when there is none.
   */
  | { result: 'sent'; ignoreFiles: string[] };

/** Docker's ignore files couldn't be read or followed, so the answer is unknown. */
export class DockerCheckError extends PolicywatchError {}

const DOCKERIGNORE = '.dockerignore';
// Names of Dockerfiles, apart from a Dockerfile's own ignore file, such as Dockerfile.dockerignore.
const DOCKERFILE = /^(?:Dockerfile|.+\.Dockerfile|Dockerfile\..+)$/u;
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

/**
 * Whether a Docker build of the project's top folder would send `file`, a path inside the project.
 * Only a project with a sign of Docker at its top is checked; a Dockerfile is never read. Throws a
 * DockerCheckError when an ignore file can't be read or followed, or the top can't be listed.
 */
export async function dockerExposure(project: string, file: string): Promise<DockerExposure> {
  const names = await topFiles(project);
  if (!names.some(isDockerSign)) {
    return { result: 'no docker' };
  }
  const contextPath = path.relative(project, file).split(path.sep).join('/');
  const used = await ignoreFilesUsed(project, names.filter(isDockerfile).sort());
  const sending = [...used]
    .filter(([name, patterns]) => !naming(name, () => dockerignoreLeavesOut(patterns, contextPath)))
    .map(([name]) => name);
  return sending.length === 0 ? { result: 'left out' } : { result: 'sent', ignoreFiles: sending };
}

/**
 * The ignore files builds here use, each read once: a Dockerfile's own `<name>.dockerignore`, which
 * replaces .dockerignore for builds with it, else .dockerignore, which builds use too when there is
 * no Dockerfile at the top.
 */
async function ignoreFilesUsed(project: string, dockerfiles: readonly string[]): Promise<Map<string, DockerignorePattern[]>> {
  const used = new Map<string, DockerignorePattern[]>();
  const useDockerignore = async (): Promise<void> => {
    if (!used.has(DOCKERIGNORE)) {
      used.set(DOCKERIGNORE, (await readIgnoreFile(project, DOCKERIGNORE)) ?? []);
    }
  };
  for (const dockerfile of dockerfiles) {
    const own = `${dockerfile}${DOCKERIGNORE}`;
    const patterns = await readIgnoreFile(project, own);
    if (patterns === undefined) {
      await useDockerignore();
    } else {
      used.set(own, patterns);
    }
  }
  if (dockerfiles.length === 0) {
    await useDockerignore();
  }
  return used;
}

/** The names at the project's top that aren't folders. */
async function topFiles(project: string): Promise<string[]> {
  try {
    const entries = await readdir(project, { withFileTypes: true });
    return entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    throw new DockerCheckError(`Could not list the project's folder: ${messageOf(error)}`, { cause: error });
  }
}

function isDockerfile(name: string): boolean {
  return DOCKERFILE.test(name) && !name.endsWith(DOCKERIGNORE);
}

function isDockerSign(name: string): boolean {
  return isDockerfile(name) || COMPOSE_FILES.includes(name) || name === DOCKERIGNORE;
}

/** An ignore file's patterns, or undefined if there is none: Docker takes a folder in its place for none. */
async function readIgnoreFile(project: string, name: string): Promise<DockerignorePattern[] | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(project, name), 'utf8');
  } catch (error) {
    if (isMissingFile(error) || isFolder(error)) {
      return undefined;
    }
    throw new DockerCheckError(`${name} could not be read: ${messageOf(error)}`, { cause: error });
  }
  return naming(name, () => readDockerignore(text));
}

function isFolder(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EISDIR';
}

/** `run()`, with a DockerignoreError made a DockerCheckError that names the ignore file. */
function naming<T>(name: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof DockerignoreError) {
      throw new DockerCheckError(`${name} ${error.message}`, { cause: error });
    }
    throw error;
  }
}
