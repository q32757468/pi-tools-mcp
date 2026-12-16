import { cacheShellConfig, getShellConfig, type ShellConfig } from "../utils/shell.js";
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

export interface LocalBashOperationsOptions {
  shellPath?: string;
  /** @internal Optional shell config resolver override used by tests instead of ESM spies. */
  resolveShellConfig?: (shellPath?: string) => ShellConfig;
}

export function createLocalBashOperations(options?: LocalBashOperationsOptions | string): BashOperations {
  const shellPath = typeof options === "string" ? options : options?.shellPath;
  const resolveShellConfig = typeof options === "string" ? undefined : options?.resolveShellConfig;
  const resolve = resolveShellConfig ?? getShellConfig;
  return createLocalShellOperations(
    "bash",
    cacheShellConfig(() => resolve(shellPath)),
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
