import { homedir } from "node:os";
import path from "node:path";
import type { EventBus, ThinkingLevel, ToolCallEvent } from "../types.js";

export * from "../types.js";
export * from "../tools/index.js";
export {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  sliceHead,
  sliceTail,
  truncateHead,
  truncateLine,
  truncateTail,
  type TruncationOptions,
  type TruncationResult,
} from "../utils/truncate.js";
export { withFileMutationQueue, withFileMutationQueues } from "../utils/file-mutation-queue.js";
export { resizeImage, type ResizedImage } from "../utils/image-process.js";
export * from "../utils/edit-diff.js";
export * from "../utils/path-utils.js";

/** Return Pi's agent configuration directory (defaults to ~/.pi/agent unless overridden). */
export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent");
}

/** Return an empty session context stub for extensions expecting Pi's `buildSessionContext()`. */
export function buildSessionContext(
  _entries?: unknown,
  _leafId?: unknown,
  _byId?: unknown,
): { messages: unknown[]; thinkingLevel: ThinkingLevel; model: null } {
  return {
    messages: [],
    thinkingLevel: "medium",
    model: null,
  };
}

/** Type guard matching Pi's built-in `isToolCallEventType(name, event)` helper. */
export function isToolCallEventType(toolName: string, event: ToolCallEvent): boolean {
  return event.type === "tool_call" && event.toolName === toolName;
}

/** Create a lightweight in-memory EventBus compatible with Pi extension `pi.events`. */
export function createEventBus(): EventBus {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    on(event: string, listener: (data: unknown) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    emit(event: string, data: unknown) {
      const set = listeners.get(event);
      if (!set) return;
      for (const listener of [...set]) {
        try {
          listener(data);
        } catch (err) {
          console.error(`[pi-tools-mcp] EventBus listener error on "${event}":`, err);
        }
      }
    },
  };
}
