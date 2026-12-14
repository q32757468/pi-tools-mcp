import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  type AgentContext,
  type AgentTool,
  type AgentToolCall,
  type AgentToolCallOutcome,
  type AgentToolResult,
  runToolCall,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, ImageContent, JsonObject, Model, TextContent } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createSyntheticSourceInfo,
  createWriteToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  DefaultResourceLoader,
  type ExecuteToolOptions,
  ExtensionRunner,
  type ExtensionUIContext,
  formatSize,
  ModelRegistry,
  ModelRuntime,
  type RegisteredTool,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
  type ToolInfo,
  truncateHead,
  truncateTail,
  wrapRegisteredTool,
} from "@earendil-works/pi-coding-agent";
import type { CallToolResult, Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { PiMcpConfig } from "./config.js";

const BUILTIN_TOOL_NAMES = new Set([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

const BUILTIN_MCP_ANNOTATIONS: Record<
  string,
  { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }
> = {
  read: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  grep: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  find: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  ls: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  edit: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  bash: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  powershell: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
};

interface ManagedToolEntry {
  name: string;
  isBuiltin: boolean;
  definition: ToolDefinition<any, any, any>;
  agentTool: AgentTool<any, any>;
  sourceInfo: RegisteredTool["sourceInfo"];
  mcpTool: McpTool;
  hasObjectOutputSchema: boolean;
}

export interface RuntimeLoadDiagnostics {
  extensionErrors: Array<{ path: string; error: string }>;
  extensionWarnings: Array<{ path: string; warning: string }>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toJsonSchemaObject(schema: unknown): Record<string, unknown> {
  const cloned = JSON.parse(JSON.stringify(schema)) as unknown;
  if (!isPlainObject(cloned)) {
    return { type: "object", properties: {} };
  }
  if (cloned.type === undefined) {
    cloned.type = "object";
  }
  return cloned;
}

function toMcpObjectOutputSchema(schema: unknown): Record<string, unknown> | undefined {
  if (!schema) {
    return undefined;
  }
  const cloned = JSON.parse(JSON.stringify(schema)) as unknown;
  if (!isPlainObject(cloned) || cloned.type !== "object") {
    return undefined;
  }
  return cloned;
}

function buildConfiguredModel(config: PiMcpConfig): Model<Api> {
  const { modelContext } = config;
  return {
    id: modelContext.modelId,
    name: modelContext.modelName,
    api: "openai-responses",
    provider: modelContext.provider,
    baseUrl: "http://localhost",
    reasoning: modelContext.thinkingLevel !== "off",
    input: modelContext.supportsImages ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: modelContext.contextWindow,
    maxTokens: modelContext.maxTokens,
    inputLimits: {
      images: {
        resize: {
          maxWidth: modelContext.imageResize.maxWidth,
          maxHeight: modelContext.imageResize.maxHeight,
          maxBytes: modelContext.imageResize.maxBytes,
          jpegQuality: modelContext.imageResize.jpegQuality,
        },
      },
    },
  };
}

function createLoggingNoOpUIContext(baseUi: ExtensionUIContext): ExtensionUIContext {
  return {
    ...baseUi,
    notify: (message, type = "info") => {
      console.error(`[pi-plugin:${type}] ${message}`);
    },
  };
}

function buildDummyAssistantMessage(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

export class PiToolRuntime {
  readonly config: PiMcpConfig;
  private settingsManager!: SettingsManager;
  private resourceLoader!: DefaultResourceLoader;
  private sessionManager!: SessionManager;
  private modelRuntime!: ModelRuntime;
  private runner!: ExtensionRunner;
  private currentModel: Model<Api>;
  private currentThinkingLevel: PiMcpConfig["modelContext"]["thinkingLevel"];

  private builtinEntries = new Map<string, ManagedToolEntry>();
  private allEntries = new Map<string, ManagedToolEntry>();
  private activeToolNames: string[] = [];
  private toolsChangedListeners = new Set<() => void>();
  private nestedCallCounter = 0;
  private disposed = false;
  private initialized = false;
  private diagnostics: RuntimeLoadDiagnostics = {
    extensionErrors: [],
    extensionWarnings: [],
  };

  constructor(config: PiMcpConfig) {
    this.config = config;
    this.currentModel = buildConfiguredModel(config);
    this.currentThinkingLevel = config.modelContext.thinkingLevel;
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    mkdirSync(this.config.pluginsDir, { recursive: true });

    this.settingsManager = SettingsManager.create(this.config.cwd, this.config.pluginsDir, {
      projectTrusted: false,
    });

    this.resourceLoader = new DefaultResourceLoader({
      cwd: this.config.cwd,
      agentDir: this.config.pluginsDir,
      settingsManager: this.settingsManager,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: this.config.plugins.additionalExtensionPaths,
      packageCommandOutput: "capture",
    });

    await this.resourceLoader.reload();

    this.sessionManager = SessionManager.inMemory(this.config.cwd);
    this.modelRuntime = await ModelRuntime.create({
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });

    const extensionsResult = this.resourceLoader.getExtensions();
    this.diagnostics = {
      extensionErrors: extensionsResult.errors.map((err) => ({ path: err.path, error: err.error })),
      extensionWarnings: (extensionsResult.warnings ?? []).map((w) => ({ path: w.path, warning: w.warning })),
    };

    for (const err of this.diagnostics.extensionErrors) {
      console.error(`[pi-tools-mcp] Extension load error (${err.path}): ${err.error}`);
    }
    for (const warn of this.diagnostics.extensionWarnings) {
      console.error(`[pi-tools-mcp] Extension warning (${warn.path}): ${warn.warning}`);
    }

    this.runner = new ExtensionRunner(
      extensionsResult.extensions,
      extensionsResult.runtime,
      this.config.cwd,
      this.sessionManager,
      new ModelRegistry(this.modelRuntime),
    );
    this.runner.onError((err) => {
      console.error(`[pi-plugin:error] ${err.extensionPath} (${err.event}): ${err.error}`);
    });
    this.runner.setUIContext(createLoggingNoOpUIContext(this.runner.getUIContext()), "print");

    this.buildBuiltinEntries();
    this.bindExtensionRunner();
    this.rebuildToolRegistry();

    await this.runner.emit({ type: "session_start", reason: "startup" });
    this.rebuildToolRegistry();

    this.initialized = true;
  }

  getDiagnostics(): RuntimeLoadDiagnostics {
    return this.diagnostics;
  }

  onToolsChanged(listener: () => void): () => void {
    this.toolsChangedListeners.add(listener);
    return () => this.toolsChangedListeners.delete(listener);
  }

  private buildBuiltinEntries(): void {
    const { cwd, modelContext, bash } = this.config;
    const resizeOptions = {
      maxWidth: modelContext.imageResize.maxWidth,
      maxHeight: modelContext.imageResize.maxHeight,
      maxBytes: modelContext.imageResize.maxBytes,
      jpegQuality: modelContext.imageResize.jpegQuality,
    };

    const definitions: ToolDefinition<any, any, any>[] = [
      createReadToolDefinition(cwd, {
        autoResizeImages: modelContext.imageResize.autoResize,
        resizeOptions,
      }),
      createBashToolDefinition(cwd, {
        shellPath: bash.shellPath,
        commandPrefix: bash.commandPrefix,
        exposeSessionEnvironment: bash.exposeSessionEnvironment,
      }),
      createPowerShellToolDefinition(cwd, {
        exposeSessionEnvironment: bash.exposeSessionEnvironment,
      }),
      createEditToolDefinition(cwd),
      createWriteToolDefinition(cwd),
      createGrepToolDefinition(cwd),
      createFindToolDefinition(cwd),
      createLsToolDefinition(cwd),
    ];

    this.builtinEntries.clear();
    for (const definition of definitions) {
      const sourceInfo = createSyntheticSourceInfo(`builtin:${definition.name}`, {
        source: "builtin",
        baseDir: cwd,
      });
      this.builtinEntries.set(definition.name, this.createEntry(definition, sourceInfo, true));
    }
  }

  private createEntry(
    definition: ToolDefinition<any, any, any>,
    sourceInfo: RegisteredTool["sourceInfo"],
    isBuiltin: boolean,
  ): ManagedToolEntry {
    const registered: RegisteredTool = { definition, sourceInfo };
    const agentTool = wrapRegisteredTool(registered, this.runner);
    const inputSchema = toJsonSchemaObject(definition.parameters);
    const outputSchema = toMcpObjectOutputSchema(definition.outputSchema);
    const annotations = definition.annotations ?? (isBuiltin ? BUILTIN_MCP_ANNOTATIONS[definition.name] : undefined);

    const mcpTool: McpTool = {
      name: definition.name,
      title: definition.label || definition.name,
      description: definition.description || definition.promptSnippet || definition.label || definition.name,
      inputSchema: inputSchema as McpTool["inputSchema"],
      ...(outputSchema ? { outputSchema: outputSchema as McpTool["outputSchema"] } : {}),
      ...(annotations ? { annotations } : {}),
    };

    return {
      name: definition.name,
      isBuiltin,
      definition,
      agentTool,
      sourceInfo,
      mcpTool,
      hasObjectOutputSchema: outputSchema !== undefined,
    };
  }

  private bindExtensionRunner(): void {
    const getEffectiveSettings = () => ({
      ...this.settingsManager.getSettings(),
      shellPath: this.config.bash.shellPath ?? this.settingsManager.getShellPath(),
      shellCommandPrefix: this.config.bash.commandPrefix ?? this.settingsManager.getShellCommandPrefix(),
      images: {
        ...this.settingsManager.getSettings().images,
        autoResize: this.config.modelContext.imageResize.autoResize,
      },
    });

    this.runner.bindCore(
      {
        sendMessage: (message) => {
          console.error(`[pi-tools-mcp] Extension sendMessage("${message.customType}") ignored in tool-only MCP mode`);
        },
        sendUserMessage: () => {
          console.error(`[pi-tools-mcp] Extension sendUserMessage() ignored in tool-only MCP mode`);
        },
        appendEntry: (customType, data) => {
          this.sessionManager.appendCustomEntry(customType, data);
        },
        appendUsage: ({ kind, provider, model, usage, note }) => {
          this.sessionManager.appendUsage(kind, provider, model, usage, note);
        },
        setSessionName: (name) => {
          this.sessionManager.appendSessionInfo(name);
        },
        getSessionName: () => this.sessionManager.getSessionName(),
        setLabel: (entryId, label) => {
          this.sessionManager.appendLabelChange(entryId, label);
        },
        getActiveTools: () => [...this.activeToolNames],
        getAllTools: () => this.getToolInfoList(),
        getSettings: getEffectiveSettings,
        setActiveTools: (toolNames) => {
          this.activeToolNames = toolNames.filter((name) => {
            const entry = this.allEntries.get(name);
            return entry !== undefined && entry.definition.exposure !== "hidden";
          });
        },
        refreshTools: () => {
          this.rebuildToolRegistry();
        },
        getCommands: () => [],
        setModel: async (model) => {
          this.currentModel = model;
          return true;
        },
        getThinkingLevel: () => this.currentThinkingLevel,
        setThinkingLevel: (level) => {
          this.currentThinkingLevel = level;
        },
      },
      {
        getModel: () => this.currentModel,
        getScopedModels: () => [],
        isIdle: () => true,
        isProjectTrusted: () => true,
        getSignal: () => undefined,
        abort: () => {},
        hasPendingMessages: () => false,
        shutdown: () => {},
        getContextUsage: () => {
          const tokens = this.config.modelContext.simulatedUsedTokens;
          const contextWindow = this.currentModel.contextWindow;
          return {
            tokens,
            contextWindow,
            percent: contextWindow > 0 ? (tokens / contextWindow) * 100 : null,
          };
        },
        compact: (options) => {
          options?.onError?.(new Error("Compaction is not available in standalone MCP mode"));
        },
        getSystemPrompt: () => "",
        executeTool: (callerId, name, args, options) => this.executeNestedToolCall(callerId, name, args, options),
        getCallableTools: () => this.getCallableAgentTools(),
      },
    );
  }

  private rebuildToolRegistry(): void {
    const nextEntries = new Map<string, ManagedToolEntry>();

    for (const [name, builtin] of this.builtinEntries) {
      nextEntries.set(name, builtin);
    }

    for (const registered of this.runner.getAllRegisteredTools()) {
      const { definition, sourceInfo } = registered;
      const exposure = definition.exposure ?? "direct";
      if (exposure === "hidden") {
        continue;
      }
      if (!this.config.plugins.includeInactiveExtensionTools && definition.defaultActive === false) {
        continue;
      }
      if (BUILTIN_TOOL_NAMES.has(definition.name) && !this.config.plugins.allowToolOverrides) {
        console.error(
          `[pi-tools-mcp] Ignoring override of built-in tool "${definition.name}" from ${sourceInfo.path} (allowToolOverrides=false)`,
        );
        continue;
      }
      nextEntries.set(definition.name, this.createEntry(definition, sourceInfo, false));
    }

    this.allEntries = nextEntries;
    this.activeToolNames = Array.from(nextEntries.values())
      .filter((entry) => {
        const exposure = entry.definition.exposure ?? "direct";
        const declarable = exposure === "direct" || exposure === "model-only";
        return declarable && entry.definition.defaultActive !== false;
      })
      .map((entry) => entry.name);

    if (this.initialized) {
      for (const listener of this.toolsChangedListeners) {
        listener();
      }
    }
  }

  private getToolInfoList(): ToolInfo[] {
    return Array.from(this.allEntries.values()).map((entry) => ({
      name: entry.definition.name,
      description: entry.definition.description,
      parameters: entry.definition.parameters,
      outputSchema: entry.definition.outputSchema,
      promptGuidelines: entry.definition.promptGuidelines,
      reachesTools: entry.definition.reachesTools,
      exposure: entry.definition.exposure ?? "direct",
      namespace: entry.definition.namespace,
      annotations: entry.definition.annotations,
      sourceInfo: entry.sourceInfo,
    }));
  }

  private getCallableAgentTools(): AgentTool<any>[] {
    const active = new Set(this.activeToolNames);
    return Array.from(this.allEntries.values())
      .filter((entry) => {
        const exposure = entry.definition.exposure ?? "direct";
        if (exposure === "codemode" || exposure === "deferred") {
          return true;
        }
        return exposure === "direct" && active.has(entry.name);
      })
      .map((entry) => entry.agentTool);
  }

  private getAllExecutableAgentTools(): AgentTool<any>[] {
    return Array.from(this.allEntries.values()).map((entry) => entry.agentTool);
  }

  listMcpTools(): McpTool[] {
    return Array.from(this.allEntries.values()).map((entry) => entry.mcpTool);
  }

  listToolSummary(): Array<{ name: string; isBuiltin: boolean; source: string; description: string }> {
    return Array.from(this.allEntries.values()).map((entry) => ({
      name: entry.name,
      isBuiltin: entry.isBuiltin,
      source: entry.sourceInfo.path,
      description: entry.mcpTool.description ?? "",
    }));
  }

  private async runToolWithHooks(
    toolCall: AgentToolCall,
    tools: AgentTool<any>[],
    signal?: AbortSignal,
    parentToolCallId?: string,
  ): Promise<AgentToolCallOutcome> {
    const assistantMessage = buildDummyAssistantMessage(this.currentModel);
    const context: AgentContext = {
      messages: [],
      tools,
    };

    return runToolCall(toolCall, {
      assistantMessage,
      context,
      tools,
      signal,
      beforeToolCall: async ({ toolCall: tc, args }) => {
        if (!this.config.plugins.allowToolCallHooks || !this.runner.hasHandlers("tool_call")) {
          return undefined;
        }
        return this.runner.emitToolCall({
          type: "tool_call",
          toolName: tc.name,
          toolCallId: tc.id,
          ...(parentToolCallId ? { parentToolCallId } : {}),
          input: args as Record<string, unknown>,
        } as Parameters<ExtensionRunner["emitToolCall"]>[0]);
      },
      afterToolCall: async ({ toolCall: tc, args, result, isError }) => {
        if (!this.config.plugins.allowToolCallHooks || !this.runner.hasHandlers("tool_result")) {
          return undefined;
        }
        return this.runner.emitToolResult({
          type: "tool_result",
          toolName: tc.name,
          toolCallId: tc.id,
          ...(parentToolCallId ? { parentToolCallId } : {}),
          input: args as Record<string, unknown>,
          content: result.content,
          details: result.details,
          ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
          isError,
          usage: result.usage,
        } as Parameters<ExtensionRunner["emitToolResult"]>[0]);
      },
    });
  }

  private async executeNestedToolCall(
    callerId: string,
    name: string,
    args: unknown,
    options: ExecuteToolOptions,
  ): Promise<AgentToolCallOutcome> {
    const callIndex = ++this.nestedCallCounter;
    const toolCall: AgentToolCall = {
      type: "toolCall",
      id: `${callerId}/${callIndex}`,
      name,
      arguments: isPlainObject(args) ? (args as JsonObject) : {},
    };
    return this.runToolWithHooks(toolCall, this.getCallableAgentTools(), options.signal, callerId);
  }

  private applyConfiguredTruncation(
    entry: ManagedToolEntry,
    content: Array<TextContent | ImageContent>,
  ): Array<TextContent | ImageContent> {
    const { maxLines, maxBytes } = this.config.outputLimits;
    const isNarrowerThanPiDefault = maxLines < DEFAULT_MAX_LINES || maxBytes < DEFAULT_MAX_BYTES;
    if (entry.isBuiltin && !isNarrowerThanPiDefault) {
      return content;
    }

    const useTail = entry.name === "bash" || entry.name === "powershell";
    return content.map((block) => {
      if (block.type !== "text") {
        return block;
      }
      const lineCount = block.text.split("\n").length;
      const byteCount = Buffer.byteLength(block.text, "utf-8");
      if (lineCount <= maxLines && byteCount <= maxBytes) {
        return block;
      }
      const truncation = useTail
        ? truncateTail(block.text, { maxLines, maxBytes })
        : truncateHead(block.text, { maxLines, maxBytes });
      if (!truncation.truncated) {
        return block;
      }
      const notice = `\n\n[Output truncated by MCP config limit: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}, limit ${maxLines} lines / ${formatSize(maxBytes)}).]`;
      return {
        type: "text",
        text: `${truncation.content}${notice}`,
      };
    });
  }

  private toMcpResult(entry: ManagedToolEntry, outcome: AgentToolCallOutcome): CallToolResult {
    const rawContent = Array.isArray(outcome.result.content) ? outcome.result.content : [];
    const truncatedContent = this.applyConfiguredTruncation(entry, rawContent);

    const mcpContent: CallToolResult["content"] = [];
    for (const block of truncatedContent) {
      if (block.type === "text") {
        mcpContent.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        mcpContent.push({ type: "image", data: block.data, mimeType: block.mimeType });
      }
    }
    if (mcpContent.length === 0) {
      mcpContent.push({ type: "text", text: "" });
    }

    const result: CallToolResult = {
      content: mcpContent,
      ...(outcome.isError ? { isError: true } : {}),
    };

    if (entry.hasObjectOutputSchema && isPlainObject(outcome.result.structuredContent)) {
      result.structuredContent = outcome.result.structuredContent;
    }

    return result;
  }

  async callMcpTool(
    name: string,
    rawArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    if (this.disposed) {
      throw new McpError(ErrorCode.InternalError, "Tool runtime has been shut down");
    }

    const entry = this.allEntries.get(name);
    if (!entry) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }

    const toolCall: AgentToolCall = {
      type: "toolCall",
      id: randomUUID(),
      name,
      arguments: rawArgs as JsonObject,
    };

    const outcome = await this.runToolWithHooks(toolCall, this.getAllExecutableAgentTools(), signal);
    return this.toMcpResult(entry, outcome);
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (!this.initialized) {
      return;
    }
    try {
      if (this.runner.hasHandlers("session_shutdown")) {
        await this.runner.emit({ type: "session_shutdown", reason: "quit" });
      }
    } finally {
      this.runner.invalidate("MCP server shut down");
    }
  }
}
