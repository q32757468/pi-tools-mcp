import { mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import path from "node:path";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "../types.js";
import { withFileMutationQueue } from "../utils/file-mutation-queue.js";
import { resolveToCwd } from "../utils/path-utils.js";
import { wrapToolDefinition } from "./tool-wrapper.js";

export const writeSchema = Type.Object({
  path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
  content: Type.String({ description: "Content to write to the file" }),
});

export type WriteToolInput = Static<typeof writeSchema>;

export interface WriteOperations {
  writeFile: (absolutePath: string, content: string) => Promise<void>;
  mkdir: (dir: string) => Promise<void>;
}

export interface WriteToolOptions {
  operations?: WriteOperations;
}

const defaultWriteOperations: WriteOperations = {
  writeFile: (p, content) => fsWriteFile(p, content, "utf-8"),
  mkdir: async (dir) => {
    await fsMkdir(dir, { recursive: true });
  },
};

export function createWriteToolDefinition(
  cwd: string,
  options?: WriteToolOptions,
): ToolDefinition<typeof writeSchema, undefined> {
  const ops = options?.operations ?? defaultWriteOperations;

  return {
    name: "write",
    label: "write",
    description:
      "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
    promptSnippet: "Create or overwrite files",
    promptGuidelines: ["Use write only for new files or complete rewrites."],
    parameters: writeSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const absolutePath = resolveToCwd(params.path, ctx?.cwd || cwd);
      const dir = path.dirname(absolutePath);

      return withFileMutationQueue(absolutePath, async () => {
        const throwIfAborted = () => {
          if (signal?.aborted) throw new Error("Operation aborted");
        };

        throwIfAborted();
        await ops.mkdir(dir);
        throwIfAborted();
        await ops.writeFile(absolutePath, params.content);
        throwIfAborted();

        return {
          content: [{ type: "text", text: `Successfully wrote to ${params.path}` }],
          details: undefined,
        };
      });
    },
  };
}

export function createWriteTool(cwd: string, options?: WriteToolOptions) {
  return wrapToolDefinition(createWriteToolDefinition(cwd, options));
}
