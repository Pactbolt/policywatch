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
  /** A build using any of these ignore files sends it; .dockerignore is named even when there is none. */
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
  const patterns = (await readIgnoreFile(project, DOCKERIGNORE)) ?? [];
  const contextPath = path.relative(project, file).split(path.sep).join('/');
  const leftOut = naming(DOCKERIGNORE, () => dockerignoreLeavesOut(patterns, contextPath));
  return leftOut ? { result: 'left out' } : { result: 'sent', ignoreFiles: [DOCKERIGNORE] };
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

function isDockerSign(name: string): boolean {
  return (DOCKERFILE.test(name) && !name.endsWith(DOCKERIGNORE)) || COMPOSE_FILES.includes(name) || name === DOCKERIGNORE;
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
