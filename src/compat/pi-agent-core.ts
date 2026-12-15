import type {
  AgentTool,
  AgentToolCall,
  AgentToolCallOutcome,
  AgentToolResult,
  ToolCallEventResult,
  ToolResultEventResult,
} from "../types.js";
import { validateToolArguments } from "../utils/schema-validate.js";

export * from "../types.js";

export interface RunToolCallOptions {
  assistantMessage?: unknown;
  context?: AgentContextLike;
  tools: readonly AgentTool<any, any>[];
  signal?: AbortSignal;
  beforeToolCall?: (ctx: {
    toolCall: AgentToolCall;
    args: unknown;
  }) => Promise<ToolCallEventResult | void | undefined> | ToolCallEventResult | void | undefined;
  afterToolCall?: (ctx: {
    toolCall: AgentToolCall;
    args: unknown;
    result: AgentToolResult<any>;
    isError: boolean;
  }) => Promise<ToolResultEventResult | void | undefined> | ToolResultEventResult | void | undefined;
}

export interface AgentContextLike {
  messages: unknown[];
  tools: readonly AgentTool<any, any>[];
}

/**
 * Execute an AgentTool call with argument preparation, TypeBox schema validation,
 * `beforeToolCall` interception, error capture, and `afterToolCall` result modification.
 */
export async function runToolCall(
  toolCall: AgentToolCall,
  options: RunToolCallOptions,
): Promise<AgentToolCallOutcome<any>> {
  const tool = options.tools.find((t) => t.name === toolCall.name);
  if (!tool) {
    return {
      result: {
        content: [{ type: "text", text: `Tool "${toolCall.name}" not found` }],
        details: {},
        isError: true,
      },
      isError: true,
    };
  }

  let effectiveArgs: Record<string, unknown>;
  try {
    const prepared = tool.prepareArguments ? tool.prepareArguments(toolCall.arguments) : toolCall.arguments;
    effectiveArgs = validateToolArguments(tool, prepared);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      result: {
        content: [{ type: "text", text: message }],
        details: {},
        isError: true,
      },
      isError: true,
    };
  }

  if (options.beforeToolCall) {
    try {
      const hookRes = await options.beforeToolCall({ toolCall, args: effectiveArgs });
      if (hookRes?.block) {
        return {
          result: {
            content: [{ type: "text", text: hookRes.reason || `Tool call "${toolCall.name}" blocked by hook` }],
            details: {},
            isError: true,
          },
          isError: true,
        };
      }
      if (hookRes?.input && typeof hookRes.input === "object" && !Array.isArray(hookRes.input)) {
        effectiveArgs = validateToolArguments(tool, hookRes.input);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        result: {
          content: [{ type: "text", text: message }],
          details: {},
          isError: true,
        },
        isError: true,
      };
    }
  }

  let result: AgentToolResult<any>;
  let isError = false;
  try {
    result = await tool.execute(toolCall.id, effectiveArgs, options.signal);
    isError = result.isError === true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result = {
      content: [{ type: "text", text: message }],
      details: {},
      isError: true,
    };
    isError = true;
  }

  if (options.afterToolCall) {
    try {
      const modified = await options.afterToolCall({
        toolCall,
        args: effectiveArgs,
        result,
        isError,
      });
      if (modified) {
        result = {
          ...result,
          ...(modified.content !== undefined ? { content: modified.content } : {}),
          ...(modified.details !== undefined ? { details: modified.details } : {}),
          ...(modified.structuredContent !== undefined ? { structuredContent: modified.structuredContent } : {}),
          ...(modified.isError !== undefined ? { isError: modified.isError } : {}),
          ...(modified.usage !== undefined ? { usage: modified.usage } : {}),
        };
        if (modified.isError !== undefined) {
          isError = modified.isError;
        }
      }
    } catch (err) {
      console.error(`[pi-tools-mcp] tool_result hook error on "${toolCall.name}":`, err);
    }
  }

  return {
    result,
    isError,
  };
}
