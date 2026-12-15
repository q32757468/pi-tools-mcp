import { readdir as fsReaddir, stat as fsStat } from "node:fs/promises";
import nodePath from "node:path";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "../types.js";
import { existing, findExisting, localEntry, lookupFailure, pathExists, readCandidates } from "../utils/path-utils.js";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, type TruncationResult } from "../utils/truncate.js";
import { wrapToolDefinition } from "./tool-wrapper.js";

const DEFAULT_LS_LIMIT = 500;

export const lsSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Directory to list (default: current directory)" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of entries to return (default: 500)" })),
});

export type LsToolInput = Static<typeof lsSchema>;

export interface LsToolDetails {
  truncation?: TruncationResult;
  entryLimitReached?: number;
}

export interface LsOperations {
  exists: (absolutePath: string) => Promise<boolean> | boolean;
  stat: (absolutePath: string) => Promise<{ isDirectory: () => boolean }> | { isDirectory: () => boolean };
  readdir: (absolutePath: string) => Promise<string[]> | string[];
}

export interface LsToolOptions {
  operations?: LsOperations;
}

const defaultLsOperations: LsOperations = {
  exists: pathExists,
  stat: fsStat,
  readdir: fsReaddir,
};

export function createLsToolDefinition(
  cwd: string,
  options?: LsToolOptions,
): ToolDefinition<typeof lsSchema, LsToolDetails | undefined> {
  const ops = options?.operations ?? defaultLsOperations;

  return {
    name: "ls",
    label: "ls",
    description: `List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to ${DEFAULT_LS_LIMIT} entries or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
    promptSnippet: "List directory contents",
    parameters: lsSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Operation aborted"));
          return;
        }

        const onAbort = () => reject(new Error("Operation aborted"));
        signal?.addEventListener("abort", onAbort, { once: true });

        (async () => {
          try {
            const lookup = await findExisting(
              readCandidates(params.path || ".", ctx?.cwd || cwd),
              options?.operations ? existing((candidate) => ops.exists(candidate)) : localEntry,
              signal,
            );
            if (signal?.aborted) return;
            if (lookup.kind === "failed") {
              reject(lookupFailure(lookup.candidate, lookup.error));
              return;
            }

            const dirPath = lookup.candidate.absolutePath;
            const effectiveLimit = Math.max(1, Math.floor(params.limit ?? DEFAULT_LS_LIMIT));
            const checked = lookup.kind === "found" && lookup.answer === "exists";

            if (lookup.kind === "missing" || (!checked && !(await ops.exists(dirPath)))) {
              reject(new Error(`Path not found: ${dirPath}`));
              return;
            }
            if (signal?.aborted) return;

            const stat = await ops.stat(dirPath);
            if (!stat.isDirectory()) {
              reject(new Error(`Not a directory: ${dirPath}`));
              return;
            }

            let entries: string[];
            try {
              entries = await ops.readdir(dirPath);
            } catch (e: unknown) {
              reject(new Error(`Cannot read directory: ${e instanceof Error ? e.message : String(e)}`));
              return;
            }

            entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

            const results: string[] = [];
            let entryLimitReached = false;
            for (const entry of entries) {
              if (results.length >= effectiveLimit) {
                entryLimitReached = true;
                break;
              }
              const fullPath = nodePath.join(dirPath, entry);
              let suffix = "";
              try {
                const entryStat = await ops.stat(fullPath);
                if (entryStat.isDirectory()) suffix = "/";
              } catch {
                // Skip entries that fail stat (e.g. broken symlinks).
                continue;
              }
              results.push(`${entry}${suffix}`);
            }

            signal?.removeEventListener("abort", onAbort);

            if (results.length === 0) {
              resolve({ content: [{ type: "text", text: "(empty directory)" }], details: undefined });
              return;
            }

            const truncation = truncateHead(results.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
            let output = truncation.content;
            const details: LsToolDetails = {};
            const notices: string[] = [];
            if (entryLimitReached) {
              notices.push(`${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`);
              details.entryLimitReached = effectiveLimit;
            }
            if (truncation.truncated) {
              notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
              details.truncation = truncation;
            }
            if (notices.length > 0) {
              output += `\n\n[${notices.join(". ")}]`;
            }

            resolve({
              content: [{ type: "text", text: output }],
              details: Object.keys(details).length > 0 ? details : undefined,
            });
          } catch (e) {
            signal?.removeEventListener("abort", onAbort);
            reject(e);
          }
        })();
      });
    },
  };
}

export function createLsTool(cwd: string, options?: LsToolOptions) {
  return wrapToolDefinition(createLsToolDefinition(cwd, options));
}
