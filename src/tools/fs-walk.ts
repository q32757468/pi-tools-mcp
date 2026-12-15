import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import ignoreModule from "ignore";
import { findExecutableOnPath } from "./fs-path-bin.js";

type IgnoreInstance = ReturnType<typeof ignoreModule>;
const createIgnore =
  (ignoreModule as unknown as { default?: typeof ignoreModule }).default ?? ignoreModule;

export { findExecutableOnPath };

/** Run an external CLI tool and collect stdout/stderr while respecting AbortSignal. */
export function runSystemCli(
  command: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Operation aborted"));
      return;
    }

    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill("SIGKILL");
      reject(new Error("Operation aborted"));
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        exitCode: code,
      });
    });
  });
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  return path.relative(rootDir, targetPath).split(path.sep).join("/");
}

/**
 * Walk a directory tree honoring `.gitignore` rules (respecting nested git repository
 * boundaries and skipping `.git` metadata directories).
 */
export async function* walkProjectFiles(
  rootDir: string,
  options?: {
    signal?: AbortSignal;
    includeDirs?: boolean;
  },
): AsyncGenerator<{ absolutePath: string; relativePath: string; isDirectory: boolean }> {
  interface StackEntry {
    dir: string;
    ignoreChain: Array<{ baseDir: string; ig: IgnoreInstance }>;
  }

  const loadDirIgnore = (dir: string): IgnoreInstance | undefined => {
    const gitignorePath = path.join(dir, ".gitignore");
    if (!existsSync(gitignorePath)) return undefined;
    try {
      const content = readFileSync(gitignorePath, "utf-8");
      const ig = createIgnore();
      ig.add(content);
      return ig;
    } catch {
      return undefined;
    }
  };

  const isIgnored = (
    absPath: string,
    isDir: boolean,
    chain: Array<{ baseDir: string; ig: IgnoreInstance }>,
  ): boolean => {
    for (const layer of chain) {
      const rel = toPosixRelative(layer.baseDir, absPath);
      if (!rel || rel.startsWith("..")) continue;
      const checkPath = isDir ? `${rel}/` : rel;
      if (layer.ig.ignores(checkPath)) {
        return true;
      }
    }
    return false;
  };

  const rootIg = loadDirIgnore(rootDir);
  const stack: StackEntry[] = [
    {
      dir: rootDir,
      ignoreChain: rootIg ? [{ baseDir: rootDir, ig: rootIg }] : [],
    },
  ];

  while (stack.length > 0) {
    if (options?.signal?.aborted) {
      throw new Error("Operation aborted");
    }

    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    const childDirs: StackEntry[] = [];
    for (const entry of entries) {
      if (entry.name === ".git") {
        continue;
      }
      const absPath = path.join(current.dir, entry.name);
      const isDir = entry.isDirectory();
      if (isIgnored(absPath, isDir, current.ignoreChain)) {
        continue;
      }

      const relPath = toPosixRelative(rootDir, absPath);
      if (isDir) {
        if (options?.includeDirs) {
          yield { absolutePath: absPath, relativePath: relPath, isDirectory: true };
        }
        const isNestedRepo = existsSync(path.join(absPath, ".git"));
        const subIg = loadDirIgnore(absPath);
        const baseChain = isNestedRepo ? [] : current.ignoreChain;
        childDirs.push({
          dir: absPath,
          ignoreChain: subIg ? [...baseChain, { baseDir: absPath, ig: subIg }] : baseChain,
        });
      } else if (entry.isFile()) {
        yield { absolutePath: absPath, relativePath: relPath, isDirectory: false };
      }
    }

    for (let i = childDirs.length - 1; i >= 0; i--) {
      stack.push(childDirs[i]);
    }
  }
}
