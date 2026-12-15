import { constants } from "node:fs";
import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "../types.js";
import {
  accessErrorText,
  applyEditsToNormalizedContent,
  applyReplacementsToOriginal,
  type Edit,
  generateEditDiff,
  normalizeToLF,
  splitBom,
} from "../utils/edit-diff.js";
import { withFileMutationQueues } from "../utils/file-mutation-queue.js";
import { checkLocalFileAccess, findFile, readCandidates } from "../utils/path-utils.js";
import { wrapToolDefinition } from "./tool-wrapper.js";

export const editItemSchema = Type.Object({
  oldText: Type.String({
    description:
      "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
  }),
  newText: Type.String({ description: "Replacement text for this targeted edit." }),
});

export const editSchema = Type.Object({
  path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
  edits: Type.Array(editItemSchema, {
    description:
      "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
  }),
});

export type EditToolInput = Static<typeof editSchema>;

export interface EditToolDetails {
  diff: string;
  patch: string;
  firstChangedLine?: number;
}

export interface EditOperations {
  readFile: (absolutePath: string) => Promise<Buffer>;
  writeFile: (absolutePath: string, content: string) => Promise<void>;
  access: (absolutePath: string) => Promise<void>;
}

export interface EditToolOptions {
  operations?: EditOperations;
}

const defaultEditOperations: EditOperations = {
  readFile: (p) => fsReadFile(p),
  writeFile: (p, content) => fsWriteFile(p, content, "utf-8"),
  access: (p) => checkLocalFileAccess(p, constants.R_OK | constants.W_OK),
};

function isSingleEditInput(value: unknown): value is Edit {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return typeof obj.oldText === "string" && typeof obj.newText === "string";
}

function prepareEditArguments(input: unknown): EditToolInput {
  if (!input || typeof input !== "object") {
    return input as EditToolInput;
  }

  const args = input as Record<string, unknown>;

  if (typeof args.edits === "string") {
    try {
      const parsed = JSON.parse(args.edits);
      if (Array.isArray(parsed)) {
        args.edits = parsed;
      } else if (isSingleEditInput(parsed)) {
        args.edits = [parsed];
      }
    } catch {
      // Keep original value for validator reporting.
    }
  } else if (isSingleEditInput(args.edits)) {
    args.edits = [args.edits];
  }

  const legacy = args as EditToolInput & { oldText?: unknown; newText?: unknown };
  if (typeof legacy.oldText !== "string" || typeof legacy.newText !== "string") {
    return args as EditToolInput;
  }

  const edits = Array.isArray(legacy.edits) ? [...legacy.edits] : [];
  edits.push({ oldText: legacy.oldText, newText: legacy.newText });
  const { oldText: _oldText, newText: _newText, ...rest } = legacy;
  return { ...rest, edits } as EditToolInput;
}

export function createEditToolDefinition(
  cwd: string,
  options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined> {
  const ops = options?.operations ?? defaultEditOperations;

  return {
    name: "edit",
    label: "edit",
    description:
      "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
    promptSnippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
    promptGuidelines: [
      "Use edit for targeted changes. Batch changes to one file in a single call.",
      "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
    ],
    parameters: editSchema,
    prepareArguments: prepareEditArguments,
    async execute(_toolCallId, input, signal, _onUpdate, ctx) {
      if (!Array.isArray(input.edits) || input.edits.length === 0) {
        throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
      }

      const candidates = readCandidates(input.path, ctx?.cwd || cwd);

      return withFileMutationQueues(
        candidates.map((c) => c.absolutePath),
        async () => {
          const throwIfAborted = () => {
            if (signal?.aborted) throw new Error("Operation aborted");
          };

          throwIfAborted();
          const lookup = await findFile(
            candidates,
            (candidate) => ops.access(candidate),
            options?.operations ? "custom" : "local",
            signal,
          );
          throwIfAborted();

          const { spelling: shown, absolutePath } = lookup.candidate;
          if (lookup.kind === "failed") {
            throw new Error(`Could not edit file: ${shown}. ${accessErrorText(lookup.error)}.`);
          }

          const rawContent = (await ops.readFile(absolutePath)).toString("utf-8");
          throwIfAborted();

          const { bom, text: content } = splitBom(rawContent);
          const normalizedContent = normalizeToLF(content);
          const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(
            normalizedContent,
            input.edits,
            shown,
          );
          const editDiff = generateEditDiff(shown, baseContent, newContent, replacements);
          throwIfAborted();

          const finalContent =
            bom + (content === normalizedContent ? newContent : applyReplacementsToOriginal(content, replacements));
          await ops.writeFile(absolutePath, finalContent);
          throwIfAborted();

          return {
            content: [{ type: "text", text: `Successfully replaced ${input.edits.length} block(s) in ${shown}.` }],
            details: editDiff,
          };
        },
      );
    },
  };
}

export function createEditTool(cwd: string, options?: EditToolOptions) {
  return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
