import { cacheShellConfig, getShellConfig } from "../utils/shell.js";
import {
  type BashOperations,
  type BashSpawnContext,
  type BashSpawnHook,
  type BashToolDetails,
  type BashToolInput,
  type BashToolOptions,
  type BashToolOutput,
  createLocalShellOperations,
  createShellToolDefinition,
  type ShellToolConfig,
} from "./shell-helpers.js";
import { wrapToolDefinition } from "./tool-wrapper.js";

export type { BashOperations, BashSpawnContext, BashSpawnHook, BashToolDetails, BashToolInput, BashToolOptions, BashToolOutput };

export function createLocalBashOperations(options?: { shellPath?: string } | string): BashOperations {
  const shellPath = typeof options === "string" ? options : options?.shellPath;
  return createLocalShellOperations(
    "bash",
    cacheShellConfig(() => getShellConfig(shellPath)),
  );
}

const bashToolConfig: ShellToolConfig = {
  name: "bash",
  label: "bash",
  shellName: "bash",
  promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
  promptGuidelines: ["You can inspect PI_* environment variables for current model and session details."],
  tempFilePrefix: "pi-bash",
};

export function createBashToolDefinition(cwd: string, options?: BashToolOptions) {
  return createShellToolDefinition(cwd, bashToolConfig, {
    ...options,
    operations: options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath }),
  });
}

export function createBashTool(cwd: string, options?: BashToolOptions) {
  const definition = createBashToolDefinition(cwd, options);
  const tool = wrapToolDefinition(definition);
  Object.assign(tool, {
    promptSnippet: definition.promptSnippet,
    promptGuidelines: definition.promptGuidelines,
  });
  return tool;
}
