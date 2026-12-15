import type { TSchema } from "typebox";
import type {
  AgentTool,
  ExtensionToolContext,
  ToolDefinition,
  ToolSourceInfo,
} from "../types.js";

/** Preserve TypeBox parameter type inference when assigning tool definitions to variables. */
export function defineTool<TParams extends TSchema, TDetails = unknown, TState = any>(
  tool: ToolDefinition<TParams, TDetails, TState>,
): ToolDefinition<TParams, TDetails, TState> {
  return tool;
}

/** Wrap a ToolDefinition into an AgentTool compatible with core execution runners. */
export function wrapToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown>(
  definition: ToolDefinition<TParams, TDetails, any>,
  ctxFactory?: (toolCallId: string, signal?: AbortSignal) => ExtensionToolContext,
): AgentTool<TParams, TDetails> {
  return {
    name: definition.name,
    label: definition.label,
    description: definition.description,
    parameters: definition.parameters,
    outputSchema: definition.outputSchema,
    prepareArguments: definition.prepareArguments,
    executionMode: definition.executionMode,
    execute: (toolCallId, params, signal, onUpdate, ctx) => {
      const resolvedCtx = ctx ?? ctxFactory?.(toolCallId, signal);
      return definition.execute(toolCallId, params, signal, onUpdate, resolvedCtx as ExtensionToolContext);
    },
  };
}

export function wrapToolDefinitions(
  definitions: Array<ToolDefinition<any, any, any>>,
  ctxFactory?: (toolCallId: string, signal?: AbortSignal) => ExtensionToolContext,
): Array<AgentTool<any, any>> {
  return definitions.map((definition) => wrapToolDefinition(definition, ctxFactory));
}

export function createSyntheticSourceInfo(
  toolPath: string,
  overrides: Partial<ToolSourceInfo> = {},
): ToolSourceInfo {
  return {
    path: toolPath,
    source: overrides.source ?? "local",
    ...(overrides.scope !== undefined ? { scope: overrides.scope } : {}),
    ...(overrides.origin !== undefined ? { origin: overrides.origin } : {}),
    ...(overrides.baseDir !== undefined ? { baseDir: overrides.baseDir } : {}),
  };
}
