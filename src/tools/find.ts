import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { Minimatch } from "minimatch";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "../types.js";
import { existing, findExisting, localEntry, lookupFailure, pathExists, readCandidates } from "../utils/path-utils.js";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, type TruncationResult } from "../utils/truncate.js";
import { findExecutableOnPath, walkProjectFiles } from "./fs-walk.js";
import { wrapToolDefinition } from "./tool-wrapper.js";

const DEFAULT_FIND_LIMIT = 1000;

export function relativizeFindResultPath(
  resultPath: string,
  searchPath: string,
  pathModule: path.PlatformPath = path,
): string {
  const hadTrailingSeparator =
    resultPath.endsWith(pathModule.sep) || (pathModule.sep === "\\" && resultPath.endsWith("/"));
  const relativePath = pathModule.isAbsolute(resultPath) ? pathModule.relative(searchPath, resultPath) : resultPath;
  const posixPath = relativePath.split(pathModule.sep).join("/");
  return hadTrailingSeparator && !posixPath.endsWith("/") ? `${posixPath}/` : posixPath;
}

export const findSchema = Type.Object({
  pattern: Type.String({
    description:
      "Glob pattern relative to the search directory, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
  }),
  path: Type.Optional(Type.String({ description: "Directory to search in (default: current directory)" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of results (default: 1000)" })),
});

export type FindToolInput = Static<typeof findSchema>;

export interface FindToolDetails {
  truncation?: TruncationResult;
  resultLimitReached?: number;
}

export interface FindOperations {
  exists: (absolutePath: string) => Promise<boolean> | boolean;
  glob: (pattern: string, cwd: string, options: { ignore: string[]; limit: number }) => Promise<string[]> | string[];
}

export interface FindToolOptions {
  operations?: FindOperations;
}

const defaultFindOperations: FindOperations = {
  exists: pathExists,
  glob: () => [],
};

function validateGlobPattern(pattern: string): void {
  let inBracket = false;
  let escaped = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && process.platform !== "win32") {
      escaped = true;
      continue;
    }
    if (ch === "[" && !inBracket) {
      inBracket = true;
    } else if (ch === "]" && inBracket) {
      inBracket = false;
    }
  }
  if (inBracket) {
    throw new Error(`error parsing glob '${pattern}': unclosed character class`);
  }
}

function createFindNodeMatcher(rawPattern: string, searchPath: string): (relPath: string, absPath: string) => boolean {
  validateGlobPattern(rawPattern);
  let effectivePattern = process.platform === "win32" ? rawPattern.replaceAll("\\", "/") : rawPattern;
  effectivePattern = effectivePattern.replace(/^(?:\.\/)+/, "");
  const isPathPattern = effectivePattern.includes("/");
  const ignoreCase = effectivePattern === effectivePattern.toLowerCase();
  const isAbsPattern = path.isAbsolute(effectivePattern);

  const matcher = new Minimatch(effectivePattern.replace(/\/\*\*$/, "/**/*"), {
    dot: true,
    noext: true,
    nocase: ignoreCase,
    matchBase: !isPathPattern,
  });

  return (relPath: string, absPath: string) => {
    const candidate = isAbsPattern ? absPath.split(path.sep).join("/") : relPath;
    if (effectivePattern === "" || effectivePattern === "**") return true;
    return matcher.match(candidate) || (!isPathPattern && matcher.match(path.posix.basename(relPath)));
  };
}

function runFindWithFd(
  fdPath: string,
  searchPath: string,
  pattern: string,
  effectiveLimit: number,
  signal?: AbortSignal,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: FindToolDetails | undefined }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Operation aborted"));
      return;
    }

    let settled = false;
    let stopChild: (() => void) | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      stopChild = undefined;
      fn();
    };
    const onAbort = () => {
      stopChild?.();
      settle(() => reject(new Error("Operation aborted")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    (async () => {
      try {
        const args: string[] = ["--color=never", "--hidden"];

        let insideGitRepo = false;
        for (let current = searchPath; ; ) {
          if (await pathExists(path.join(current, ".git"))) {
            insideGitRepo = true;
            break;
          }
          const parent = path.dirname(current);
          if (parent === current) break;
          current = parent;
        }
        if (!insideGitRepo) args.push("--no-require-git");

        let effectivePattern = process.platform === "win32" ? pattern.replaceAll("\\", "/") : pattern;
        effectivePattern = effectivePattern.replace(/^(?:\.\/)+/, "");
        const isPathPattern = effectivePattern.includes("/");
        const ignoreCase = effectivePattern === effectivePattern.toLowerCase();
        const isRelativePathPattern = isPathPattern && !path.isAbsolute(effectivePattern);

        const windowsPathMatcher =
          process.platform === "win32" && isPathPattern
            ? new Minimatch(effectivePattern.replace(/\/\*\*$/, "/**/*"), {
                dot: true,
                noext: true,
                nocase: ignoreCase,
              })
            : undefined;

        if (windowsPathMatcher) {
          args.push("--", "", searchPath);
        } else {
          args.push("--glob", "--max-results", String(effectiveLimit + 1));
          if (isPathPattern) args.push("--full-path");
          if (isRelativePathPattern) {
            const escapedRoot = searchPath.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&");
            effectivePattern = `${escapedRoot}/${effectivePattern}`;
            if (ignoreCase) args.push("--ignore-case");
          }
          args.push("--", effectivePattern, searchPath);
        }

        if (signal?.aborted) {
          settle(() => reject(new Error("Operation aborted")));
          return;
        }

        const child = spawn(fdPath, args, { stdio: ["ignore", "pipe", "pipe"] });
        const rl = createInterface({ input: child.stdout });
        let stderr = "";
        const storedResults: string[] = [];
        let resultCount = 0;
        let outputBytes = 0;
        let resultLimitReached = false;

        stopChild = () => {
          if (!child.killed) child.kill();
        };
        const cleanup = () => rl.close();

        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });

        rl.on("line", (rawLine) => {
          const line = rawLine.replace(/\r$/, "").trim();
          if (!line) return;
          const result = relativizeFindResultPath(line, searchPath);
          if (windowsPathMatcher && !windowsPathMatcher.match(isRelativePathPattern ? result : line)) return;
          if (resultCount === effectiveLimit) {
            resultLimitReached = true;
            if (windowsPathMatcher) stopChild?.();
            return;
          }
          resultCount++;
          if (outputBytes - 1 <= DEFAULT_MAX_BYTES) storedResults.push(result);
          outputBytes += Buffer.byteLength(result, "utf-8") + 1;
        });

        child.on("error", (error) => {
          cleanup();
          settle(() => reject(new Error(`Failed to run fd: ${error.message}`)));
        });

        child.on("close", (code) => {
          cleanup();
          if (signal?.aborted) {
            settle(() => reject(new Error("Operation aborted")));
            return;
          }
          if (code !== 0 && resultCount === 0) {
            const errorMsg = stderr.trim() || `fd exited with code ${code}`;
            settle(() => reject(new Error(errorMsg)));
            return;
          }
          if (resultCount === 0) {
            settle(() =>
              resolve({ content: [{ type: "text", text: "No files found matching pattern" }], details: undefined }),
            );
            return;
          }

          const truncation = {
            ...truncateHead(storedResults.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER }),
            totalLines: resultCount,
            totalBytes: outputBytes - 1,
          };
          let resultOutput = truncation.content;
          const details: FindToolDetails = {};
          const notices: string[] = [];
          if (resultLimitReached) {
            notices.push(`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
            details.resultLimitReached = effectiveLimit;
          }
          if (truncation.truncated) {
            notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
            details.truncation = truncation;
          }
          if (notices.length > 0) resultOutput += `\n\n[${notices.join(". ")}]`;

          settle(() =>
            resolve({
              content: [{ type: "text", text: resultOutput }],
              details: Object.keys(details).length > 0 ? details : undefined,
            }),
          );
        });
      } catch (e) {
        if (signal?.aborted) {
          settle(() => reject(new Error("Operation aborted")));
          return;
        }
        settle(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    })();
  });
}

export function createFindToolDefinition(
  cwd: string,
  options?: FindToolOptions,
): ToolDefinition<typeof findSchema, FindToolDetails | undefined> {
  const customOps = options?.operations;

  return {
    name: "find",
    label: "find",
    description: `Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to ${DEFAULT_FIND_LIMIT} results or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
    promptSnippet: "Find files by glob pattern (respects .gitignore)",
    parameters: findSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }

      const ops = customOps ?? defaultFindOperations;
      const lookup = await findExisting(
        readCandidates(params.path || ".", ctx?.cwd || cwd),
        customOps ? existing((candidate) => ops.exists(candidate)) : localEntry,
        signal,
      );

      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }
      if (lookup.kind === "failed") {
        throw lookupFailure(lookup.candidate, lookup.error);
      }

      const searchPath = lookup.candidate.absolutePath;
      const effectiveLimit = Math.max(1, Math.floor(params.limit ?? DEFAULT_FIND_LIMIT));

      if (customOps?.glob) {
        const checked = lookup.kind === "found" && lookup.answer === "exists";
        if (lookup.kind === "missing" || (!checked && !(await ops.exists(searchPath)))) {
          throw new Error(`Path not found: ${searchPath}`);
        }
        if (signal?.aborted) {
          throw new Error("Operation aborted");
        }

        const results = await ops.glob(params.pattern, searchPath, {
          ignore: ["**/node_modules/**", "**/.git/**"],
          limit: effectiveLimit + 1,
        });
        if (signal?.aborted) {
          throw new Error("Operation aborted");
        }
        if (results.length === 0) {
          return { content: [{ type: "text", text: "No files found matching pattern" }], details: undefined };
        }

        const resultLimitReached = results.length > effectiveLimit;
        const relativized = results.slice(0, effectiveLimit).map((p) => relativizeFindResultPath(p, searchPath));
        const truncation = truncateHead(relativized.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
        let resultOutput = truncation.content;
        const details: FindToolDetails = {};
        const notices: string[] = [];

        if (resultLimitReached) {
          notices.push(`${effectiveLimit} results limit reached`);
          details.resultLimitReached = effectiveLimit;
        }
        if (truncation.truncated) {
          notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
          details.truncation = truncation;
        }
        if (notices.length > 0) {
          resultOutput += `\n\n[${notices.join(". ")}]`;
        }
        return {
          content: [{ type: "text", text: resultOutput }],
          details: Object.keys(details).length > 0 ? details : undefined,
        };
      }

      if (lookup.kind === "missing" || !(await pathExists(searchPath))) {
        throw new Error(`Path not found: ${searchPath}`);
      }

      const fdPath = findExecutableOnPath(["fd", "fdfind"]);
      if (fdPath) {
        return runFindWithFd(fdPath, searchPath, params.pattern, effectiveLimit, signal);
      }

      // Pure Node fallback honoring .gitignore when `fd` is not installed.
      const matcher = createFindNodeMatcher(params.pattern, searchPath);
      const storedResults: string[] = [];
      let resultCount = 0;
      let outputBytes = 0;
      let resultLimitReached = false;

      for await (const entry of walkProjectFiles(searchPath, { signal, includeDirs: true })) {
        const candidate = entry.isDirectory ? `${entry.relativePath}/` : entry.relativePath;
        if (!matcher(entry.relativePath, entry.absolutePath)) continue;

        if (resultCount === effectiveLimit) {
          resultLimitReached = true;
          break;
        }
        resultCount++;
        if (outputBytes - 1 <= DEFAULT_MAX_BYTES) {
          storedResults.push(candidate);
        }
        outputBytes += Buffer.byteLength(candidate, "utf-8") + 1;
      }

      if (resultCount === 0) {
        return { content: [{ type: "text", text: "No files found matching pattern" }], details: undefined };
      }

      const truncation = {
        ...truncateHead(storedResults.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER }),
        totalLines: resultCount,
        totalBytes: outputBytes - 1,
      };
      let resultOutput = truncation.content;
      const details: FindToolDetails = {};
      const notices: string[] = [];
      if (resultLimitReached) {
        notices.push(`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
        details.resultLimitReached = effectiveLimit;
      }
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
        details.truncation = truncation;
      }
      if (notices.length > 0) {
        resultOutput += `\n\n[${notices.join(". ")}]`;
      }

      return {
        content: [{ type: "text", text: resultOutput }],
        details: Object.keys(details).length > 0 ? details : undefined,
      };
    },
  };
}

export function createFindTool(cwd: string, options?: FindToolOptions) {
  return wrapToolDefinition(createFindToolDefinition(cwd, options));
}
