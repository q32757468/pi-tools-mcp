import { spawn } from "node:child_process";
import { readFile, stat as fsStat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { Minimatch } from "minimatch";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "../types.js";
import { findExisting, isAbsence, localEntry, lookupFailure, readCandidates } from "../utils/path-utils.js";
import {
  DEFAULT_MAX_BYTES,
  formatSize,
  GREP_MAX_LINE_LENGTH,
  truncateHead,
  truncateLine,
  type TruncationResult,
} from "../utils/truncate.js";
import { findExecutableOnPath, walkProjectFiles } from "./fs-walk.js";
import { wrapToolDefinition } from "./tool-wrapper.js";

const DEFAULT_GREP_LIMIT = 100;

export const grepSchema = Type.Object({
  pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
  path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
  glob: Type.Optional(
    Type.String({
      description:
        "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
    }),
  ),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
  literal: Type.Optional(
    Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" }),
  ),
  context: Type.Optional(Type.Number({ description: "Number of lines to show before and after each match (default: 0)" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
});

export type GrepToolInput = Static<typeof grepSchema>;

export interface GrepToolDetails {
  truncation?: TruncationResult;
  matchLimitReached?: number;
  linesTruncated?: boolean;
}

export interface GrepOperations {
  isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
  /** @deprecated Context comes directly from search implementation. */
  readFile?: (absolutePath: string) => Promise<string> | string;
}

export interface GrepToolOptions {
  operations?: GrepOperations;
}

const defaultGrepOperations: GrepOperations = {
  isDirectory: async (p) => (await fsStat(p)).isDirectory(),
};

function decodeRgText(data: { text?: string; bytes?: string } | undefined): string {
  if (typeof data?.text === "string") return data.text;
  if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
  return "";
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitPreservingLoneCr(content: string): string[] {
  // Split strictly on LF (`\n`), stripping optional trailing `\r` from CRLF while preserving lone CR inside lines.
  const lines = content.split("\n").map((line) => line.replace(/\r$/, ""));
  if (content.endsWith("\n")) {
    lines.pop();
  }
  return lines;
}

function createGrepGlobMatcher(globPattern: string): (relPath: string) => boolean {
  const cleaned = globPattern.replace(/^(!?)(?:\.\/)+/, "$1").replace(/\\/g, "/");
  const negated = cleaned.startsWith("!");
  const raw = negated ? cleaned.slice(1) : cleaned;
  const hasSlash = raw.includes("/");
  const matcher = new Minimatch(raw, {
    dot: true,
    matchBase: !hasSlash,
  });
  return (relPath: string) => {
    const matched = matcher.match(relPath);
    return negated ? !matched : matched;
  };
}

interface FormattedGrepState {
  outputLines: string[];
  outputBytes: number;
  outputLineCount: number;
  matchCount: number;
  matchLimitReached: boolean;
  linesTruncated: boolean;
}

function formatGrepResponse(state: FormattedGrepState, effectiveLimit: number) {
  if (state.matchCount === 0) {
    return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };
  }

  const rawOutput = state.outputLines.join("\n");
  const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
  truncation.totalLines = state.outputLineCount;
  truncation.totalBytes = state.outputBytes - 1;

  let output = truncation.content;
  const details: GrepToolDetails = {};
  const notices: string[] = [];

  if (state.matchLimitReached) {
    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    details.matchLimitReached = effectiveLimit;
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
    details.truncation = truncation;
  }
  if (state.linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    details.linesTruncated = true;
  }
  if (notices.length > 0) {
    output += `\n\n[${notices.join(". ")}]`;
  }

  return {
    content: [{ type: "text" as const, text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}

function grepWithRipgrep(
  rgPath: string,
  searchPath: string,
  isDirectory: boolean,
  params: GrepToolInput,
  contextValue: number,
  effectiveLimit: number,
  signal?: AbortSignal,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: GrepToolDetails | undefined }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Operation aborted"));
      return;
    }

    let settled = false;
    const settle = (fn: () => void) => {
      if (!settled) {
        settled = true;
        fn();
      }
    };

    const formatPath = (filePath: string): string => {
      if (isDirectory) {
        const relative = path.relative(searchPath, path.resolve(searchPath, filePath));
        if (relative && !relative.startsWith("..")) {
          return relative.replace(/\\/g, "/");
        }
      }
      return path.basename(filePath);
    };

    const args: string[] = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
    if (params.ignoreCase) args.push("--ignore-case");
    if (params.literal) args.push("--fixed-strings");
    if (params.glob) args.push("--glob", params.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
    if (contextValue > 0) args.push("--context", String(contextValue));
    args.push("--", params.pattern, isDirectory ? "." : searchPath);

    const child = spawn(rgPath, args, {
      cwd: isDirectory ? searchPath : undefined,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const rl = createInterface({ input: child.stdout });
    let stderr = "";
    let aborted = false;
    let killedDueToLimit = false;
    let lastFile: string | undefined;
    let limitHit = false;
    let trailingContextEnd = 0;
    let done = false;

    const state: FormattedGrepState = {
      outputLines: [],
      outputBytes: 0,
      outputLineCount: 0,
      matchCount: 0,
      matchLimitReached: false,
      linesTruncated: false,
    };

    const stopChild = (dueToLimit = false) => {
      if (!child.killed) {
        killedDueToLimit = dueToLimit;
        child.kill();
      }
    };
    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    const cleanup = () => {
      rl.close();
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const pushLine = (filePath: string, lineNumber: number, lineText: string, isMatch: boolean) => {
      lastFile = filePath;
      const relativePath = formatPath(filePath);
      const sanitized = lineText.replace(/\r?\n?$/, "");
      const { text: truncatedText, wasTruncated } = truncateLine(sanitized);
      if (wasTruncated) state.linesTruncated = true;
      const line = isMatch
        ? `${relativePath}:${lineNumber}: ${truncatedText}`
        : `${relativePath}-${lineNumber}- ${truncatedText}`;
      if (state.outputBytes - 1 <= DEFAULT_MAX_BYTES) state.outputLines.push(line);
      state.outputBytes += Buffer.byteLength(line, "utf-8") + 1;
      state.outputLineCount++;
    };

    const finish = () => {
      done = true;
      stopChild(true);
    };

    rl.on("line", (line) => {
      if (done || !line.trim()) return;
      let event: {
        type?: string;
        data?: { path?: { text?: string; bytes?: string }; line_number?: number; lines?: { text?: string; bytes?: string } };
      };
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      const isMatch = event.type === "match";
      if (!isMatch && event.type !== "context") return;
      const filePath = decodeRgText(event.data?.path);
      const lineNumber = event.data?.line_number;
      if (!filePath || typeof lineNumber !== "number") return;
      const lineText = decodeRgText(event.data?.lines);

      if (!limitHit) {
        pushLine(filePath, lineNumber, lineText, isMatch);
        if (!isMatch) return;
        state.matchCount++;
        if (state.matchCount >= effectiveLimit) {
          limitHit = true;
          trailingContextEnd = lineNumber + contextValue;
        }
        return;
      }

      const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
      if (inWindow) pushLine(filePath, lineNumber, lineText, false);
      if (isMatch) state.matchLimitReached = true;
      if (state.matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) finish();
    });

    child.on("error", (error) => {
      cleanup();
      settle(() => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
    });

    child.on("close", (code) => {
      cleanup();
      if (aborted) {
        settle(() => reject(new Error("Operation aborted")));
        return;
      }
      if (!killedDueToLimit && code !== 0 && code !== 1) {
        const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
        settle(() => reject(new Error(errorMsg)));
        return;
      }
      settle(() => resolve(formatGrepResponse(state, effectiveLimit)));
    });
  });
}

function decodeTextBuffer(raw: Buffer): string {
  if (raw.length >= 2) {
    // UTF-16 LE BOM (FF FE)
    if (raw[0] === 0xff && raw[1] === 0xfe) {
      return raw.subarray(2).toString("utf16le");
    }
    // UTF-16 BE BOM (FE FF)
    if (raw[0] === 0xfe && raw[1] === 0xff) {
      const swapped = Buffer.from(raw.subarray(2));
      swapped.swap16();
      return swapped.toString("utf16le");
    }
  }
  return raw.toString("utf-8");
}

async function grepWithNodeFallback(
  searchPath: string,
  isDirectory: boolean,
  params: GrepToolInput,
  contextValue: number,
  effectiveLimit: number,
  signal?: AbortSignal,
) {
  const flags = params.ignoreCase ? "i" : "";
  const regexSource = params.literal ? escapeRegExp(params.pattern) : params.pattern;
  const regex = new RegExp(regexSource, flags);
  const globMatcher = params.glob ? createGrepGlobMatcher(params.glob) : undefined;

  const state: FormattedGrepState = {
    outputLines: [],
    outputBytes: 0,
    outputLineCount: 0,
    matchCount: 0,
    matchLimitReached: false,
    linesTruncated: false,
  };

  let stopScanning = false;

  const pushFormattedLine = (relPath: string, lineNumber: number, rawLineText: string, isMatch: boolean) => {
    const { text: truncatedText, wasTruncated } = truncateLine(rawLineText);
    if (wasTruncated) state.linesTruncated = true;
    const formatted = isMatch
      ? `${relPath}:${lineNumber}: ${truncatedText}`
      : `${relPath}-${lineNumber}- ${truncatedText}`;
    if (state.outputBytes - 1 <= DEFAULT_MAX_BYTES) state.outputLines.push(formatted);
    state.outputBytes += Buffer.byteLength(formatted, "utf-8") + 1;
    state.outputLineCount++;
  };

  const scanFile = async (absPath: string, relPath: string) => {
    if (stopScanning) return;
    if (globMatcher && !globMatcher(relPath)) return;

    let content: string;
    try {
      content = decodeTextBuffer(await readFile(absPath));
    } catch {
      return;
    }
    if (content.includes("\u0000")) return;

    const lines = splitPreservingLoneCr(content);
    const matchingIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      regex.lastIndex = 0;
      if (regex.test(lines[i])) {
        matchingIndices.push(i);
      }
    }
    if (matchingIndices.length === 0) return;

    // Determine which matched indices are allowed before hitting effectiveLimit.
    const matchSet = new Set<number>();
    let trailingEndIdx = -1;
    let fileLimitJustHit = false;

    for (const idx of matchingIndices) {
      if (state.matchCount < effectiveLimit) {
        state.matchCount++;
        matchSet.add(idx);
        if (state.matchCount >= effectiveLimit) {
          fileLimitJustHit = true;
          trailingEndIdx = Math.min(lines.length - 1, idx + contextValue);
        }
      } else {
        state.matchLimitReached = true;
        stopScanning = true;
        break;
      }
    }

    // Build sorted unique line indices to emit for this file (prevents duplicate overlapping context lines).
    const emitIndices = new Set<number>();
    for (const idx of matchSet) {
      const start = Math.max(0, idx - contextValue);
      const end = Math.min(lines.length - 1, idx + contextValue);
      for (let j = start; j <= end; j++) {
        emitIndices.add(j);
      }
    }

    const sortedIndices = [...emitIndices].sort((a, b) => a - b);
    for (const j of sortedIndices) {
      const asMatch = matchSet.has(j) && (!fileLimitJustHit || j <= trailingEndIdx);
      pushFormattedLine(relPath, j + 1, lines[j], asMatch);
    }
  };

  if (!isDirectory) {
    await scanFile(searchPath, path.basename(searchPath));
  } else {
    for await (const entry of walkProjectFiles(searchPath, { signal })) {
      await scanFile(entry.absolutePath, entry.relativePath);
      if (stopScanning) break;
    }
  }

  return formatGrepResponse(state, effectiveLimit);
}

export function createGrepToolDefinition(
  cwd: string,
  options?: GrepToolOptions,
): ToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
  const customOps = options?.operations;

  return {
    name: "grep",
    label: "grep",
    description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${DEFAULT_GREP_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
    promptSnippet: "Search file contents for patterns (respects .gitignore)",
    parameters: grepSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }

      const ops = customOps ?? defaultGrepOperations;
      const lookup = await findExisting<boolean | "entry">(
        readCandidates(params.path || ".", ctx?.cwd || cwd),
        customOps ? (candidate) => ops.isDirectory(candidate) : localEntry,
        signal,
      );

      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }

      const searchPath = lookup.candidate.absolutePath;
      if (lookup.kind === "missing") {
        throw new Error(`Path not found: ${searchPath}`);
      }
      if (lookup.kind === "failed") {
        throw lookupFailure(lookup.candidate, lookup.error);
      }

      let isDirectory: boolean;
      if (lookup.kind === "found" && lookup.answer !== "entry") {
        isDirectory = lookup.answer;
      } else {
        try {
          isDirectory = await ops.isDirectory(searchPath);
        } catch (error) {
          throw isAbsence(error) ? new Error(`Path not found: ${searchPath}`) : lookupFailure(lookup.candidate, error);
        }
        if (signal?.aborted) {
          throw new Error("Operation aborted");
        }
      }

      const contextValue =
        params.context && params.context > 0 ? Math.min(Math.floor(params.context), Number.MAX_SAFE_INTEGER) : 0;
      const effectiveLimit = Math.max(1, Math.floor(params.limit ?? DEFAULT_GREP_LIMIT));

      const rgPath = findExecutableOnPath(["rg"]);
      if (rgPath) {
        return grepWithRipgrep(rgPath, searchPath, isDirectory, params, contextValue, effectiveLimit, signal);
      }

      return grepWithNodeFallback(searchPath, isDirectory, params, contextValue, effectiveLimit, signal);
    },
  };
}

export function createGrepTool(cwd: string, options?: GrepToolOptions) {
  return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
