import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { getPathComparisonKey } from "./path-utils.js";

const fileMutationQueues = new Map<string, Promise<void>>();
let registrationQueue = Promise.resolve();

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    ((error as { code?: unknown }).code === "ENOENT" || (error as { code?: unknown }).code === "ENOTDIR")
  );
}

async function getMutationQueueKey(filePath: string): Promise<string> {
  const resolvedPath = resolve(filePath);
  try {
    return getPathComparisonKey(await realpath(resolvedPath));
  } catch (error) {
    if (isMissingPathError(error)) {
      return getPathComparisonKey(resolvedPath);
    }
    throw error;
  }
}

/** Serialize file mutation operations targeting a single path. */
export async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  return withFileMutationQueues([filePath], fn);
}

/**
 * Serialize a mutation against every candidate path spelling so symlinks, casing variants,
 * and fallback spellings targeting the same underlying file execute strictly in order.
 */
export async function withFileMutationQueues<T>(filePaths: readonly string[], fn: () => Promise<T>): Promise<T> {
  const registration = registrationQueue.then(async () => {
    const [written, ...others] = filePaths;
    const keys = [
      ...new Set(
        await Promise.all([
          getMutationQueueKey(written),
          ...others.map((filePath) =>
            getMutationQueueKey(filePath).catch(() => getPathComparisonKey(resolve(filePath))),
          ),
        ]),
      ),
    ];
    const currentQueues = keys.map((key) => fileMutationQueues.get(key) ?? Promise.resolve());

    let releaseNext!: () => void;
    const nextQueue = new Promise<void>((resolveQueue) => {
      releaseNext = resolveQueue;
    });
    const currentQueue = Promise.all(currentQueues);
    const chainedQueue = currentQueue.then(() => nextQueue);
    for (const key of keys) {
      fileMutationQueues.set(key, chainedQueue);
    }

    return { keys, currentQueue, chainedQueue, releaseNext };
  });

  registrationQueue = registration.then(
    () => undefined,
    () => undefined,
  );

  const { keys, currentQueue, chainedQueue, releaseNext } = await registration;
  await currentQueue;
  try {
    return await fn();
  } finally {
    releaseNext();
    for (const key of keys) {
      if (fileMutationQueues.get(key) === chainedQueue) {
        fileMutationQueues.delete(key);
      }
    }
  }
}
